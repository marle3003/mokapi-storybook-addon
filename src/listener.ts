import { DEFAULT_TIMEOUT_MS, isDisabled } from './options.js';
import {
  channelUrl,
  directionBadge,
  errorMessage,
  handlerTimeoutMessage,
  headline,
  INVALID_PARTIAL_PARAMETER_MESSAGE,
  INVALID_TEST_GLOBAL_MESSAGE,
  INVALID_TEST_PARAMETER_MESSAGE,
  INVALID_TIMEOUT_PARAMETER_MESSAGE,
  operationUrl,
  QUIET_WINDOW_MAX_MS,
  QUIET_WINDOW_MS,
  reportStatus,
  resolvePartial,
  resolveTestMode,
  resolveTimeout,
  timeoutMessage,
  truncateBody,
} from './report.js';
import { initialPanelState, invalidCount, reducePanel, validCount, type Entry, type MessageDetails, type MessageEntryDirection, type Notice, type PanelAction, type PanelState } from './results.js';
import type { MokapiStoryParameters, TestMode } from './types.js';
import {
  classify,
  classifyMessage,
  sendValidation,
  serializeMessage,
  serializePair,
  unreadableMessage,
  WEBSOCKET_VALIDATE_PATH,
  type ChannelOperation,
  type MessageDirection,
  type Operation,
  type ValidationError,
  type ValidationOutcome,
  type ValidationPayload,
} from './validation.js';
import { recordWebSockets, socketConnected, type SocketMessage } from './websocket.js';

const WORKER_MISSING = 'MSW worker not found: `context.msw` is missing. Use `mswLoader` or set `context.msw` in your loader.';
const BINARY_MESSAGE = 'Mokapi: binary WebSocket message not validated';

// Mokapi names the direction from the server's view, like the AsyncAPI `action`.
const SERVER_VIEW: Record<MessageEntryDirection, MessageDirection> = { 'client-to-server': 'receive', 'server-to-client': 'send' };

interface StartedRequest {
  request: Request;
  requestId: string;
}

interface MockedResponse extends StartedRequest {
  response: Response;
}

// The part of MSW's worker (or server) the addon needs. The addon imports nothing from MSW.
interface MswWorker {
  events: {
    on(event: 'request:start' | 'request:unhandled' | 'unhandledException', listener: (started: StartedRequest) => void): unknown;
    on(event: 'response:mocked' | 'response:bypass', listener: (mocked: MockedResponse) => void): unknown;
    // Since MSW 2.13.0. MSW reports the URL of a WebSocket, not the socket.
    on(event: 'connection', listener: (connection: { url: URL }) => void): unknown;
  };
}

export interface HookContext {
  id: string;
  globals: Record<string, unknown>;
  parameters: { mokapi?: Omit<MokapiStoryParameters, 'test' | 'partial' | 'timeout'> & { test?: unknown; partial?: unknown; timeout?: unknown } };
  msw?: unknown;
  /** One per mount: Storybook keeps it for the re-renders of a mount and creates a new one for every mount. */
  abortSignal?: AbortSignal;
}

// What Storybook adds to the context for afterEach: the render's abort signal and the reporting API.
export interface TestContext extends HookContext {
  abortSignal: AbortSignal;
  reporting: { addReport(report: { type: string; version: number; status: string; result: unknown }): void };
}

export interface HookOptions {
  emit: (action: PanelAction) => void;
  dashboardUrl: string;
  defaultTest: TestMode;
  defaultPartial: boolean;
  defaultTimeout: number;
}

// A request that MSW started and that Mokapi has not validated yet, which afterEach waits for.
interface InFlight {
  label: string;
  /** MSW delivered the response (`response:mocked`): without it the handler has not answered. */
  mocked: boolean;
  done: Promise<void>;
  finish: () => void;
  finished: boolean;
}

// The state of one mount of a story: its panel list, test mode and requests in flight. Re-renders share it.
interface Render {
  renderId: number;
  storyId: string;
  api?: string;
  /** Mokapi validates the responses of this render with partial responses (only while validating). */
  partial: boolean;
  /** Validation is on for this story (also without a worker, which is then reported in the panel). */
  validating: boolean;
  /** Requests are sent to Mokapi, i.e. validating and a worker to listen to. */
  sending: boolean;
  mode: TestMode;
  /** How long afterEach waits for this render, in milliseconds. */
  timeout: number;
  /** What the panel shows for this render, so the report holds exactly that. */
  state: PanelState;
  inFlight: Map<string, InFlight>;
  /** One entry per afterEach that waits for the quiet window (re-renders of a mount can wait at the same time). */
  activityListeners: Set<() => void>;
}

// The listener lives as long as the worker, the story changes with every render: each hook run
// replaces this slot and the listener reads it.
let current: Render = newRender(0, '', { partial: false, validating: false, sending: false, mode: 'off', timeout: DEFAULT_TIMEOUT_MS });
// A component may fetch again after a render, so the response can arrive when the next render has
// already started. The request belongs to the render that was current when it started.
const startedIn = new Map<string, Render>();
// Storybook passes the same context object to beforeEach and afterEach.
// After a throwing handler MSW answers with its own 500 and emits `response:mocked` for it: that
// response is not the project's mock, so it is not validated.
const thrownRequests = new Set<string>();
const rendersOfContext = new WeakMap<HookContext, Render>();
// Results belong to a mount, not to a render: a re-render (globals or args changed) runs the hooks again
// with a new context but the same abortSignal, and keeps the Render of the mount.
const rendersOfMount = new WeakMap<AbortSignal, Render>();
let renderCount = 0;
let capturedCount = 0;
const observedWorkers = new WeakSet<object>();

function newRender(renderId: number, storyId: string, { api, partial, validating, sending, mode, timeout }: Pick<Render, 'api' | 'partial' | 'validating' | 'sending' | 'mode' | 'timeout'>): Render {
  return { renderId, storyId, api, partial, validating, sending, mode, timeout, state: initialPanelState, inFlight: new Map(), activityListeners: new Set() };
}

const isWorker = (msw: unknown): msw is MswWorker =>
  typeof (msw as MswWorker | undefined)?.events?.on === 'function';

// Everything the panel learns about a render also goes into the render's own state.
function announce(render: Render, emit: HookOptions['emit'], action: PanelAction): void {
  render.state = reducePanel(render.state, action);
  emit(action);
}

const describeRequest = ({ method, url }: Request): string => {
  const { pathname, search } = new URL(url);
  return `${method} ${pathname}${search}`;
};

function trackInFlight(render: Render, key: string, label: string, mocked: boolean): InFlight {
  let finish = () => {};
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const inFlight: InFlight = {
    label,
    mocked,
    done,
    finished: false,
    finish: () => {
      inFlight.finished = true;
      render.inFlight.delete(key);
      finish();
    },
  };
  render.inFlight.set(key, inFlight);
  return inFlight;
}

// A request or a message: afterEach waits for the quiet window to pass without one.
const signalActivity = (render: Render): void => render.activityListeners.forEach((listener) => listener());

function onRequestStart(started: StartedRequest): void {
  startedIn.set(started.requestId, current);
  if (current.sending) trackInFlight(current, started.requestId, describeRequest(started.request), false);
  signalActivity(current);
}

// MSW passes the request on or its handler threw: no response will be validated.
function dropRequest({ requestId }: StartedRequest): void {
  startedIn.get(requestId)?.inFlight.get(requestId)?.finish();
  startedIn.delete(requestId);
}

function onUnhandledException(started: StartedRequest): void {
  dropRequest(started);
  thrownRequests.add(started.requestId);
}

// What the panel needs to build an entry: the verdict of Mokapi and, when it matched one, the operation.
interface EntryResult<O> {
  status: Entry['status'];
  errors: ValidationError[];
  operation?: O;
  message?: string;
}

// A Mokapi that cannot be reached is listed per request and, once, as notice. So is a Mokapi that ignored the
// partial option: the entry is shown as Mokapi returned it.
function toPanelActions<O>(
  outcome: ValidationOutcome<O>,
  render: Pick<Render, 'storyId' | 'renderId'>,
  entryOf: (result: EntryResult<O>) => Entry,
): PanelAction[] {
  const { storyId, renderId } = render;
  const noticeOf = (kind: Notice['kind'], message: string): PanelAction => ({ type: 'notice', storyId, renderId, notice: { kind, message } });
  if ('message' in outcome) {
    if (outcome.status !== 'unreachable') return [noticeOf(outcome.status, outcome.message)];
    const entry = entryOf({ status: 'unreachable', errors: [], message: outcome.message });
    return [{ type: 'result', storyId, renderId, entry }, noticeOf('unreachable', outcome.message)];
  }
  const result: PanelAction = { type: 'result', storyId, renderId, entry: entryOf(outcome) };
  return outcome.partialUnsupportedMessage === undefined ? [result] : [result, noticeOf('partial-unsupported', outcome.partialUnsupportedMessage)];
}

// The panel shows the pair as sent to Mokapi, with the bodies cut: Mokapi gets the full payload.
const detailsOf = ({ headers, body }: Pick<ValidationPayload['request'], 'headers' | 'body'>): MessageDetails => ({ headers, ...truncateBody(body) });

function validate(mocked: MockedResponse, { emit, dashboardUrl }: HookOptions): void {
  const { request, response, requestId } = mocked;
  // HttpResponse.error() is a network error (status 0), not an HTTP response Mokapi could validate.
  if (response.type === 'error') return dropRequest(mocked);
  if (thrownRequests.delete(requestId)) return;
  const render = startedIn.get(requestId) ?? current;
  const inFlight = render.inFlight.get(requestId);
  startedIn.delete(requestId);
  if (inFlight) inFlight.mocked = true;
  if (!render.sending) return;
  const sequence = ++capturedCount;
  const time = Date.now();
  // The async function clones first, in this tick: the application gets the original pair and may read it any
  // moment. A throw (also from showing the result) becomes a notice and still settles the request.
  settleWhenShown(render, inFlight, emit, async () => {
    const payload = await serializePair(request.clone(), response.clone(), render.api, render.partial);
    const settle = (answer: unknown) => classify(dashboardUrl, answer, render.partial);
    const outcome = await sendValidation(dashboardUrl, payload).then(settle, settle);
    toPanelActions(outcome, render, ({ operation, ...result }: EntryResult<Operation>): Entry => ({
      ...result,
      sequence,
      time,
      method: payload.request.method,
      url: payload.request.url,
      statusCode: payload.response.statusCode,
      request: detailsOf(payload.request),
      response: detailsOf(payload.response),
      ...(operation && { operation, operationUrl: operationUrl(dashboardUrl, operation) }),
    })).forEach((action) => announce(render, emit, action));
  });
}

// Nothing may leave the listener, not even a failing emit of the notice, and the request is settled in any case.
function settleWhenShown(render: Render, inFlight: InFlight | undefined, emit: HookOptions['emit'], work: () => Promise<void>): void {
  void work()
    .catch((error: unknown) => announce(render, emit, { type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'config-error', message: unreadableMessage(error) } }))
    .catch(() => {})
    .finally(() => inFlight?.finish());
}

// A text frame of a WebSocket that MSW mocks. The panel lists it like a response; afterEach waits for its validation.
function validateMessage({ render, url, direction, data }: SocketMessage<Render>, { emit, dashboardUrl }: HookOptions): void {
  if (typeof data !== 'string') {
    return announce(render, emit, { type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'binary-message', message: BINARY_MESSAGE } });
  }
  const sequence = ++capturedCount;
  const time = Date.now();
  const payload = serializeMessage(url, SERVER_VIEW[direction], data, render.api);
  const inFlight = trackInFlight(render, `ws:${sequence}`, `${directionBadge(direction).text} ${payload.url}`, true);
  signalActivity(render);
  settleWhenShown(render, inFlight, emit, async () => {
    const settle = (answer: unknown) => classifyMessage(dashboardUrl, answer);
    const outcome = await sendValidation(dashboardUrl, payload, WEBSOCKET_VALIDATE_PATH).then(settle, settle);
    toPanelActions(outcome, render, ({ operation, ...result }: EntryResult<ChannelOperation>): Entry => ({
      ...result,
      kind: 'message',
      direction,
      sequence,
      time,
      url: payload.url,
      payload: { headers: {}, ...truncateBody(data) },
      ...(operation && { operation, operationUrl: channelUrl(dashboardUrl, operation) }),
    })).forEach((action) => announce(render, emit, action));
  });
}

function observe(worker: MswWorker, options: HookOptions): void {
  if (observedWorkers.has(worker)) return;
  observedWorkers.add(worker);
  worker.events.on('request:start', onRequestStart);
  worker.events.on('response:mocked', (mocked) => validate(mocked, options));
  worker.events.on('response:bypass', dropRequest);
  worker.events.on('request:unhandled', dropRequest);
  worker.events.on('unhandledException', onUnhandledException);
  worker.events.on('connection', ({ url }) => socketConnected(url));
}

// Runs before every story render and never throws: it runs for every story of the project.
// A mount starts a new Render and a new panel list, a re-render continues the Render of its mount.
export function validationHook(context: HookContext, options: HookOptions): void {
  const { api, test, partial: partialParameter, timeout: timeoutParameter } = context.parameters.mokapi ?? {};
  const disabled = isDisabled(context.parameters.mokapi);
  const validating = context.globals.mokapiValidation === 'on' && !disabled;
  // A switch of the validation re-renders before the addon remounts: that render must not judge the old results.
  const mounted = context.abortSignal && rendersOfMount.get(context.abortSignal);
  if (mounted?.validating === validating) {
    current = mounted;
    rendersOfContext.set(context, mounted);
    return;
  }
  const { mode, invalid, globalInvalid } = resolveTestMode(test, context.globals.mokapiTest, options.defaultTest);
  const unjudged = disabled || mode === 'off';
  const resolvedPartial = resolvePartial(partialParameter, options.defaultPartial);
  const partial = validating && resolvedPartial.partial;
  const resolvedTimeout = resolveTimeout(timeoutParameter, options.defaultTimeout);
  const worker = isWorker(context.msw) ? context.msw : undefined;
  const render = newRender(++renderCount, context.id, { api, partial, validating, sending: validating && worker !== undefined, mode, timeout: resolvedTimeout.timeout });
  current = render;
  rendersOfContext.set(context, render);
  if (context.abortSignal) rendersOfMount.set(context.abortSignal, render);
  const emit = (action: PanelAction) => announce(render, options.emit, action);

  if (validating || worker !== undefined || unjudged) {
    emit({ type: 'render-started', storyId: render.storyId, renderId: render.renderId, ...(validating && { testMode: mode }), ...(partial && { partial }), ...(unjudged && { unjudged }) });
  }
  if (validating && invalid) emit({ type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'config-error', message: INVALID_TEST_PARAMETER_MESSAGE } });
  if (validating && globalInvalid) emit({ type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'config-error', message: INVALID_TEST_GLOBAL_MESSAGE } });
  if (validating && resolvedPartial.invalid) emit({ type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'config-error', message: INVALID_PARTIAL_PARAMETER_MESSAGE } });
  if (validating && resolvedTimeout.invalid) emit({ type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'config-error', message: INVALID_TIMEOUT_PARAMETER_MESSAGE } });
  if (render.sending) recordWebSockets(() => (current.sending ? current : undefined), (message) => validateMessage(message, options));
  if (worker !== undefined) return observe(worker, options);
  if (validating) emit({ type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: { kind: 'worker-missing', message: WORKER_MISSING } });
}

type Outcome = 'finished' | 'timeout' | 'aborted';

// Resolves 'finished' when no request has started for QUIET_WINDOW_MS, at the latest after QUIET_WINDOW_MAX_MS, and
// 'aborted' when the story is torn down first. Either way its timers and its request:start listener are gone.
function untilQuiet(render: Render, abortSignal: AbortSignal): Promise<Outcome> {
  return new Promise((resolve) => {
    let quiet: ReturnType<typeof setTimeout>;
    const restart = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => end('finished'), QUIET_WINDOW_MS);
    };
    const cap = setTimeout(() => end('finished'), QUIET_WINDOW_MAX_MS);
    const abort = () => end('aborted');
    function end(outcome: Outcome): void {
      clearTimeout(quiet);
      clearTimeout(cap);
      render.activityListeners.delete(restart);
      abortSignal.removeEventListener('abort', abort);
      resolve(outcome);
    }
    render.activityListeners.add(restart);
    abortSignal.addEventListener('abort', abort);
    if (abortSignal.aborted) abort();
    else restart();
  });
}

const untilAborted = (abortSignal: AbortSignal): Promise<Outcome> => new Promise((resolve) => {
  if (abortSignal.aborted) resolve('aborted');
  abortSignal.addEventListener('abort', () => resolve('aborted'), { once: true });
});

// Vitest prints `stack` for a failed test, and V8 writes its header when the error is constructed, so the name has to
// be on the prototype already then.
export class MokapiContractError extends Error {}
MokapiContractError.prototype.name = 'MokapiContractError';

// addon-vitest runs the stories in Vitest's browser mode, where Vitest sets this global (Storybook's own
// `isTestEnvironment` checks it too). Vitest fails a test only on a thrown error, not on a failed report.
const isVitestBrowserRun = (): boolean => (globalThis as { __vitest_browser__?: unknown }).__vitest_browser__ === true;

// Once MSW delivered the response only Mokapi is missing, which fails the story. Without a response the handler is
// still working (a loading skeleton delays on purpose), so nothing was validated and nothing failed.
const timeoutNotice = ({ label, mocked }: InFlight, timeoutMs: number): Notice => mocked
  ? { kind: 'timeout', message: timeoutMessage(label, timeoutMs) }
  : { kind: 'handler-timeout', message: handlerTimeoutMessage(label, timeoutMs) };

// Runs after every story: waits for the validations, reports the result to Storybook and the panel. A failed
// report alone makes Storybook finish the story with status error, so in error mode it throws only under Vitest.
// The limit (`render.timeout`) counts from the start, the quiet window included.
export async function testHook(context: TestContext, options: HookOptions): Promise<void> {
  const render = rendersOfContext.get(context);
  if (render === undefined || !render.validating || render.mode === 'off') return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Outcome>((resolve) => { timer = setTimeout(() => resolve('timeout'), render.timeout); });
  const aborted = untilAborted(context.abortSignal);
  try {
    // Storybook reloads the preview when a render that is torn down is still pending.
    if (await untilQuiet(render, context.abortSignal) === 'aborted') return;
    const waiting = [...render.inFlight.values()];
    const validated = Promise.all(waiting.map(({ done }) => done)).then((): Outcome => 'finished');
    const outcome = await Promise.race([validated, timeout, aborted]);
    if (outcome === 'aborted') return;
    if (outcome === 'timeout') {
      waiting.filter(({ finished }) => !finished)
        .forEach((request) => announce(render, options.emit, { type: 'notice', storyId: render.storyId, renderId: render.renderId, notice: timeoutNotice(request, render.timeout) }));
    }
  } finally {
    clearTimeout(timer);
  }

  const status = reportStatus(render.state, render.mode);
  const { entries, notices } = render.state;
  context.reporting.addReport({ type: 'mokapi', version: 1, status, result: { entries, notices, testMode: render.mode, ...(render.partial && { partial: true }) } });
  announce(render, options.emit, { type: 'report', storyId: render.storyId, renderId: render.renderId, status, headline: headline(render.state), invalid: invalidCount(render.state), valid: validCount(render.state) });
  if (status === 'failed' && isVitestBrowserRun()) throw new MokapiContractError(errorMessage(render.state));
}

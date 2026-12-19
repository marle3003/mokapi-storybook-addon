import { isSkippedReport } from './report.js';
import type { TestMode } from './types.js';
import type { ChannelOperation, Operation, ValidationError } from './validation.js';

// The preview sends the story's validation results to the manager panel on this channel event.
export const PANEL_EVENT = 'mokapi/validation';

/** What the panel shows of a request or response; `body` is cut to `BODY_LIMIT` characters and `truncated` says so. */
export interface MessageDetails {
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

/** The direction of a WebSocket message seen from the component. */
export type MessageEntryDirection = 'client-to-server' | 'server-to-client';

interface EntryBase {
  /** Order in which the request or message was captured, because results arrive in the order Mokapi answers. */
  sequence: number;
  time: number;
  /** The path with query: of the request, or of the WebSocket the message went over. */
  url: string;
  status: 'valid' | 'invalid' | 'not-in-contract' | 'unreachable';
  errors: ValidationError[];
  /** Set when Mokapi could not be reached: the URL and a hint to the dashboardUrl option. */
  message?: string;
}

/** A mocked response (an entry without `kind` is one). */
export interface HttpEntry extends EntryBase {
  kind?: 'http';
  method: string;
  statusCode: number;
  /** The contract operation Mokapi matched (valid and invalid entries) and its page in the dashboard. */
  operation?: Operation;
  operationUrl?: string;
  request?: MessageDetails;
  response?: MessageDetails;
}

/** A text message of a WebSocket. */
export interface MessageEntry extends EntryBase {
  kind: 'message';
  direction: MessageEntryDirection;
  /** The channel message Mokapi matched (valid and invalid entries) and its channel page in the dashboard. */
  operation?: ChannelOperation;
  operationUrl?: string;
  payload?: MessageDetails;
}

export type Entry = HttpEntry | MessageEntry;

export interface Notice {
  kind: 'unreachable' | 'endpoint-missing' | 'config-error' | 'timeout' | 'handler-timeout' | 'worker-missing' | 'partial-unsupported' | 'binary-message';
  message: string;
}

export type ReportStatus = 'passed' | 'warning' | 'failed';

/**
 * The verdict of the story's afterEach: the status, the headline of the result (empty when passed) and the number of
 * invalid and valid responses behind it. The sidebar status carries `invalid` and tells a passed story (`valid > 0`)
 * from a skipped one, for stories the manager holds no entries of.
 */
export interface Report {
  status: ReportStatus;
  headline: string;
  invalid: number;
  valid: number;
}

// renderId is unique per mount of a story (a re-render keeps it), so late answers of an earlier mount can be recognized.
// Every action names its story: stories on a Docs page run in their own iframe and count their renderIds each, so the
// manager keeps the state per story.
// testMode is set while the render is validated, partial when it validates with partial responses. unjudged marks a
// mount of a disabled story or of a story in test mode 'off': the manager forgets the earlier Mokapi result of the story.
export type PanelAction =
  | { type: 'render-started'; storyId: string; renderId: number; testMode?: TestMode; partial?: true; unjudged?: true }
  | { type: 'result'; storyId: string; renderId: number; entry: Entry }
  | { type: 'notice'; storyId: string; renderId: number; notice: Notice }
  | ({ type: 'report'; renderId: number; storyId: string } & Report);

export interface PanelState {
  storyId?: string;
  renderId: number;
  testMode?: TestMode;
  /** Set while the story validates with partial responses. */
  partial?: true;
  entries: Entry[];
  notices: Notice[];
  /** Set once the story's afterEach has judged the render. */
  report?: Report;
}

export const initialPanelState: PanelState = { renderId: 0, entries: [], notices: [] };

export function reducePanel(state: PanelState, action: PanelAction): PanelState {
  if (action.type === 'render-started') {
    return { ...initialPanelState, storyId: action.storyId, renderId: action.renderId, ...(action.testMode && { testMode: action.testMode }), ...(action.partial && { partial: action.partial }) };
  }
  if (action.renderId !== state.renderId) return state;
  if (action.type === 'report') return { ...state, report: { status: action.status, headline: action.headline, invalid: action.invalid, valid: action.valid } };
  if (action.type === 'result') {
    return { ...state, entries: [...state.entries, action.entry].sort((a, b) => a.sequence - b.sequence) };
  }
  const known = state.notices.some(({ kind, message }) => kind === action.notice.kind && message === action.notice.message);
  return known ? state : { ...state, notices: [...state.notices, action.notice] };
}

/** The panel state of each story that has started a render. */
export type PanelStates = Readonly<Record<string, PanelState>>;

export const panelOfStory = (states: PanelStates, storyId: string): PanelState =>
  Object.hasOwn(states, storyId) ? states[storyId] : initialPanelState;

/** Reduces the action into the state of its story, so another story with the same renderId is left alone. */
export function reduceStoryPanels(states: PanelStates, action: PanelAction): PanelStates {
  const state = panelOfStory(states, action.storyId);
  const next = reducePanel(state, action);
  return next === state ? states : { ...states, [action.storyId]: next };
}

export const resultsOfStory = (state: PanelState, storyId: string): PanelState =>
  state.storyId === storyId ? state : initialPanelState;

export const invalidCount = (state: Pick<PanelState, 'entries'>): number =>
  state.entries.filter(({ status }) => status === 'invalid').length;

export const validCount = (state: Pick<PanelState, 'entries'>): number =>
  state.entries.filter(({ status }) => status === 'valid').length;

/** The last panel result of each story that judged something, so a mount that validates nothing doesn't replace it. */
export type LastResults = Readonly<Record<string, PanelState>>;

/** Keeps the state of a story that has a report with a verdict; anything else (no report, skipped) leaves the results as they are. */
export function rememberResult(results: LastResults, state: PanelState): LastResults {
  if (state.storyId === undefined || state.report === undefined || isSkippedReport(state.report)) return results;
  return { ...results, [state.storyId]: state };
}

export function forgetResults(results: LastResults, storyIds: readonly string[]): LastResults {
  const remaining = Object.entries(results).filter(([storyId]) => !storyIds.includes(storyId));
  return remaining.length === Object.keys(results).length ? results : Object.fromEntries(remaining);
}

/**
 * What the panel shows of the UI for a story: the mount's own state once it has a verdict, otherwise (still running, or
 * a skipped mount) the last result of the story. Without a last result the mount's state, so a first mount shows its skip.
 */
export function uiResultOf(ui: PanelState, results: LastResults, storyId: string): PanelState {
  const own = resultsOfStory(ui, storyId);
  const judged = own.report !== undefined && !isSkippedReport(own.report);
  return judged || !Object.hasOwn(results, storyId) ? own : results[storyId];
}

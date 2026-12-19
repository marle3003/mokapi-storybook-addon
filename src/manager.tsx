/** @jsxRuntime classic */
// The Storybook manager provides `react` but not `react/jsx-runtime`, so this file must not use the automatic runtime.
import React, { useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { addons, experimental_getStatusStore, experimental_useStatusStore, types, useGlobals, useStorybookApi, useStorybookState } from 'storybook/manager-api';
import { FORCE_REMOUNT, GLOBALS_UPDATED, SET_GLOBALS, STORY_CHANGED, STORY_RENDER_PHASE_CHANGED } from 'storybook/internal/core-events';
import { ActionList, Badge, Form, IconButton, Link, ScrollArea, ToggleButton, TooltipNote, WithTooltip } from 'storybook/internal/components';
import { CheckIcon, CircleHollowIcon, QuestionIcon, ShareAltIcon, StopAltIcon, SyncIcon, VerifiedIcon } from '@storybook/icons';
import { Global, styled, useTheme } from 'storybook/theming';
import { initialRemountState, nextRemount, remountIfSelected, type RemountEvent } from './remount.js';
import { initialRendering, isRendering, nextRendering, type Rendering, type RenderingEvent } from './rendering.js';
import {
  BODY_LIMIT,
  contextMenuRow,
  type ContextMenuRow,
  contractCheckboxTooltip,
  directionBadge,
  DISABLED_HINT,
  DOCS_URL,
  formatBody,
  formatTime,
  DASHBOARD_LINK_LABEL,
  HELP_ICON_LABEL,
  HELP_LINK_TEXT,
  hintOf,
  isFailingNotice,
  KIND_LABELS,
  methodColor,
  PARTIAL_TEXT,
  isSkippedReport,
  reportBadge,
  reportHeadline,
  sidebarStatus,
  statusColor,
  statusLabel,
  statusText,
  STATUS_TYPE_ID,
  testModeText,
  type BadgeColor,
  type PanelHint,
  type ReportBadge,
  widgetRow,
} from './report.js';
import {
  PANEL_EVENT,
  forgetResults,
  invalidCount,
  panelOfStory,
  reduceStoryPanels,
  rememberResult,
  uiResultOf,
  type Entry,
  type LastResults,
  type MessageDetails,
  type MessageEntryDirection,
  type Notice,
  type PanelAction,
  type PanelStates,
  type PanelState,
  type Report,
} from './results.js';
import { applyTestRun, forgetStoryRun, overtakeMounts, panelOf, ranStoryIds, readTestRunEvent, releaseOvertaken, settleReport, startValidatingMount, type Mounts, type StoryPanel, type StoryRuns, type TestRunPayload } from './test-run.js';
import { isDisabled } from './options.js';
import { toggleState } from './toggle.js';
import type { ResolvedAddonOptions } from './types.js';

declare global {
  interface Window {
    __MOKAPI_PANEL_OPTIONS__?: Pick<ResolvedAddonOptions, 'dashboardUrl' | 'defaultValidation'>;
  }
}

const PANEL_ID = 'mokapi/validation';
const TOGGLE_ID = 'mokapi/validation-toggle';
const TOGGLE_NAME = 'Validate with Mokapi';
const TEST_PROVIDER_ID = 'mokapi/test-provider';
// The channel event of @storybook/addon-vitest (its constant STORYBOOK_ADDON_TEST_CHANNEL): it announces every
// finished run. That package's `constants` entry is for Node, so the manager can't import it.
const TEST_RUN_CHANNEL = 'storybook/test/channel';

// The panel is only mounted while its tab is open, but the badge must count while it is closed.
// So the results live here and both the tab title and the panel subscribe to them.
let panelStates: PanelStates = {};
// What the last test run found out per story. The panel shows it until the UI reports a newer result.
let testRuns: StoryRuns = {};
// The last UI result of each story that checked a response. A mount that checks nothing leaves it as it is.
let lastResults: LastResults = {};
// The validating mounts that have not reported yet, so a report that a test run has overtaken doesn't replace the run.
let mounts: Mounts = {};
// Fed by the render phases, so Rerun is right even when the panel opens while a story renders.
let rendering: Rendering = initialRendering;
const subscribers = new Set<() => void>();

const notifySubscribers = (): void => subscribers.forEach((notify) => notify());

function receive(action: PanelAction): void {
  panelStates = reduceStoryPanels(panelStates, action);
  notifySubscribers();
}

function rememberPanelResult(storyId: string): void {
  lastResults = rememberResult(lastResults, panelOfStory(panelStates, storyId));
  notifySubscribers();
}

function receiveTestRun(payload: TestRunPayload): void {
  testRuns = applyTestRun(testRuns, payload);
  lastResults = forgetResults(lastResults, ranStoryIds(payload));
  mounts = overtakeMounts(mounts, payload);
  notifySubscribers();
}

function forgetTestRun(storyId: string): void {
  const remaining = forgetStoryRun(testRuns, storyId);
  if (remaining === testRuns) return;
  testRuns = remaining;
  notifySubscribers();
}

// The story is no longer judged (disabled, or test mode 'off'): its earlier panel and test run results are void, and
// so is the mount mark of a story that will never report.
function forgetStoryResults(storyId: string): void {
  testRuns = forgetStoryRun(testRuns, storyId);
  lastResults = forgetResults(lastResults, [storyId]);
  mounts = settleReport(mounts, storyId).mounts;
  notifySubscribers();
}

function clearTestRuns(): void {
  testRuns = {};
  lastResults = {};
  mounts = releaseOvertaken(mounts);
  notifySubscribers();
}

function trackRendering(event: RenderingEvent): void {
  rendering = nextRendering(rendering, event);
  notifySubscribers();
}

function subscribe(notify: () => void): () => void {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}

function useResultsOfSelectedStory(): StoryPanel {
  const states = useSyncExternalStore(subscribe, () => panelStates);
  const runs = useSyncExternalStore(subscribe, () => testRuns);
  const last = useSyncExternalStore(subscribe, () => lastResults);
  const { storyId } = useStorybookState();
  return panelOf(uiResultOf(panelOfStory(states, storyId), last, storyId), runs, storyId);
}

const PanelRoot = styled.div(({ theme }) => ({
  height: '100%',
  minHeight: 0,
  overflow: 'hidden',
  color: theme.color.defaultText,
  background: theme.background.content,
  fontFamily: theme.typography.fonts.base,
  fontSize: theme.typography.size.s1,
}));
const PanelScroll = styled(ScrollArea)({ height: '100%' });
// Outside the scroll area, whose content wrapper doesn't stretch, so that the hint can be centered vertically.
const HintBox = styled.div({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  height: '100%',
  boxSizing: 'border-box',
  padding: 16,
  textAlign: 'center',
});
const HintText = styled.p({ margin: 0, fontWeight: 700, fontSize: '13px' });
const Title = styled.span({ display: 'inline-flex', gap: 6, alignItems: 'center' });
const ContextMenuList = styled(ActionList)({ minWidth: 240, padding: 0 });
// Like addon-vitest's list, so that Contract lines up with its rows. The padding is the one of the box around it.
const WidgetList = styled(ActionList)({ padding: 0 });
// The status dot of addon-vitest's rows in the same menu (its component is not exported). Gray without a result.
const StatusDot = styled.span<{ status: ContextMenuRow['value'] }>(({ theme, status }) => ({
  width: 6,
  height: 6,
  margin: 4,
  borderRadius: '50%',
  background: {
    'status-value:error': theme.color.negative,
    'status-value:warning': theme.color.gold,
    'status-value:success': theme.color.positive,
    'status-value:unknown': theme.textMutedColor,
  }[status],
}));

// The button of the Contract row, in the context menu and in the Run tests widget, laid out like the status buttons of
// addon-vitest: the number of invalid responses and messages and the status dot, a tooltip. Without a story to open (no result) the
// button is disabled, as Interactions is.
function ContractButton({ value, label, tooltip, invalid, target, onOpen }: ContextMenuRow & { onOpen: (storyId: string) => void }) {
  return (
    <ActionList.Button ariaLabel={label} tooltip={tooltip} disabled={target === undefined} onClick={() => { if (target) onOpen(target); }}>
      {invalid || null}
      <StatusDot status={value} />
    </ActionList.Button>
  );
}

// The row of a story, component or group in the context menu of the sidebar, below the reports of addon-vitest.
function MokapiContextMenuRow(row: ContextMenuRow & { onOpen: (storyId: string) => void }) {
  return (
    <ContextMenuList>
      <ActionList.Item>
        <ActionList.Text>Contract</ActionList.Text>
        <ContractButton {...row} />
      </ActionList.Item>
    </ContextMenuList>
  );
}

// Storybook draws a divider below every test provider box but the last and pads each box. Directly below addon-vitest's
// rows the Contract row has to read as one more row of their block, so the box before Mokapi's loses its divider and
// bottom padding, and Mokapi's box its top padding. Storybook's own rules (`:not(:last-child)`) are as specific as
// these, hence `!important`. Without a box before Mokapi's (Mokapi registered first) nothing matches.
const TEST_PROVIDER_BOX = `[data-module-id="${TEST_PROVIDER_ID}"]`;
const BOX_BEFORE_MOKAPI = `[data-module-id]:has(+ ${TEST_PROVIDER_BOX})`;
const WIDGET_BOX_STYLES = {
  [BOX_BEFORE_MOKAPI]: { boxShadow: 'none !important', paddingBottom: '0 !important' },
  [`[data-module-id] + ${TEST_PROVIDER_BOX}`]: { paddingTop: '0 !important' },
};

// The row "Contract" of the Run tests widget, built like addon-vitest's Interactions row: a disabled checkbox that
// shows whether a test run checks contracts (it can't be switched here) and the button of the context menu, over all
// stories of the Storybook. The status store hook updates the row after a run and after "Clear all statuses".
function ContractWidgetRow({ onOpen }: { onOpen: (storyId: string) => void }) {
  const statuses = experimental_useStatusStore();
  const { index } = useStorybookState();
  // The index is in the order of the sidebar, so the click opens the first story of a status in sidebar order.
  const storyIds = useMemo(() => Object.values(index ?? {}).filter((entry) => entry.type === 'story').map(({ id }) => id), [index]);
  const defaultValidation = window.__MOKAPI_PANEL_OPTIONS__?.defaultValidation === true;
  return (
    <>
      <Global styles={WIDGET_BOX_STYLES} />
      <WidgetList>
        <ActionList.Item>
          <ActionList.Action as="label" readOnly tooltip={contractCheckboxTooltip(defaultValidation)}>
            <ActionList.Icon>
              <Form.Checkbox name="Contract" checked={defaultValidation} disabled readOnly />
            </ActionList.Icon>
            <ActionList.Text>Contract</ActionList.Text>
          </ActionList.Action>
          <ContractButton {...widgetRow(storyIds, statuses)} onOpen={onOpen} />
        </ActionList.Item>
      </WidgetList>
    </>
  );
}

// Same look as the status badge of Storybook's Interactions panel, which is not exported.
const StatusBadge = styled.span<{ status: BadgeColor }>(({ theme, status }) => ({
  display: 'inline-block',
  padding: '4px 6px 4px 8px',
  borderRadius: 4,
  backgroundColor: theme.color[status],
  color: 'white',
  textTransform: 'uppercase',
  fontSize: theme.typography.size.s1,
  fontWeight: theme.typography.weight.bold,
  letterSpacing: 3,
  minWidth: 65,
  textAlign: 'center',
}));
// A code or method next to the 12 px row text: same color, radius and weight, but no button look.
// The base font, because the badge sits in the mono font of `EntryUrl`.
const CodeBadge = styled(StatusBadge)(({ theme }) => ({
  textTransform: 'none',
  letterSpacing: 0,
  minWidth: 0,
  padding: '1px 6px',
  fontFamily: theme.typography.fonts.base,
}));
const ToolbarRow = styled.div(({ theme }) => ({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 12,
  padding: '8px 15px',
  borderBottom: `1px solid ${theme.appBorderColor}`,
  background: theme.background.app,
}));
// Takes the free space, so a long headline wraps next to the actions instead of pushing them to a new row. The 12em
// basis keeps it readable. The partial line follows the actions and always starts its own row (see PartialLine).
const Headline = styled.span({ fontWeight: 'bold', flex: '1 1 12em', minWidth: 0 });
const ToolbarText = styled.span(({ theme }) => ({ color: theme.textMutedColor }));
const PartialLine = styled(ToolbarText)({ flexBasis: '100%' });
const ToolbarActions = styled.div({ display: 'flex', alignItems: 'center', gap: 4, marginLeft: 'auto' });
const NoticeRow = styled.div<{ kind: Notice['kind'] }>(({ theme, kind }) => ({
  padding: '8px 15px',
  borderBottom: `1px solid ${theme.appBorderColor}`,
  color: isFailingNotice(kind) ? theme.color.negative : theme.color.warning,
}));
const EmptyText = styled.p({ margin: 0, padding: '8px 15px' });
const TestRunNote = styled(EmptyText)(({ theme }) => ({ color: theme.textMutedColor }));
const EntryList = styled.ul({ margin: 0, padding: 0, listStyle: 'none' });
// The invalid rows get the error background of failed steps in the Interactions panel. Storybook's
// `transparentize` is no manager global, so the dark theme uses its negative color (#FF4400) at 7 % as literal.
const EntryRow = styled.li<{ status: Entry['status'] }>(({ theme, status }) => ({
  borderBottom: `1px solid ${theme.appBorderColor}`,
  padding: '8px 15px',
  overflowWrap: 'anywhere',
  ...(status === 'invalid' && { backgroundColor: theme.base === 'dark' ? 'rgba(255, 68, 0, 0.07)' : theme.background.warning }),
}));
const EntryHeader = styled.div({ display: 'flex', alignItems: 'center', gap: 8 });
const EntryKind = styled.strong<{ status: Entry['status'] }>(({ theme, status }) => ({
  color: status === 'valid' ? theme.color.positive : status === 'invalid' ? theme.color.negative : theme.color.mediumdark,
}));
const EntryUrl = styled.span(({ theme }) => ({ fontFamily: theme.typography.fonts.mono }));
const EntryMeta = styled.span({ display: 'flex', alignItems: 'center', gap: 12, marginLeft: 'auto', whiteSpace: 'nowrap' });
const EntryTime = styled.span(({ theme }) => ({ color: theme.textMutedColor }));
const Errors = styled.ul({ margin: '6px 0 0', paddingLeft: 40 });
const EntryMessage = styled.div({ paddingLeft: 24 });
const Details = styled.details({ marginTop: 6, paddingLeft: 24 });
const Summary = styled.summary({ cursor: 'pointer' });
const Pre = styled.pre(({ theme }) => ({
  margin: '4px 0',
  fontFamily: theme.typography.fonts.mono,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}));

function PanelTitle() {
  const count = invalidCount(useResultsOfSelectedStory());
  return (
    <Title>
      Mokapi
      {count > 0 && <Badge compact status="negative">{count}</Badge>}
    </Title>
  );
}

function EntryIcon({ status }: { status: Entry['status'] }) {
  const { color } = useTheme();
  if (status === 'valid') return <CheckIcon color={color.positive} />;
  if (status === 'invalid') return <StopAltIcon color={color.negative} />;
  return <CircleHollowIcon color={color.mediumdark} />;
}

const headerLines = (headers: Record<string, string>): string =>
  Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n');

function BadgeTooltip({ note, children }: { note: string; children: ReactNode }) {
  return (
    <WithTooltip hasChrome={false} placement="top" trigger="hover" tooltip={<TooltipNote note={note} />}>
      {children}
    </WithTooltip>
  );
}

function HttpStatusBadge({ statusCode }: { statusCode: number }) {
  return (
    <BadgeTooltip note={statusText(statusCode) ?? String(statusCode)}>
      <CodeBadge status={statusColor(statusCode)} aria-label={statusLabel(statusCode)} data-testid="mokapi-status-badge">
        {statusCode}
      </CodeBadge>
    </BadgeTooltip>
  );
}

function MethodBadge({ method }: { method: string }) {
  return <CodeBadge status={methodColor(method)} data-testid="mokapi-method-badge">{method.toUpperCase()}</CodeBadge>;
}

function DirectionBadge({ direction }: { direction: MessageEntryDirection }) {
  const { text, label, color } = directionBadge(direction);
  return <CodeBadge status={color} aria-label={label} data-testid="mokapi-ws-badge">{text}</CodeBadge>;
}

function Message({ title, summary, details }: { title: string; summary: ReactNode; details?: MessageDetails }) {
  if (!details) return null;
  return (
    <div>
      <strong>{title}</strong>
      {' '}
      <EntryUrl>{summary}</EntryUrl>
      {Object.keys(details.headers).length > 0 && <Pre>{headerLines(details.headers)}</Pre>}
      <Pre>{formatBody(details.body)}</Pre>
      {details.truncated && <div>{`(truncated to ${BODY_LIMIT.toLocaleString('en-US')} characters)`}</div>}
    </div>
  );
}

// The tooltip of the link names what Mokapi matched: an operation, or the channel of a message.
const matchTitle = (entry: Entry): string | undefined => {
  if (!entry.operation) return undefined;
  return entry.kind === 'message' ? `channel ${entry.operation.channel}` : `${entry.operation.method} ${entry.operation.path}`;
};

function EntryDetails({ entry }: { entry: Entry }) {
  if (entry.kind === 'message') {
    return entry.payload && (
      <Details data-testid="mokapi-details">
        <Summary>Message</Summary>
        <Message title="Message" summary={<DirectionBadge direction={entry.direction} />} details={entry.payload} />
      </Details>
    );
  }
  return (entry.request || entry.response) && (
    <Details data-testid="mokapi-details">
      <Summary>Request / Response</Summary>
      <Message title="Request" summary={<MethodBadge method={entry.method} />} details={entry.request} />
      <Message title="Response" summary={<HttpStatusBadge statusCode={entry.statusCode} />} details={entry.response} />
    </Details>
  );
}

function EntryItem({ entry }: { entry: Entry }) {
  return (
    <EntryRow status={entry.status} data-testid="mokapi-entry" data-status={entry.status}>
      <EntryHeader>
        <EntryIcon status={entry.status} />
        <EntryKind status={entry.status}>{KIND_LABELS[entry.status]}</EntryKind>
        <EntryUrl>
          {entry.kind === 'message' ? <DirectionBadge direction={entry.direction} /> : <MethodBadge method={entry.method} />}
          {' '}
          {entry.operation && entry.operationUrl ? (
            <Link
              href={entry.operationUrl}
              target="_blank"
              rel="noreferrer"
              title={matchTitle(entry)}
              data-testid="mokapi-operation"
            >
              {entry.url}
            </Link>
          ) : entry.url}
        </EntryUrl>
        <EntryMeta data-testid="mokapi-entry-meta">
          {entry.kind !== 'message' && <HttpStatusBadge statusCode={entry.statusCode} />}
          <EntryTime data-testid="mokapi-entry-time">{formatTime(entry.time)}</EntryTime>
        </EntryMeta>
      </EntryHeader>
      {entry.message && <EntryMessage>{entry.message}</EntryMessage>}
      {entry.errors.length > 0 && (
        <Errors>
          {entry.errors.map((error, index) => (
            <li key={index}><code>{error.location}</code>{` ${error.message}`}</li>
          ))}
        </Errors>
      )}
      <EntryDetails entry={entry} />
    </EntryRow>
  );
}

function ReportStatusBadge({ badge, testMode }: { badge: ReportBadge; testMode: NonNullable<PanelState['testMode']> }) {
  return (
    <BadgeTooltip note={testModeText(testMode)}>
      <StatusBadge status={badge.status} data-testid="mokapi-report-badge">{badge.label}</StatusBadge>
    </BadgeTooltip>
  );
}

// Remounts the story like the switch of the validation does, so story, validation and report start again.
// While the story renders this would make Storybook reload the preview.
function RerunButton() {
  const api = useStorybookApi();
  const { storyId } = useStorybookState();
  const renderingStories = useSyncExternalStore(subscribe, () => rendering);
  return (
    <IconButton
      padding="small"
      variant="ghost"
      ariaLabel="Rerun"
      data-testid="mokapi-rerun"
      disabled={storyId === undefined || isRendering(renderingStories, storyId)}
      onClick={() => api.emit(FORCE_REMOUNT, { storyId })}
    >
      <SyncIcon />
    </IconButton>
  );
}

// Opens the addon's documentation in a new tab, like the dashboard link.
function HelpIconButton() {
  return (
    <IconButton asChild padding="small" variant="ghost" ariaLabel={HELP_ICON_LABEL} data-testid="mokapi-help">
      <a href={DOCS_URL} target="_blank" rel="noreferrer"><QuestionIcon /></a>
    </IconButton>
  );
}

function DashboardIconButton({ dashboardUrl }: { dashboardUrl: string }) {
  return (
    <IconButton asChild padding="small" variant="ghost" ariaLabel={DASHBOARD_LINK_LABEL} data-testid="mokapi-dashboard-link">
      <a href={dashboardUrl} target="_blank" rel="noreferrer"><ShareAltIcon /></a>
    </IconButton>
  );
}

function Toolbar({ state, dashboardUrl }: { state: PanelState; dashboardUrl?: string }) {
  const { testMode, report, partial } = state;
  const badge = reportBadge(testMode, report, partial);
  const headline = reportHeadline(report, state);
  return (
    <ToolbarRow>
      {badge && testMode && <ReportStatusBadge badge={badge} testMode={testMode} />}
      {headline && <Headline data-testid="mokapi-report-headline">{headline}</Headline>}
      {testMode === 'off' && <ToolbarText data-testid="mokapi-test-mode">{testModeText(testMode)}</ToolbarText>}
      <ToolbarActions>
        <RerunButton />
        <HelpIconButton />
        {dashboardUrl && <DashboardIconButton dashboardUrl={dashboardUrl} />}
      </ToolbarActions>
      {partial && <PartialLine data-testid="mokapi-partial">{PARTIAL_TEXT}</PartialLine>}
    </ToolbarRow>
  );
}

function ValidationToggle() {
  const [globals, updateGlobals] = useGlobals();
  const { pressed, next, tooltip } = toggleState(globals.mokapiValidation);
  return (
    <ToggleButton
      padding="small"
      variant="ghost"
      ariaLabel={TOGGLE_NAME}
      tooltip={tooltip}
      pressed={pressed}
      onClick={() => updateGlobals({ mokapiValidation: next })}
    >
      <VerifiedIcon />
    </ToggleButton>
  );
}

function PanelFrame({ children }: { children: ReactNode }) {
  return <PanelRoot><PanelScroll vertical>{children}</PanelScroll></PanelRoot>;
}

const hintContent = (hint: PanelHint): ReactNode =>
  hint === 'disabled'
    ? <>{DISABLED_HINT.before}<code>{DISABLED_HINT.code}</code>{DISABLED_HINT.after}</>
    : `Turn on validation with the "${TOGGLE_NAME}" toggle in the toolbar.`;

// A hint replaces toolbar and list, so the reader of a story who doesn't know the addon finds its documentation here.
function HintView({ hint }: { hint: PanelHint }) {
  return (
    <PanelRoot>
      <HintBox>
        <HintText data-testid="mokapi-hint">{hintContent(hint)}</HintText>
        <Link href={DOCS_URL} target="_blank" rel="noreferrer">{HELP_LINK_TEXT}</Link>
      </HintBox>
    </PanelRoot>
  );
}

function Panel() {
  const api = useStorybookApi();
  const [globals] = useGlobals();
  const { selectedPanel, layout } = useStorybookState();
  const state = useResultsOfSelectedStory();
  const dashboardUrl = window.__MOKAPI_PANEL_OPTIONS__?.dashboardUrl;
  if (selectedPanel !== PANEL_ID || !layout.showPanel) return null;
  // Storybook merges the parameters into the index when the story is prepared, so they're there with validation off and without a worker.
  const hint = hintOf({
    disabled: isDisabled(api.getCurrentParameter<{ disable?: unknown } | undefined>('mokapi')),
    validationOn: globals.mokapiValidation === 'on',
    fromTestRun: state.fromTestRun,
  });
  if (hint) return <HintView hint={hint} />;
  return (
    <PanelFrame>
      <Toolbar state={state} dashboardUrl={dashboardUrl} />
      {state.fromTestRun && <TestRunNote data-testid="mokapi-test-run-note">Result of the last test run.</TestRunNote>}
      {state.notices.map((notice) => (
        <NoticeRow key={`${notice.kind}-${notice.message}`} kind={notice.kind} role="alert">{notice.message}</NoticeRow>
      ))}
      {!state.entries.length && !state.fromTestRun && <EmptyText>Nothing validated since this story was mounted.</EmptyText>}
      <EntryList role="list">
        {state.entries.map((entry) => <EntryItem key={entry.sequence} entry={entry} />)}
      </EntryList>
    </PanelFrame>
  );
}

addons.register('mokapi', (api) => {
  const statusStore = experimental_getStatusStore(STATUS_TYPE_ID);
  // A story has a Mokapi status while its latest result checked a response: a pass, a warning or a failure.
  const updateStatuses = (results: [storyId: string, report: Report | undefined][]): void => {
    const statuses = results.map(([storyId, report]) => ({ storyId, status: sidebarStatus(storyId, report) }));
    statusStore.set(statuses.flatMap(({ status }) => status ?? []));
    statusStore.unset(statuses.filter(({ status }) => !status).map(({ storyId }) => storyId));
  };
  api.on(PANEL_EVENT, (action: PanelAction) => {
    receive(action);
    if (action.type === 'render-started') {
      if (action.unjudged) {
        forgetStoryResults(action.storyId);
        updateStatuses([[action.storyId, undefined]]);
      } else if (action.testMode) {
        mounts = startValidatingMount(mounts, action.storyId);
      }
    }
    if (action.type !== 'report') return;
    const settled = settleReport(mounts, action.storyId);
    mounts = settled.mounts;
    // A report older than a test run, or a mount that checked nothing, is no newer result: the last one stays.
    if (settled.overtaken || isSkippedReport(action)) return;
    forgetTestRun(action.storyId);
    rememberPanelResult(action.storyId);
    updateStatuses([[action.storyId, action]]);
  });
  api.on(TEST_RUN_CHANNEL, (event: unknown) => {
    const run = readTestRunEvent(event);
    if (run === undefined) return;
    receiveTestRun(run);
    updateStatuses(ranStoryIds(run).map((storyId) => [storyId, testRuns[storyId]?.report]));
  });
  const openPanel = (): void => {
    api.setSelectedPanel(PANEL_ID);
    api.togglePanel(true);
  };
  const openStoryInPanel = (storyId: string): void => {
    api.selectStory(storyId);
    openPanel();
  };
  // Selecting the status in the sidebar shows the details.
  statusStore.onSelect(openPanel);
  let remount = nextRemount(initialRemountState, { type: 'initial', validation: api.getGlobals().mokapiValidation }).state;
  const handle = (event: RemountEvent): void => {
    const next = nextRemount(remount, event);
    remount = next.state;
    const storyId = remountIfSelected(next.remount, api.getUrlState().storyId);
    if (storyId) api.emit(FORCE_REMOUNT, { storyId });
  };
  // The preview announces the initial globals with SET_GLOBALS, later changes with GLOBALS_UPDATED.
  api.on(SET_GLOBALS, ({ globals }: { globals: Record<string, unknown> }) => handle({ type: 'initial', validation: globals.mokapiValidation }));
  api.on(GLOBALS_UPDATED, ({ globals }: { globals: Record<string, unknown> }) => {
    const inStoryView = api.getUrlState().viewMode === 'story';
    handle({ type: 'switched', validation: globals.mokapiValidation, storyId: inStoryView ? api.getCurrentStoryData()?.id : undefined });
  });
  api.on(STORY_CHANGED, () => handle({ type: 'story-changed' }));
  // `loading` is the first phase of every render, `finished` the last one.
  api.on(STORY_RENDER_PHASE_CHANGED, ({ newPhase, storyId }: { newPhase: string; storyId: string }) => {
    const type = newPhase === 'loading' ? 'started' : newPhase === 'finished' ? 'finished' : undefined;
    if (!type) return;
    handle({ type, storyId });
    trackRendering({ type, storyId });
  });
  addons.add(TOGGLE_ID, {
    type: types.TOOL,
    title: TOGGLE_NAME,
    match: ({ viewMode, tabId }) => viewMode === 'story' && !tabId,
    render: () => <ValidationToggle />,
  });
  // Storybook's "Clear all statuses" calls `clear` of every test provider. The provider has no run of its own.
  addons.add(TEST_PROVIDER_ID, {
    type: types.experimental_TEST_PROVIDER,
    clear: () => {
      statusStore.unset();
      clearTestRuns();
    },
    render: () => <ContractWidgetRow onOpen={openStoryInPanel} />,
    // Storybook builds the menu when it opens, so reading the store once is current.
    sidebarContextMenu: ({ context }) => {
      const row = contextMenuRow(context, api.findAllLeafStoryIds(context.id), statusStore.getAll());
      if (!row) return null;
      return <MokapiContextMenuRow {...row} onOpen={openStoryInPanel} />;
    },
  });
  addons.add(PANEL_ID, {
    type: types.PANEL,
    title: () => <PanelTitle />,
    match: ({ viewMode }) => viewMode === 'story',
    render: ({ active }) => active ? <Panel /> : null,
  });
});

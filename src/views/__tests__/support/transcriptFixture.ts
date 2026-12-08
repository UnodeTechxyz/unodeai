import { buildTranscriptProjection, type TranscriptFacts } from '../../transcriptProjection';
import { encodeTranscript, type TranscriptEnvelope, type TranscriptIdentity, type TranscriptRow, type TranscriptSnapshot, type TranscriptSubscription } from '../../transcriptProjectionProtocol';
import type { ChatViewProvider } from '../../ChatViewProvider';
import type { WebviewBootResult } from './webviewBoot';

/** The same immutable projection used by the host; never an alternate transcript store. */
export function projectedRows(provider: ChatViewProvider) {
  return provider.projectionForTests()?.orderedItems.map(item => item.row) ?? [];
}

type FixtureShell = Record<string, any>;
export function bootProjection(page: WebviewBootResult): Extract<TranscriptEnvelope, { command: 'transcriptSnapshot' }> {
  const expression = page.script.match(/const initialProjection = (JSON\.parse\([^\n]+\));/);
  if (!expression) throw new Error('Expected emitted chat projection');
  return new Function(`return ${expression[1]}`)();
}
// Synthetic snapshots allocate a unique token per boot; same-token snapshots model contiguous
// replacements for renderer tests. Use freshSnapshot to simulate resubscription after a gap.
let fixtureToken = 0;
const fixtures = new WeakMap<WebviewBootResult, { subscription: TranscriptSubscription; snapshot: TranscriptSnapshot }>();

/** Build a synthetic projection against an actual emitted page, using its initial delivery identity. */
export function projectionFixture(page: WebviewBootResult, shell: FixtureShell, rows?: readonly (TranscriptRow | Record<string, any>)[], announce = false, options: { delta?: boolean; generation?: number; freshSnapshot?: boolean; dispositions?: TranscriptFacts<TranscriptRow, unknown, unknown, unknown>['dispositions'] } = {}) {
  if ('messages' in shell) throw new Error('Transcript fixture rows must be supplied to the projection builder, not the shell');
  let prior = fixtures.get(page);
  const first = !prior;
  if (!prior) {
    const initial = bootProjection(page);
    fixtureToken = Math.max(fixtureToken, initial.token);
    prior = { subscription: { page: initial.page, selection: initial.selection, token: initial.token }, snapshot: initial.snapshot };
  }
  const identity: TranscriptIdentity = { ...prior.snapshot.identity, hostInstanceId: shell.hostInstanceId ?? prior.snapshot.identity.hostInstanceId,
    agentId: shell.selectedAgentId ?? prior.snapshot.identity.agentId, conversationId: (shell.selectedAgentId ?? prior.snapshot.identity.agentId) || 'none', generation: options.generation ?? prior.snapshot.identity.generation };
  const selected = identity.agentId !== prior.snapshot.identity.agentId || identity.hostInstanceId !== prior.snapshot.identity.hostInstanceId;
  const { pendingApprovals, approvalAttention, approvalOutcomes, requestLimitOutcomes, outcomeRepairs, runningAgentIds,
    delegatingCounts, delegatingOut, waitingResultCounts, queuedStart, turnStartedAt, turnPhases, ...state } = shell;
  const facts: TranscriptFacts<TranscriptRow, unknown, unknown, unknown> = {
    orderedRows: (rows ?? prior.snapshot.orderedItems.map(item => item.row)).map(row => ({ kind: 'message', ...row })),
    dock: { pendingApprovals, approvalAttention, approvalOutcomes, requestLimitOutcomes, outcomeRepairs },
    liveness: { runningAgentIds, delegatingCounts, delegatingOut, waitingResultCounts, queuedStart, turnStartedAt, turnPhases },
    window: prior.snapshot.window, dispositions: options.dispositions ?? [],
  };
  const commit = buildTranscriptProjection(identity, facts, prior.snapshot);
  const delta = options.delta ? commit.delta : undefined;
  const subscription = { page: prior.subscription.page, selection: prior.subscription.selection + Number(selected), token: options.freshSnapshot || selected || (first && !delta) ? ++fixtureToken : prior.subscription.token };
  fixtures.set(page, { subscription, snapshot: commit.snapshot });
  return { ...encodeTranscript(subscription, commit.snapshot, delta), state, announce };
}

/** Semantic publication carries the shell as well as one typed projection transaction. */
export function isProjectionState(command: unknown): boolean {
  return command === 'transcriptSnapshot' || command === 'transcriptDelta';
}

/** Rows changed by this actual host publication, not a reconstructed legacy state. */
export function publishedRows(message: any): any[] {
  return (message?.command === 'transcriptSnapshot' ? message.snapshot.orderedItems
    : message?.command === 'transcriptDelta' ? message.delta.upserts : []).map((item: any) => item.row);
}

export function publishedProjectionFields(message: any) {
  const payload = message?.snapshot ?? message?.delta;
  return { ...payload?.dock, ...payload?.liveness };
}

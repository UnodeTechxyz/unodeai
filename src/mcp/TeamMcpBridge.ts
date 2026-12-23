/*---------------------------------------------------------------------------------------------
 *  UnodeAi - TeamMcpBridge (P2#12, foundation)
 *  Adapts the existing PM delegation tools (TeamTools: list_agents / assign_task / broadcast /
 *  run_checks) to the MCP client surface (listTools / callTool). This is the reusable CORE of
 *  "let a Claude-backed PM delegate too": today TeamTools is injected only into the in-process
 *  OpenAICompatBackend; a claude agent can only get team tools through MCP.
 *
 *  STATUS: this bridge is the transport-agnostic core. To actually hand it to claude it must be
 *  hosted behind an MCP endpoint (a local streamable-http server, or a stdio server subprocess)
 *  and added to claude's --mcp-config. That hosting/IPC layer + live verification is the remaining
 *  work. The bridge itself is unit-tested here so the core logic — tool
 *  discovery + call routing back through the MessageBus — is proven independently of transport.
 *--------------------------------------------------------------------------------------------*/

import { PM_TASK_CLOSURE_TOOL, type PmTaskClosure, type PmTaskTarget } from '../observability/PmTaskClosure';
import { McpClient, McpToolDef } from './MCPHub';
import { ToolSpec } from '../backend/WorkspaceTools';
import { CoordinatorCloseoutState } from '../backend/TeamTools';
import type {
  TeamMcpCallScope,
  PublishedTurnDelivery,
  TurnContentReceipt,
  TurnContentReceiptDelivery,
  TurnDelegationReceipt,
} from '../backend/TeamTools';
import type { TaskAttemptCard } from '../backend/TaskContract';
import type { DelegationContentSource } from '../session/TurnContextManifest';
import { externalToolOutcome, hostToolFailed, type HostToolOutcome, type ToolOutcome } from '../backend/toolSummary';
import { CLAUDE_HOSTED_TEAM_READS } from '../backend/HostToolNames';

/** The slice of TeamTools the bridge needs (TeamTools satisfies this structurally). */
export interface TeamToolset {
  specs(): ToolSpec[];
  has(name: string): boolean;
  run(name: string, args: Record<string, unknown>): Promise<string>;
  /** The host's typed decision for the call. Toolsets without it are treated as external text. */
  runOutcome?(name: string, args: Record<string, unknown>, scope?: TeamMcpCallScope): Promise<HostToolOutcome>;
  /** Host-visible receipt for a legacy MCP call that was translated to the current async contract. */
  noteCompatibilityAlias?(from: string, to: string): void;
  cancelPending?(reason?: string): number;
  closePmTask?(target: PmTaskTarget, kind: PmTaskClosure['kind']): Promise<PmTaskClosure | undefined>;
  /** v0.9.103 (F1): the host stopped the coordinator's session; its delegations end interrupted, not cancelled. */
  interruptPending?(): number;
  holdForEnforcement?(offendingHandle: string | undefined): void;
  hasPendingDelegationWork?(): boolean;
  coordinatorCloseoutState?(): CoordinatorCloseoutState;
  /** Framework-observed passing coordinator verification, including a native verification-like shell run. */
  noteCoordinatorVerificationPassed?(observedAt?: number): void;
  setDelegationContentSources?(sources: readonly DelegationContentSource[] | undefined): void;
  /** Starts a fresh turn-local content receipt scope. */
  beginTurnContentReceipts?(): void;
  /** Host-authored per-turn dispatch receipt; present even when the count is zero. */
  turnDelegationReceipt?(): TurnDelegationReceipt;
  /** Registers host-returned source bytes under an opaque, current-turn receipt id. */
  registerTurnContentReceipt?(content: string, delivery?: TurnContentReceiptDelivery): TurnContentReceipt | undefined;
  /** Claude: the host observed that receipt's exact result reach the model (v0.9.88 §5.5). */
  markTurnContentReceiptDelivered?(receiptId: string): boolean;
  discardPendingTurnContentReceipt?(receiptId: string): void;
  /** Consumes a terminal delivery that the backend must publish as the real assistant reply. */
  takePublishedTurnDelivery?(): PublishedTurnDelivery | undefined;
  /** True while a host-published receipt is waiting to replace raw terminal streaming text. */
  hasPendingTurnDelivery?(): boolean;
  /** v0.9.103: this turn accepted its terminal delivery; true until the next turn begins, also once it is consumed. */
  hasAcceptedTurnDelivery?(): boolean;
  /** v0.9.103: whether a message of the person waits, unread, in the running turn; no delivery is accepted meanwhile. */
  setPendingSteerPredicate?(predicate: (() => boolean) | undefined): void;
  hasTeammates?(): boolean;
  canCoordinatorExecute?(toolName: string): boolean;
  currentCoordinatorTaskAttempt?(): TaskAttemptCard | undefined;
  finishCoordinatorAttempt?(state?: 'cancelled' | 'settled'): void;
}

const DELEGATION_RESULT_CONTINUATION_NOTE =
  '[orchestration] The delegated result above is not automatically the final user-facing answer. ' +
  'This is the turn that received the result, so if it completed an implementation step in your active plan, continue now: inspect ' +
  'only if needed, run_checks or send the work to a reviewer, update todos, and delegate any remaining ' +
  'steps. If this was only an informational delegation, summarize the result for the user. ' +
  // The user outranks this note. Once their message could actually REACH a busy agent (it used to be
  // silently dropped), a PM told "drop that task" got this note pulling it the other way and oscillated.
  'THE USER OVERRIDES THIS: if they have since told you to drop, pause, or change this work, do what THEY ' +
  'asked and do not resume the plan — this note never outranks a more recent instruction from the user.';

/**
 * Exposes a TeamToolset as an MCP client. listTools() maps the OpenAI-style tool specs to MCP tool
 * defs; callTool() routes back through TeamTools (which delegates over the MessageBus and awaits).
 */
export type TeamBridgeStop = { kind: 'pm-enforcement'; offendingToolUseId?: string };

export class TeamMcpBridge implements McpClient {
  private closed = false;
  private stopReason?: TeamBridgeStop;
  private epoch = 0;
  private dispatchCalls = new Map<string, Set<string> | undefined>();

  constructor(private team: TeamToolset, private readonly lifecycle?: {
    hold(): void;
    closed(): void;
    current(): boolean;
  }) {}

  private current(): boolean {
    return !this.closed && (this.lifecycle?.current() ?? true);
  }

  prepareClose(reason: TeamBridgeStop): void {
    if (!this.current() || this.stopReason) return;
    this.stopReason = reason;
    const handles = reason.offendingToolUseId ? this.dispatchCalls.get(reason.offendingToolUseId) : undefined;
    this.lifecycle?.hold();
    this.team.holdForEnforcement?.(handles?.size === 1 ? handles.values().next().value : undefined);
  }

  async listTools(): Promise<McpToolDef[]> {
    return this.team.specs().map((s: ToolSpec) => ({
      name: s.function.name,
      description: s.function.description,
      inputSchema: s.function.parameters as Record<string, unknown>,
    }));
  }

  async readOnlyToolNames(): Promise<readonly string[]> {
    if (!this.team.runOutcome) return [];
    return (await this.listTools()).map(tool => tool.name)
      .filter(name => CLAUDE_HOSTED_TEAM_READS.has(name) && this.team.has(name));
  }

  discardPendingTurnContentReceipt(receiptId: string): void {
    this.team.discardPendingTurnContentReceipt?.(receiptId);
  }

  async callTool(name: string, args: Record<string, unknown>, _signal?: AbortSignal): Promise<string> {
    return (await this.callToolOutcome(name, args, _signal)).output;
  }

  /**
   * v0.9.91: the team tool's host decision, kept typed. Flattening it into text let Claude report a refused
   * delegation as a successful call and made Codex guess from the wording.
   */
  async callToolOutcome(name: string, args: Record<string, unknown>, signal?: AbortSignal, toolUseId?: string): Promise<ToolOutcome> {
    const epoch = this.epoch;
    const current = () => this.current() && !this.stopReason && this.epoch === epoch && !signal?.aborted;
    const ended = () => hostToolFailed('This team call ended when its PM turn stopped.');
    if (!current()) return ended();
    if (name === PM_TASK_CLOSURE_TOOL) return hostToolFailed('Error: unknown team tool.');
    const translated = translateLegacyTeamTool(name);
    if (translated !== name) {
      this.team.noteCompatibilityAlias?.(name, translated);
    }
    if (!this.team.has(translated)) {
      return hostToolFailed(`Error: unknown team tool "${name}".`);
    }
    let handles: Set<string> | undefined;
    if (toolUseId) {
      // A repeated transport ID is ambiguous, even when both calls have the same name.
      handles = this.dispatchCalls.has(toolUseId) ? undefined : new Set();
      this.dispatchCalls.set(toolUseId, handles);
    }
    const outcome: ToolOutcome = typeof this.team.runOutcome === 'function'
      ? await this.team.runOutcome(translated, args, { current, signal, dispatched: handle => handles?.add(handle) })
      : externalToolOutcome(await this.team.run(translated, args));
    if (!current()) return ended();
    return shouldAppendDelegationContinuation(translated, outcome.output)
      ? { ...outcome, output: `${outcome.output}\n\n${DELEGATION_RESULT_CONTINUATION_NOTE}` }
      : outcome;
  }

  /**
   * v0.9.103 (F1): the bridge closes when its launch ends, whatever ended it: a restart, a settings change, closing the
   * window, the process ending. That is the host's stop, so every delegation still out is interrupted and can be
   * replaced. The person's Stop has already cancelled them through `cancelDelegations`; this then finds nothing.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.dispatchCalls.clear();
    if (this.stopReason?.kind !== 'pm-enforcement') {
      this.team.interruptPending?.();
      this.lifecycle?.closed();
    }
  }

  /** v0.9.103 (F1): the person's Stop: every delegation of this coordinator is cancelled, as Stop always did. */
  cancelDelegations(reason: string): number {
    return this.team.cancelPending?.(reason) ?? 0;
  }

  closePmTask(target: PmTaskTarget, kind: PmTaskClosure['kind']): Promise<PmTaskClosure | undefined> {
    return this.team.closePmTask?.(target, kind) ?? Promise.resolve(undefined);
  }

  /** Claude's stream backend needs the same report-only closeout state as the in-process backend. */
  coordinatorCloseoutState(): CoordinatorCloseoutState | undefined {
    return this.team.coordinatorCloseoutState?.();
  }

  hasPendingDelegationWork(): boolean {
    return this.team.hasPendingDelegationWork?.() ?? false;
  }

  /** Let the native Claude shell path discharge only acceptances that pre-date its observed passing check. */
  noteCoordinatorVerificationPassed(observedAt?: number): void {
    if (this.current() && !this.stopReason) this.team.noteCoordinatorVerificationPassed?.(observedAt);
  }

  /** Keep Claude-backed coordinators on the same bounded source-handoff contract as in-process ones. */
  setDelegationContentSources(sources: readonly DelegationContentSource[] | undefined): void {
    if (this.current() && !this.stopReason) this.team.setDelegationContentSources?.(sources);
  }

  /** Keep receipt ids turn-local for Claude-backed coordinators just as for in-process ones. */
  beginTurnContentReceipts(): void {
    if (!this.current() || this.stopReason) return;
    this.epoch++;
    this.dispatchCalls.clear();
    this.team.beginTurnContentReceipts?.();
  }

  turnDelegationReceipt(): TurnDelegationReceipt | undefined {
    return this.team.turnDelegationReceipt?.();
  }

  /** Register files-bridge result bytes without exposing the bytes in the model-facing bridge contract. */
  registerTurnContentReceipt(content: string, delivery?: TurnContentReceiptDelivery): TurnContentReceipt | undefined {
    return this.current() && !this.stopReason ? this.team.registerTurnContentReceipt?.(content, delivery) : undefined;
  }

  markTurnContentReceiptDelivered(receiptId: string): boolean {
    return this.current() && !this.stopReason && this.team.markTurnContentReceiptDelivered?.(receiptId) === true;
  }

  /** The accepted terminal protocol payload replaces the CLI's unconstrained result text. */
  takePublishedTurnDelivery(): PublishedTurnDelivery | undefined {
    return this.current() && !this.stopReason ? this.team.takePublishedTurnDelivery?.() : undefined;
  }

  hasPendingTurnDelivery(): boolean {
    return this.team.hasPendingTurnDelivery?.() === true;
  }

  /** v0.9.103: the stable accepted state, not the pending slot that the delivery's consumption empties. */
  hasAcceptedTurnDelivery(): boolean {
    return this.team.hasAcceptedTurnDelivery?.() === true;
  }

  /** v0.9.103: the Claude backend registers whether a message of the person is written and not yet read. */
  setPendingSteerPredicate(predicate: (() => boolean) | undefined): void {
    if (!this.closed && !this.stopReason) this.team.setPendingSteerPredicate?.(predicate);
  }

  hasTeammates(): boolean {
    return this.team.hasTeammates?.() === true;
  }

  canCoordinatorExecute(toolName: string): boolean {
    return this.team.canCoordinatorExecute?.(toolName) === true;
  }

  currentCoordinatorTaskAttempt(): TaskAttemptCard | undefined {
    return this.team.currentCoordinatorTaskAttempt?.();
  }

  finishCoordinatorAttempt(state: 'cancelled' | 'settled' = 'settled'): void {
    if (this.current() && !this.stopReason) this.team.finishCoordinatorAttempt?.(state);
  }
}

function shouldAppendDelegationContinuation(name: string, out: string): boolean {
  return name === 'collect_ready_tasks' && !out.includes(DELEGATION_RESULT_CONTINUATION_NOTE);
}

/** A pre-v0.9.52 bridge can name these aliases after the current manifest stopped advertising them. */
function translateLegacyTeamTool(name: string): string {
  switch (name) {
    case 'assign_task':
    case 'assign_task_async':
      // Keep old clients on the explicit legacy compiler. `dispatch_task` intentionally rejects a
      // missing contract; translating straight to it would either break compatibility or tempt the
      // host to infer a capability contract from prose.
      return 'assign_task_async';
    case 'await_tasks':
      return 'collect_ready_tasks';
    default:
      return name;
  }
}

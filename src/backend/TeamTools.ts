/*---------------------------------------------------------------------------------------------
 *  UnodeAi - TeamTools
 *  The delegation tool surface given to a coordinator agent (the PM). Lets one agent manage
 *  others: see the roster, hand a task to a teammate and wait for the result, or broadcast.
 *
 *  This is what turns the "pm" role from a teammate that merely writes a plan into an
 *  orchestrator that actually drives the crew. It plugs into the MessageBus we already use, so
 *  an assign_task simply flows through SessionManager's normal routing to the target's backend.
 *
 *  Decoupled from SessionManager via the TeamView interface so the backend layer stays
 *  independent of session/.
 *--------------------------------------------------------------------------------------------*/

import { describeNativeSubagent, type NativeSubagentSnapshot } from '../session/TurnTiming';
import { nativeSubagentForTask, type PmAttemptActivity } from '../session/PmLiveStrip';
import { restoredResultNote, type RestoredResultProvenance } from '../orchestration/restoredResultNote';
import { AsyncLocalStorage } from 'async_hooks';
import type { RunLedger } from '../observability/RunLedger';
import type { PmTaskTarget, PmTaskClosure, PmStopReceipt } from '../observability/PmTaskClosure';

export interface PmTaskClosureOwner {
  ledger: Pick<RunLedger, 'pmTaskTarget' | 'matchesPmTaskTarget' | 'pmTaskClosure' | 'pmTaskFollowUpBlocked'
    | 'requestPmTaskClosure' | 'settlePmTaskClosure' | 'registerPmTaskWake' | 'claimPmTaskWake' | 'releasePmTaskWake'
    | 'recordPmPendingTask' | 'endPmPendingTask'>;
  /** Resolves only after the ledger snapshot is durably saved. No stop precedes this boundary. */
  persist: () => Promise<void>;
  /** Optional async host receipt. The default uses the existing exact-handle cancellation callback. */
  stop?: (event: DelegationCancellationEvent) => Promise<PmStopReceipt>;
}
import { HOST_TEAM_TOOL_NAMES } from './HostToolNames';
import type { DelegationResultProjection } from './DelegationResultProjection';
import { displayProcessExitCode } from './processExitCode';
import { posixCommandDiagnostic } from './posixCommandDiagnostic';
import { commandCapabilityText, type LiveCommandCapability } from './LiveCommandCapability';
import { v4 as uuidv4 } from 'uuid';
import * as path from 'node:path';
import { randomBytes } from 'crypto';
import { verbatimSpanOf, type VerbatimSpan } from './TurnContentDelivery';
import { MessageBus } from '../bus/MessageBus';
import { projectStandingWork, type DeclaredCheckState, type StandingWorkAttempt, type StandingWorkProjection } from '../observability/StandingWork';
import { requiredOutputsNotWritten } from '../observability/RunRemaining';
import { markRequiredOutputs, outputsObservedOnDisk, statPlace, type MayLookAt, type RequiredOutputMarks, type StatPlace } from './requiredOutputDisk';
import { ToolSpec } from './WorkspaceTools';
import { CommandApprover, gateShellCommand } from './ShellCommandGate';
import type { PrepareDirectCommand } from './CommandExecution';
import { createDirectCommandPreparer, resolveDeclaredDirectShell } from './DirectCommandExecution';
import { CommandPolicy } from './CommandPolicy';
import { resolveHostExecutable } from '../security/HostExecutableResolver';
import { isMisconfiguredCheckOutput } from './completionGate';
import type { VerificationCheckOutcome } from './CompletionVerificationCheck';
import { TaskClaimRegistry } from './TaskClaimRegistry';
import { DelegationTurnEvidence, type EmptyReplyAttempt, type TurnResponseOutcome } from './AgentBackend';
import { describeEmptyReply, emptyReplyReason, parseResponseOutcome } from './emptyReplyOutcome';
import { boundedTaskEndReason, CHECK_INTERRUPTED_TASK_EFFECTS, describeInterruptedWork,
  markInterruptionDeliveredInTool, parseInterruptedWork, type InterruptedWork } from './InterruptedWork';
import { undeliveredExchangeLine } from '../session/TaskExchanges';
import { DelegationCompletionState, DelegationTaskScope, type Message, type SessionStatus } from '../types';
import type { DelegationContentSource } from '../session/TurnContextManifest';
import { parseWordReviewViews } from '../office/word/WordReviewViews';
import { isDispatchCandidate } from '../session/CoordinatorIdentity';
import {
  evaluateVerificationPlan,
  formatVerificationPlan,
  parseVerificationPlan,
  type VerificationPlan,
  type VerificationSensorKind,
} from './VerificationPlan';
import {
  compileTaskContract,
  formatTaskAttemptCard,
  isOutsideContractPath,
  legacyTaskContract,
  normalizeWorkspacePathsInInstruction,
  preflightInputGrants,
  requestedScopeNotEnforced,
  REQUESTED_SCOPE_NOT_ENFORCED,
  TASK_SCOPE_GUIDANCE,
  type ContractAdmissionPolicy,
  taskReadinessIssues,
  type CandidateContractAgent,
  type ContextGapReason,
  type EffectiveTaskContract,
  type InputGrant,
  type OutsideInputAccess,
  type OutsideOutputAccess,
  type ReadyTaskArtifact,
  type RetryLink,
  type RetryStage,
  type ReviewTargetChangeAtSettlement,
  type TaskAttemptCard,
  type TaskContextGap,
  TaskInputResolver,
} from './TaskContract';
import type { ReviewPolicyPreflightDecision } from '../policy/ReviewPolicyPreflight';
import { formatTaskDocumentEvidence, type ReviewDocumentDelivery, type TaskDocumentEvidence } from './TaskDocumentRead';
import { reviewDocumentCoverageLine } from '../observability/DelegationEvidencePresentation';
import { describeReviewEvidenceState, reviewEvidenceParameter, type ReviewEvidenceState } from './ReviewEvidence';
import {
  FINDING_ACTIONS, FINDING_REASON_MAX_CHARACTERS, FINDING_REASON_REQUIRED, MAX_FINDING_DISPOSITIONS, parseFindingRefText,
  renderReviewFindingsBlock, sameFindingRef, type FindingAction, type FindingDispositionsV1, type ReviewFindingRefV1, type ReviewReportCapture,
} from './ReviewFindings';
import { describeSavedBatches, formatSavedBatches } from './TaskCheckpoints';
import { isPathInsideOrEqual } from './pathContainment';
import { accessNeedLabel, needsAccessResult, type AccessNeed, type ResumeReservation, type SettledPreparationInput, type TaskResumeAdmission } from '../host/TaskResumeRefs';
import { documentDraftPartSummary, type DocumentDraftCustodian, type DraftRef, type SourceCheck } from './DocumentDraftCustody';
import { physicalPath } from './workspacePath';
import { samePath } from './folderAccess';
import { similarTaskMatch, type SimilarTaskSubject } from './SimilarTaskNotice';
import { describeCheckpointProgress, type CheckpointProgressSnapshot } from '../session/TaskCheckpointProgress';
import {
  awaitRequestBoundary,
  isGovernedTeamTool,
  REQUEST_LIMIT_STOPPED_REFUSAL,
  type RequestBoundary,
} from './requestBoundary';
import {
  hostToolFailed,
  hostToolRefused,
  hostToolSucceeded,
  modelFacingToolOutput,
  withHumanDeclineNote,
  type CanonicalToolFailureKind,
  type HostToolOutcome,
  type HostToolRefusalReason,
  type ToolResultFact,
} from './toolSummary';

/**
 * Whether the host can narrow this agent's filesystem boundary for one assignment.
 *
 * Only per-turn can enforce an assignment boundary. A confirmed fixed-session member may accept
 * an optional contract scope as intent; direct scope enforcement requests still refuse.
 */
export type TaskScopeCapability = 'per-turn' | 'fixed-session-only' | 'unavailable';

/** Route capability shared by roster projection and host scope admission. */
export function taskScopeForBackend(kind: string): TaskScopeCapability {
  return kind === 'openai-compat' ? 'per-turn' : kind === 'claude' || kind === 'codex' ? 'fixed-session-only' : 'unavailable';
}

function taskScopeGuidance(entries: readonly TeamRosterEntry[]): string {
  const unsupported = entries.filter((entry) => entry.capabilities?.taskScope !== 'per-turn')
    .map((entry) => entry.id);
  return TASK_SCOPE_GUIDANCE + (unsupported.length
    ? ` Current members without per-turn scope: ${JSON.stringify(unsupported)}.` : '');
}

export interface TeamRosterEntry {
  id: string;
  role: string;
  name: string;
  status: string;
  /** Host-only target root for snapshot resolution. list_agents never renders it. */
  workspaceRoot?: string;
  /**
   * What this teammate is *for*, in the words the role template uses.
   *
   * The knowledge-work roles — Content Strategist, Frontend Engineer, Product Designer, SEO Specialist —
   * all carry `role: 'custom'` by design, because the runtime role is a capability class and not a job
   * title. That is fine everywhere except here: `list_agents` rendered id and role only, so the whole
   * Website team arrived at the coordinator as four indistinguishable lines and the choice of specialist
   * was a coin toss it had no way to win. This is the field that makes them different.
   */
  specialty?: string;
  /**
   * What this teammate is equipped to do, by name.
   *
   * Two fields feed it and role templates use them inconsistently — the Content Strategist declares
   * `skills` and no playbooks, the Frontend Engineer declares playbooks and no `skills`. Sending only one
   * would leave whichever specialist chose the other field invisible for exactly the task it exists for.
   */
  skills?: readonly string[];
  /** Host-derived facts for delegation routing. They describe this connection's current usable surface,
   * not a persisted Capability Profile (that richer/provenanced object remains future work). */
  capabilities?: {
    read: boolean;
    write: boolean;
    shell: boolean;
    commandAvailability?: LiveCommandCapability;
    /** Sensors this exact target can reach through its actual backend/tool surface. */
    verificationSensors?: readonly VerificationSensorKind[];
    toolFamilies: readonly string[];
    /** The runtime behind this agent. A coordinator needs it to know what a scope can be asked of. */
    backend?: string;
    /** Whether a per-assignment folder scope can be enforced. See `TaskScopeCapability`. */
    taskScope?: TaskScopeCapability;
  };
}

/**
 * v0.9.97: what the host observes of the one execution that carries a delegation handle on a teammate.
 * `stopped` is shown only when the stop of that execution's process was observed; a stop that could not be
 * observed is `stop-unconfirmed`, never `stopped`.
 */
export type DelegationExecutionState = 'running' | 'queued' | 'stopping' | 'stopped' | 'stop-unconfirmed' | 'not-running'
  /** v0.9.103 slice 2: its turn ended at a waiting checkpoint; the attempt is live and waits for the coordinator's answer. */
  | 'waiting-for-answer';

export interface DelegationExecutionObservation {
  state: DelegationExecutionState;
  /** Host-authored: why a stop could not be confirmed. */
  detail?: string;
  /** v0.9.103 slice 2: for `waiting-for-answer`, the open or queued exchanges the attempt waits on. */
  exchangeIds?: readonly string[];
}

/** Minimal read view of the team, supplied by the extension from SessionManager. */
export interface TeamView {
  /** Capture the request that owns a queue entry, for its live scope checks when the worker is free. */
  captureQueuedAuthority?(coordinatorId: string, handle: string): (start: () => Promise<string>) => Promise<string>;
  isDispatchOwner?(coordinatorId: string): boolean;
  list(): TeamRosterEntry[];
  resolve(ref: string): { id: string } | undefined;
  /** Host-owned dry run of the real folder-scope intersection; no task is sent when it returns a reason. */
  preflightTaskScope?(agentId: string, scope: DelegationTaskScope, dispatcherId: string): string | undefined;
  /**
   * The dispatch was refused for that scope, or admitted it narrowed: offer the person the grant for each outside target
   * the task cannot reach with the access it asked for.
   */
  offerTaskScopeAccess?(agentId: string, scope: DelegationTaskScope, dispatcherId: string): void;
  /** v0.9.100: the outside targets an admitted scope cannot reach with the access it asked for; empty when none. */
  taskScopeShortfall?(agentId: string, scope: DelegationTaskScope, dispatcherId: string): readonly string[];
  /**
   * v0.9.101 (A1): whether this agent, by its live authority in the dispatcher's request, can read an outside file a
   * contract names as an input. A projection of the host's existing facts; it grants nothing.
   */
  contractInputAccess?(agentId: string, target: string, dispatcherId: string): OutsideInputAccess;
  /**
   * v0.9.101 (A1): a dispatch was refused for an outside input no grant covers yet: offer the person Grant access for it.
   * `access` is what the work needs of it: an output needs Read + Write, so a Read chosen for it leaves its item open.
   */
  offerInputAccess?(target: string, dispatcherId: string, access?: 'read' | 'readwrite', consumer?: { agentId: string; handle?: string }): void;
  /**
   * v0.9.101 (G1): whether this agent, by its live authority in the dispatcher's request, can write an outside target a
   * contract names as an output. Read is not write. A projection of the host's existing facts; it grants nothing.
   */
  contractOutputAccess?(agentId: string, target: string, dispatcherId: string): OutsideOutputAccess;
  /**
   * v0.9.97: the host's view of the execution that carries `handle` on `agentId`: the turn running now, an
   * assignment still queued, or the stop of one. It is bound to the handle, never to the agent alone: a teammate
   * running a later turn is not running this task.
   */
  execution?(agentId: string, handle: string): DelegationExecutionObservation;
  interruptedWork?(agentId: string, handle: string, attemptId: string, turnId: string): InterruptedWork | undefined;
  /**
   * v0.9.97: how far the running task that carries `handle` is from its last saved batch, for a task dispatched for
   * delivery in batches. Undefined when that handle is not running on the agent, or the host cannot say.
   */
  workProgress?(agentId: string, handle: string): CheckpointProgressSnapshot | undefined;
}

/** v0.9.97: how much of a handle's saved batches one read returns; the rest are named and read by section. */
const SAVED_BATCHES_READ_MAX = 60_000;

const TEAM_TOOL_NAMES = new Set<string>(HOST_TEAM_TOOL_NAMES);

/** Per-result size cap in await_tasks output, to bound the PM's context/cost. */
const AWAIT_RESULT_MAX = 8000;
const DEFAULT_CANCEL_REASON = 'delegation cancelled by user';
/**
 * v0.9.103 (F1): what the teammate's own turn ends with when its coordinator's session was stopped by the host, not by
 * the person. The task is interrupted, not cancelled: it can be replaced.
 */
export const HOST_STOPPED_DELEGATION_REASON = 'Interrupted: its coordinator\'s session was stopped by UnodeAi.';
/** v0.9.97: an ended turn is not yet a stopped process; the stop's own outcome is observed and shown apart. */
const PROCESS_STOP_REPORTED_SEPARATELY =
  'UnodeAi then stops the process and shows "Stop unconfirmed" in the Team panel if that stop cannot be confirmed.';
/**
 * A blocking assignment gives the coordinator its turn back at `timeoutMs`, but the worker may still finish.
 * v0.9.102 (the Owner's field report, 2026-11-12): its correlation stays open until the attempt itself ends, by a
 * result, an error, an interruption (a lost worker, a reload) or a cancellation (cancel_task, Stop). A teammate that
 * finishes after the coordinator's wait always wakes the coordinator with its result; slow is not failed. Until then
 * the attempt keeps its grants, as the Owner decided.
 */
/** A worker can earn at most two extra blocking windows with host-observed work. */
const MAX_BLOCKING_WAIT_WINDOWS = 3;
/**
 * v0.9.103 (G5, the Owner's decision of 2026-11-12): a dispatch_task call is where the coordinator ends its turn, so the
 * progress report it owes the person is asked for here, not when an internal wait ends (a dispatch has none). The task
 * stays in progress, and its result wakes the coordinator however long it takes.
 */
const DISPATCHED_END_OF_TURN =
  'End this turn with a progress report to the user: what is delivered, what is still running and what blocks it. '
  + 'It is not the end of the request: UnodeAi opens a later PM turn when the result settles, however long it takes.';
/**
 * A rework reply wakes an idle coordinator, which may request rework again. Without a person in the loop that
 * cycle has no natural end, so only this many rework requests per handle are sent after the user last wrote.
 * v0.9.99 keeps this cap (the Owner's B14 decision) and adds its one-click continuation: a held request is
 * described to the person, and Continue rework sends it (`continueHeldRework`).
 */
export const MAX_AUTOMATIC_REWORK_ROUNDS = 2;

/** A rework request recorded but not sent because the automatic cap was reached. */
export interface ReworkHeldEvent {
  handle: string;
  /** This hold's own identity: Continue rework for it never sends a later hold of the same task. */
  holdId: number;
  agentId: string;
  /** The round this request would have been since the user last wrote. */
  rounds: number;
}

/**
 * What Continue rework did. `sent`: the held request went to the worker. `decided`: nothing is held any more (the
 * coordinator recorded another decision, the person wrote to it, or Stop cancelled its delegations). `stale`: a
 * newer revision of the result arrived after the hold. `running`: a rework of this task is already running, so a
 * second one is not started.
 */
export type ReworkContinueOutcome = 'sent' | 'decided' | 'stale' | 'running';

/** A host-published receipt never asks the coordinator to serialize source content back to the host. */
export type ReceiptDeliveryState = 'shown' | 'partial' | 'not-delivered';

/**
 * How the host knows a receipt's text reached the model (v0.9.88 §5.5):
 * - `delivered`: the host itself put the result into the model request (OpenAI-compatible);
 * - `pending-observation`: delivered only once the host observes that exact result reach the model (Claude);
 * - `end-check`: the host cannot observe delivery, so the model must return the check code from the result's
 *   last line; with the receipt id from its first line that shows the start and the end reached it, not the
 *   middle (Codex, Owner decision).
 */
export type TurnContentReceiptDelivery = 'delivered' | 'pending-observation' | 'end-check';

export interface TurnContentReceipt {
  id: string;
  /** Host-owned source text. It never enters an evidence callback or durable ledger. */
  content: string;
  delivered: boolean;
  /** End-check receipts only: the random code on the result's last line. */
  endCheck?: string;
}

export const CONTENT_RECEIPT_PENDING_ERROR = 'Error: The host has not observed this content reach you intact, so it cannot be shown as exact content.';
export const CONTENT_RECEIPT_END_CHECK_ERROR = 'Error: Pass the check code from the last line of that read result as end_check. The host confirms a Codex read only by its first and last lines.';
/** v0.9.103 §3.5: a publication refused while a message of the person waits to be read in this turn. */
export const PUBLICATION_STEER_PENDING_ERROR = 'Not published yet: the person sent a new message, which you will read next. Take it into account, then publish.';

export interface PublishedTurnDelivery {
  text: string;
  state: ReceiptDeliveryState;
  receiptId: string;
  visibleCharacters?: number;
  /** Shown and partial only: the receipt text inside `text`. */
  verbatim?: VerbatimSpan;
}

export interface TeamMcpCallScope {
  current(): boolean;
  signal?: AbortSignal;
  dispatched(handle: string): void;
}

interface ActiveDispatch {
  admittedOrQueued(): boolean;
  acceptQueue(): void;
  closeUserWait: (confirmedStop?: boolean) => void;
  /** Returns whether the host found the attempt running or queued; undefined when this host cannot stop one. */
  cancel: (reason?: string, provenance?: CoordinatorCancellationProvenance) => boolean | undefined;
  /**
   * v0.9.103 (F1): the host stopped the coordinator's session. The dispatch is settled as interrupted (`host-stopped`)
   * now; the returned step then asks the host to stop that exact attempt. Undefined when it had already ended.
   */
  interrupt: () => (() => void) | undefined;
  /** Who is running it. Cancelling the wait is not the same as stopping the teammate; both need the id. */
  agentId: string;
}

/** The original dispatch has settled, but its host-sent rework turn still owns live delegation work. */
interface ActiveRework {
  agentId: string;
  task: PendingAsyncTask;
  outstanding: number;
  dispose: () => void;
  seenTerminalMessageIds: Set<string>;
}

interface PendingAsyncTask {
  ref: string;
  promise: Promise<string>;
}

/**
 * v0.9.99: a dispatch queued behind overlapping work, from its handle until it is sent, cannot start, or is cancelled.
 * It is live work: cancel_task with its handle and Stop cancel it, also while it is being started, and
 * inspect_task_status reports it as queued and then as cancelled.
 */
interface QueuedDispatch {
  ref: string;
  contractId: string;
  placeholder: PendingAsyncTask;
  /**
   * `starting` from the release that let it go until it is sent; a cancellation in that window still wins. v0.9.103 (F1):
   * `interrupted` when the host stopped its coordinator's session first; it never starts afterwards either.
   */
  state: 'queued' | 'starting' | 'cancelled' | 'interrupted';
  stopListening: () => void;
  advance?: () => void;
  turn: number;
  sources: readonly DelegationContentSource[];
  cancelledAt?: string;
  /** v0.9.103 (F1): what its durable interrupted record is written from; the coordinator already holds its handle. */
  instruction: string;
  contract: EffectiveTaskContract;
  queuedAt: string;
  origin?: DispatchTurnOrigin;
  interruptedAt?: string;
}

/** v0.9.99: what a task's declaration says about its targets and effect, for the similar-task comparison. */
type SimilarTaskFields = Omit<SimilarTaskSubject, 'executorId' | 'instruction'>;

/**
 * v0.9.99: one dispatched task that a later dispatch to the same teammate is compared with. It is held in memory
 * only, with the bounded instruction fields the task already has; nothing of it is logged.
 */
interface SimilarTaskCandidate {
  agentId: string;
  fields: SimilarTaskFields;
  /** The instruction the task was dispatched with. */
  original: string;
  /** The latest needs-rework reason or continuation focus: what produced the result revision that stands now. */
  latest?: string;
  /** The last coordinator turn in which the task was dispatched, returned a result, or was sent back. */
  lastTurn: number;
}

export type DelegationWaitState =
  | 'not-started' | 'live-state-unavailable' | 'within-deadline' | 'settled-on-time' | 'cancelled-before-timeout'
  | 'timed-out-result-pending' | 'timed-out-result-arrived' | 'timed-out-no-result' | 'timed-out-cancelled'
  | 'interrupted';
export type DelegationResultState = 'pending' | 'ready' | 'delivered' | 'none';
export type DelegationReadReceiptState = 'all-observed' | 'partially-observed' | 'none-observed' | 'not-applicable';

interface LiveDispatchState {
  agentId: string;
  waitState?: DelegationWaitState;
  resultState: DelegationResultState;
  attemptId?: string;
  timedOutAt?: string;
  /** v0.9.97: a terminal result, error or interruption of the attempt itself was observed. A cancellation is not one. */
  executionEnded?: boolean;
}

/** A settled async delegation that can be delivered back to an idle coordinator. */
export interface AsyncDelegationResult {
  restoredProvenance?: RestoredResultProvenance;
  /** Host-issued result revision; not accepted from model tool arguments. */
  resultRevision?: number;
  handle: string;
  /** The agent id that produced the result. */
  ref: string;
  /** Already includes the framework evidence frame when evidenceEnabled is on. */
  text: string;
  /** Why this result exists: a delegated task's result, or a worker's reply to a rework request. */
  reason?: AsyncResultReason;
  /**
   * v0.9.91: how the delegation settled, recorded where it settled. Absent on a result retained before v0.9.91:
   * that result is not classified, and its text is never read to classify it.
   */
  outcome?: ToolResultFact;
  /**
   * v0.9.106: the numbered findings of the admitted review this result settles, read from the host's attempt while it
   * was live. In memory only; the ledger records it when the result is retained, joined by host identities.
   */
  reviewReport?: ReviewReportCapture;
}

export type AsyncResultReason = 'delegation-result' | 'rework-reply';

/** Bounded durable facts returned by the host-owned delegation-status query. */
export interface CoordinatorTaskStatus {
  toolChecks?: ClaudeToolCheck[];
  executionOutcome?: 'unknown' | 'not-executed' | 'observed';
  /** Live-only overlay; never written to the ledger. */
  nativeSubagent?: NativeSubagentSnapshot;
  pmClosure?: PmTaskClosure;
  pmPending?: 'queued' | 'access';
  result?: DelegationResultProjection;
  handle: string;
  runId?: string;
  agentId?: string;
  requestedAgent?: string;
  lifecycle: 'active' | 'settled' | 'cancelled' | 'interrupted' | 'timed-out' | 'policy-refused' | 'not-started' | 'unknown';
  /**
   * v0.9.97: the attempt's state as persisted, which `timed-out` does not show: a wait timeout leaves an attempt
   * `active` until its result, cancellation or interruption is recorded.
   */
  recordedState?: 'active' | 'settled' | 'cancelled' | 'interrupted';
  /** The teammate's agent-wide status. It never describes this handle's execution; see `execution`. */
  workerState?: SessionStatus | 'unknown';
  /** v0.9.97: this handle's own execution, as the host observes it. `unknown` when the host cannot say. */
  execution?: { state: DelegationExecutionState | 'ended' | 'unknown'; detail?: string; exchangeIds?: readonly string[] };
  waitState?: DelegationWaitState;
  resultState?: DelegationResultState;
  readReceiptState?: DelegationReadReceiptState;
  timedOutAt?: string;
  policyId?: string;
  policyReason?: string;
  /** Why the dispatch never started; no admitted worker result or policy refusal is implied. */
  refusalReason?: string;
  dispatchedAt?: string;
  terminalAt?: string;
  cancellationReason?: string;
  cancellationProvenance?: CoordinatorCancellationProvenance;
  interruption?: {
    reason: DelegationInterruptionReason;
    lastObservedAt: string;
    detectedAt: string;
    notStarted?: true;
    work?: InterruptedWork;
  };
  delivery?: { state: 'pending' | 'delivered' | 'not-observed'; observedAt?: string; via?: 'auto-wake' | 'collect-ready' | 'blocking-tool' };
  progress?: { observedAt: string; activity: string };
  evidenceOutcome?: DelegationOutcome;
  completionState?: DelegationCompletionState;
  requiredInputCount?: number;
  requiredInputReadNotObservedCount?: number;
  documentReads?: TaskDocumentEvidence;
  reviewDocumentCoverage?: string;
  contextGaps?: Array<{ inputId: string; reason: ContextGapReason }>;
  inputReceipts?: Array<{ inputId: string; supplied: boolean; reachable: boolean; readReceipt: 'observed' | 'not-observed' }>;
  disposition?: { value: CoordinatorDisposition; replacementHandle?: string; resultRevision?: number; replacementAdmitted?: true };
}

export function formatAssignedToolChecks(rows: readonly Pick<CoordinatorTaskStatus, 'handle' | 'toolChecks'>[]): string {
  return rows.flatMap(row => row.toolChecks?.map(check => `Task ${row.handle} · Tool check ${check.correlation}\n${formatClaudeToolCheck(check)}`) ?? [])
    .join('\n\n') || 'No tool-check timings were recorded for your matching tasks.';
}

/** A framework verdict on one delegated reply. Never derived from the worker's self-report alone. */
export type DelegationOutcome =
  | 'verified'
  | 'verification-failed'
  | 'no-applicable-sensor'
  | 'tool-activity-recorded'
  | 'replied-not-verified'
  | 'no-evidence'
  | 'required-input-read-not-observed'
  | 'timed-out';

/** A coordinator's explicit decision about a settled result. It is never inferred from result prose. */
export type CoordinatorDisposition =
  | 'accepted'
  | 'rejected'
  | 'needs-human'
  | 'needs-rework'
  | 'deferred'
  | 'accepted-with-caveat'
  | 'accepted-after-rework'
  | 'accepted-despite-framework-no-evidence'
  | 'superseded'
  | 'abandoned';

const COORDINATOR_DISPOSITIONS = new Set<CoordinatorDisposition>([
  'accepted', 'rejected', 'needs-human', 'needs-rework', 'deferred',
  'accepted-with-caveat', 'accepted-after-rework', 'accepted-despite-framework-no-evidence', 'superseded', 'abandoned',
]);
const ACCEPTANCE_DISPOSITIONS = new Set<CoordinatorDisposition>([
  'accepted', 'accepted-with-caveat', 'accepted-after-rework', 'accepted-despite-framework-no-evidence',
]);
const REJECTION_DISPOSITIONS = new Set<CoordinatorDisposition>(['rejected', 'needs-rework', 'superseded', 'abandoned']);
const REASON_REQUIRED_DISPOSITIONS = new Set<CoordinatorDisposition>([
  'rejected', 'needs-human', 'needs-rework', 'deferred', 'accepted-with-caveat', 'superseded', 'abandoned',
]);

export interface DelegationDispositionEvent {
  /** v0.9.106: the host's id of this decision; absent on decisions recorded before. */
  eventId?: string;
  handle: string;
  agentId: string;
  disposition: CoordinatorDisposition;
  /** Required for a rejection or a human handoff; recorded verbatim (within the bounded tool field). */
  reason?: string;
  recordedAt: string;
  /** The framework evidence shown before the coordinator made this decision. */
  outcome: DelegationOutcome;
  /** A superseded result must point at a real, separately dispatched replacement task. */
  replacementHandle?: string;
  /** v0.9.106: the standing result revision this decision was about, as the ledger recorded it. */
  resultRevision?: number;
  /** v0.9.106: the coordinator's decisions on named review findings, recorded with this decision. */
  findings?: FindingDispositionsV1;
}

/** v0.9.106: how the ledger answers a coordinator's finding references. */
export type FindingRefResolution =
  | { ok: true; refs: Array<{ ref: ReviewFindingRefV1; reviewHandle: string; hasTarget: boolean }> }
  | { ok: false; reason: string };

/** v0.9.106: a finding of a review's latest recorded findings that no decision of its request names yet. */
export interface UndecidedReviewFinding {
  ref: ReviewFindingRefV1;
  reviewHandle: string;
  /** The reviewer's words, redacted; absent when their text is no longer kept. */
  statement?: string;
}

/** A worker completed the host-sent rework turn for an already-settled delegation. */
export interface DelegationReworkReplyEvent {
  handle: string;
  agentId: string;
  repliedAt: string;
}

interface SettledDelegation {
  handle: string;
  agentId: string;
  outcome: DelegationOutcome;
  evidence?: DelegationEvidenceRecord;
  dispositions: DelegationDispositionEvent[];
  /** How many of `dispositions` came before the result that stands now. A rework reply is a new result: the
   *  `needs-rework` that asked for it is not a decision on it. */
  decisionsBeforeResult?: number;
  /**
   * v0.9.106 (retest R3): its teammate never took the task, because the teammate's start was refused (a typed fact of
   * the refusal, `startRefused`). There is no result to decide on. Once the coordinator was given the refusal, it no
   * longer counts as owing a decision; a decision the coordinator records on it still counts.
   */
  notTaken?: true;
}

/** The coordinator's decision on the result that stands now, if it recorded one. The history stays whole. */
function decisionOnStandingResult(entry: SettledDelegation): DelegationDispositionEvent | undefined {
  return entry.dispositions.length > (entry.decisionsBeforeResult ?? 0) ? entry.dispositions.at(-1) : undefined;
}

/** v0.9.106: the first line of a task, at most 80 characters, to name it in a notice. */
function taskLabelOf(text: string | undefined): string | undefined {
  const first = (text ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (!first) return undefined;
  const chars = [...first];
  return chars.length <= 80 ? first : `${chars.slice(0, 79).join('').trimEnd()}…`;
}

/** A refused dispatch has no settled-result handle, so it is retained as a separate coordinator receipt. */
interface RefusedDispatch {
  ref: string;
  reason: string;
  recordedAt: string;
  disposition: 'rejected-at-dispatch';
}

/** Coordinator states are report-only. They inform a continuation nudge but never lock a turn. */
export interface CoordinatorCloseoutState {
  coordinatorCancellations?: { count: number; entries: ReadonlyArray<{ agentName: string; coordinatorName: string; reason: string; cancelledAt: string }> };
  settledButUndisposed: number;
  /** v0.9.106: the results counted in `settledButUndisposed`: teammate, handle and the first line of the task. */
  undisposed?: ReadonlyArray<{ agentName: string; handle: string; task?: string }>;
  /** Settled results with an explicit current coordinator decision; never inferred from zero owed work. */
  recordedDispositionCount: number;
  /** Latest decision for each settled delegation, with a host-resolved agent name for a user-facing nudge. */
  latestDispositions: ReadonlyArray<{ agentName: string; disposition: CoordinatorDisposition }>;
  acceptedButUngated: number;
  /** Explicit plan facts remain reportable instead of being folded into unverified. */
  noApplicableSensor: number;
  verificationNotRun: number;
  verificationFailed: number;
  idleWithNoLiveWork: number;
  /** A result may be settled while a different delegation is still running; that is not a closeout point. */
  hasLiveDelegationWork: boolean;
  /** A settled result has an accepted host wake; the coordinator continues after its current turn. */
  hasQueuedDelegationContinuation?: boolean;
  /**
   * A task of this coordinator's current request waits for access. Its Waiting for access status and its items own the
   * next step, so the turn that ends this way does not lack a conclusion (smoke of 7128f103).
   */
  waitingForAccess?: boolean;
  /** Rework requests recorded but not sent because the automatic cap was reached since the user last wrote. */
  reworkHeldAtCap: ReadonlyArray<{ agentName: string; rounds: number }>;
  /** Whether this coordinator can actually run the project's configured objective check. */
  hasVerificationPath: boolean;
  /** Whether the coordinator has stated a conclusion for the work it took on. */
  assignmentClosed: boolean;
  /** True once this assignment dispatched or refused anything, or holds work a close did not cover: only then
   *  is a conclusion owed. */
  assignmentOpen: boolean;
}

/** A coordinator's own conclusion about the work it was given — not a judgement of any delegate's prose. */
export type AssignmentOutcome = 'complete' | 'partial' | 'blocked';

export interface AssignmentCloseoutEvent {
  outcome: AssignmentOutcome;
  summary: string;
  /** Required for partial and blocked. Each entry names one thing not done and why. */
  incomplete: { item: string; reason: string }[];
  recordedAt: string;
  /**
   * v0.9.94: present only when the coordinator closed while executing a contract of its own that the host
   * admitted as a review: what that review's evidence came to. Counts or `not-submitted`, never text.
   */
  reviewEvidence?: ReviewEvidenceState;
}

export interface DelegationEvidenceRecord {
  outcome: DelegationOutcome;
  /** Host-observed terminal transport shape; independent from framework evidence quality. */
  completionState: DelegationCompletionState;
  changedFiles: string[];
  hadToolActions: boolean;
  verification: { ran: boolean; passed: boolean; command?: string; source?: NonNullable<DelegationTurnEvidence['verification']>['source'] };
  unrecordedWrites: boolean;
  /**
   * v0.9.95: file changes the host refused for this attempt and that the attempt never made, counted by target.
   * Host-derived; absent when none was refused. With no file change made at all, the attempt is blocked.
   */
  refusedEffects?: number;
  /** The declared, content-free contract selected at task creation, if this is a v0.9.60 task. */
  verificationPlan?: VerificationPlan;
  /** Host evaluation of that specific plan; never inferred from model prose. */
  verificationPlanStatus?: 'no-applicable-sensor' | 'satisfied' | 'not-run' | 'failed';
  verificationSensors?: Array<{ kind: VerificationPlan['sensors'][number]; status: 'passed' | 'not-run' | 'failed' }>;
  /** Host-derived settlement counts. Never populated from a worker's message metadata. */
  requiredInputCount?: number;
  requiredInputReadNotObservedCount?: number;
  receiptSnapshots?: {
    timeout?: RequiredInputReceiptSnapshot;
    terminal?: RequiredInputReceiptSnapshot;
  };
  /** Independent task states and explicit artifact-ready receipts; neither changes DelegationOutcome. */
  contextGaps?: TaskContextGap[];
  taskArtifacts?: ReadyTaskArtifact[];
  inputGrants?: InputGrant[];
  documentReads?: TaskDocumentEvidence;
  reviewDocumentDelivery?: ReviewDocumentDelivery;
  /** v0.9.90 §7: the worker backend's typed delivery outcome when it was not an ordinary reply. */
  responseOutcome?: TurnResponseOutcome;
  /**
   * v0.9.94: for a delegated review the host admitted, what closing it recorded: the counts of evidence whose
   * citations the host checked, or `not-submitted`. Host-derived at settlement from the attempt registry, never
   * from the worker's message. The run ledger keeps it through the strict reader of this state, so it survives a
   * reload; a stored value that reader does not accept is left out.
   */
  reviewEvidence?: ReviewEvidenceState;
  /**
   * v0.9.102 (R4; design 6, 6.1): for that review, when the file it was dispatched for had other content by the time
   * it settled. Host-derived at settlement from the binding the review already holds; the run ledger does not keep it.
   */
  reviewTargetChange?: ReviewTargetChangeAtSettlement;
  /**
   * v0.9.102 (field fix 4): the contract's required outputs this attempt did not write at their contract path, and the
   * files it changed instead. Host-derived at settlement from the attempt's contract; the run ledger does not keep it.
   */
  requiredOutputGap?: RequiredOutputGap;
  /**
   * v0.9.103 (field smoke of d71485c5): required outputs no file tool wrote, which exist at their place and were created
   * or changed there since the task was dispatched (a command made them). Who wrote them is not recorded.
   */
  outputsObservedOnDisk?: Array<{ outputId: string; path: string }>;
}

/** v0.9.102 (field fix 4): see `DelegationEvidenceRecord.requiredOutputGap`. */
export interface RequiredOutputGap {
  missing: Array<{ outputId: string; path: string }>;
  written: string[];
}

export interface RequiredInputReceiptSnapshot {
  requiredInputCount: number;
  requiredInputReadNotObservedCount: number;
  observedAt: string;
}

/** A successful hand-off observed by the host. It is a dispatch receipt, not a worker claim. */
export interface DelegationDispatchEvent {
  /** The session host confirmed that the worker took the assignment. */
  started?: true;
  /** Host token allocated before task.assign can reach a worker, never while handling its final reply. */
  resultCompletion?: { attemptId: string; settledEventId: string };
  coordinatorId: string;
  handle: string;
  requestedAgent: string;
  agentId: string;
  instruction: string;
  /** Host-validated task contract. It contains sensor kinds only, never commands or prose. */
  verificationPlan?: VerificationPlan;
  /** Host-compiled immutable contract and its concrete execution attempt. */
  contract?: EffectiveTaskContract;
  attemptId?: string;
  scope?: DelegationTaskScope;
  /** Requested scopes become enforced only after the host's task-start receipt arrives. */
  scopeMode: 'per-turn-requested' | 'fixed-session-permissions';
  requestedScopeNotEnforced?: true;
  /** Host-derived explanation of why this exact agent was selected. */
  routing: DelegationRoutingReceipt;
  dispatchedAt: string;
  /** When present, the host records this dispatch and the interrupted original's supersession together. */
  replacesHandle?: string;
  replacementReason?: string;
  /**
   * v0.9.101 (G3): the replaced task is a settled one that did not finish, named by a host-issued resume_ref this
   * dispatch spent at admission. Absent for an interrupted original.
   */
  replacementBasis?: 'resume-ref' | 'continuation';
  /** A resume_ref spent at admission for work that was waiting for access before its first dispatch. */
  resumesPreparationHandle?: string;
  /**
   * v0.9.101 (G3, audit R5): the folders relative paths are in: the contract's (its outputs), resolved like the compiler,
   * and the teammate's own (the files it reports changed). Absolute; absent when the host did not know one.
   */
  pathBases?: { contract?: string; changes?: string };
  /**
   * v0.9.93: set together when the host dispatched this attempt as a retry of an earlier one. The ladder that
   * retries an empty reply writes them; nothing else may, and no reader infers a retry without them.
   */
  retryOfHandle?: string;
  retryStage?: RetryStage;
  /**
   * v0.9.93: the coordinator turn that issued this dispatch, read when the call ran. This receipt is published
   * when the worker admits the task, which can be after that turn has ended, so the host must not read the
   * coordinator's turn at that later moment.
   */
  originCorrelationId?: string;
  originTurnId?: string;
}

/** The coordinator turn a dispatch call ran in: its thread and its id. */
export interface DispatchTurnOrigin {
  correlationId?: string;
  turnId?: string;
}

export interface DelegationRoutingReceipt {
  taskClassification: 'implementation' | 'research-or-review' | 'general';
  requiredCapabilities: Array<'read' | 'write' | 'shell'>;
  compatibilityFilters: string[];
  selectionReason: string;
}

/** Present only for an explicit cancel_task action; absent means no such provenance was recorded. */
export interface CoordinatorCancellationProvenance {
  kind: 'coordinator-tool';
  actorId: string;
}

/** A terminal receipt for work the host stopped before it produced a result. */
export interface DelegationCancellationEvent {
  provenance?: CoordinatorCancellationProvenance;
  coordinatorId: string;
  handle: string;
  agentId: string;
  reason: string;
  cancelledAt: string;
  /**
   * v0.9.103 (F1): the host asks to stop this exact attempt because its coordinator's session was stopped by the host.
   * The coordinator has already settled it as interrupted; the teammate's receipt says interrupted, never cancelled.
   */
  interruption?: true;
}

/**
 * Why work ended without a result. v0.9.103 (F1): `host-stopped` is a stop UnodeAi made (a restart, a settings
 * change, closing the window, a process ending), never the person's Stop, which cancels.
 */
export type DelegationInterruptionReason = 'host-restarted' | 'worker-lost' | 'host-stopped' | 'worker-ended';

/** The typed reason of an interruption receipt; anything else is a lost worker. */
export function delegationInterruptionReasonOf(value: unknown): DelegationInterruptionReason {
  return value === 'host-restarted' || value === 'host-stopped' || value === 'worker-ended' ? value : 'worker-lost';
}

/** A terminal receipt for work whose live worker/host continuity was lost. */
export interface DelegationInterruptionEvent {
  coordinatorId: string;
  handle: string;
  agentId: string;
  /** Concrete attempt whose temporary grants must be released, when still present in this host. */
  attemptId?: string;
  reason: DelegationInterruptionReason;
  lastObservedAt: string;
  detectedAt: string;
  work?: InterruptedWork;
  /**
   * The task never started (it waited behind overlapping work, or in its teammate's inbox). For a host stop, these
   * details also let the ledger record the interruption if no row exists yet.
   */
  notStarted?: {
    requestedAgent: string;
    instruction: string;
    contract?: EffectiveTaskContract;
    queuedAt: string;
    originCorrelationId?: string;
    originTurnId?: string;
  };
}

/** A refused hand-off has no worker result but still belongs in coordinator accounting. */
export interface RefusedDispatchEvent {
  coordinatorId: string;
  handle?: string;
  requestedAgent: string;
  reason: string;
  recordedAt: string;
  /**
   * Independent orchestration state; absence means an ordinary dispatch refusal. v0.9.101 (H2a): `needs-access` is no
   * refusal: the dispatch is kept waiting for access the person has not granted yet.
   */
  taskState?: 'no-executor' | 'policy-refused' | 'not-started' | 'needs-access';
  policyId?: string;
  /** v0.9.93: the coordinator turn the refused call ran in; see `DelegationDispatchEvent`. */
  originCorrelationId?: string;
  originTurnId?: string;
  /** v0.9.101 (H2a): with `needs-access`, what the kept dispatch waits for, as the person's item names it. */
  awaitingAccess?: Array<{ label: string; path: string; access: 'read' | 'readwrite'; step: 'dispatch' }>;
}

/** How many dispatches keep the turn they were issued in, for a receipt or refusal that arrives later. */
const DISPATCH_ORIGINS_RETAINED = 200;

/** The origin of a dispatch as the two event fields, or nothing when the host named no running turn. */
function originFields(origin: DispatchTurnOrigin | undefined): { originCorrelationId?: string; originTurnId?: string } {
  return {
    ...(origin?.correlationId ? { originCorrelationId: origin.correlationId } : {}),
    ...(origin?.turnId ? { originTurnId: origin.turnId } : {}),
  };
}

/** v0.9.91: a delegation that settled with a result, observed by this host. */
const DELEGATION_SUCCEEDED: ToolResultFact = { status: 'success', observedBy: 'host' };

/** v0.9.91: a delegation that settled without a usable result, and why, observed by this host. */
function delegationFailed(failureKind: CanonicalToolFailureKind): ToolResultFact {
  return { status: 'failed', observedBy: 'host', failureKind };
}

/**
 * v0.9.91: one outcome for an invocation that delivers delegation results. A result whose settlement was not recorded
 * (one retained before v0.9.91) is never a success: it counts as an unknown outcome. One non-success fact, or several
 * identical ones, keeps its exact reason or failure kind. Different non-success facts cannot be kept without loss, so
 * they become one unknown outcome rather than a second, coarser label.
 */
export function aggregateDelegationFacts(facts: ReadonlyArray<ToolResultFact | undefined>): ToolResultFact {
  const settled = facts.map((fact) => fact ?? delegationFailed('outcome_unknown'));
  const unsuccessful = settled.filter((fact) => fact.status !== 'success');
  if (unsuccessful.length === 0) return DELEGATION_SUCCEEDED;
  const first = JSON.stringify(unsuccessful[0]);
  return unsuccessful.every((fact) => JSON.stringify(fact) === first) ? unsuccessful[0] : delegationFailed('outcome_unknown');
}

export function isAcceptanceDisposition(disposition: CoordinatorDisposition | undefined): boolean {
  return disposition !== undefined && ACCEPTANCE_DISPOSITIONS.has(disposition);
}

function backgroundCommandNote(metadata: unknown): string {
  return (metadata as { backgroundCommandRunning?: unknown } | undefined)?.backgroundCommandRunning === true
    ? '\n\n[UnodeAi] A background command for this task is still running.' : '';
}

function isRejectionDisposition(disposition: CoordinatorDisposition | undefined): boolean {
  return disposition !== undefined && REJECTION_DISPOSITIONS.has(disposition);
}

/** Findings a refused acceptance lists by name and words; the rest are counted. */
const UNDECIDED_FINDINGS_LISTED = 10;
const UNDECIDED_STATEMENT_EXCERPT = 120;

function wordList(words: readonly string[], conjunction: 'and' | 'or'): string {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${conjunction} ${words.at(-1)}`;
}

/**
 * v0.9.106 (field retest, 2026-11-18): why an acceptance of a review was refused, naming each finding no decision names
 * and how to decide it in the same call. The statements are the reviewer's words, quoted as text.
 */
export function undecidedFindingsRefusal(handle: string, disposition: CoordinatorDisposition,
  undecided: readonly UndecidedReviewFinding[]): string {
  const listed = undecided.slice(0, UNDECIDED_FINDINGS_LISTED).map((entry) => {
    const points = [...(entry.statement ?? '')];
    const excerpt = points.length > UNDECIDED_STATEMENT_EXCERPT ? `${points.slice(0, UNDECIDED_STATEMENT_EXCERPT).join('')}…` : points.join('');
    return `${entry.reviewHandle}#${entry.ref.findingId} (${excerpt ? JSON.stringify(excerpt) : 'text no longer kept'})`;
  });
  const more = undecided.length - listed.length;
  const actions = FINDING_ACTIONS.filter((action) => action !== 'fix-requested');
  const count = undecided.length === 1 ? '1 finding of its review has' : `${undecided.length} findings of its review have`;
  return `Error: ${disposition} of ${handle} was not recorded: ${count} no decision yet: ${listed.join('; ')}`
    + `${more > 0 ? `; and ${more} more` : ''}. Accepting a review does not decide its findings. Decide each one in this same `
    + 'call with findings entries {"finding": "<reviewHandle>#F<n>", "action": "...", "reason": "..."}. Here the action is '
    + `${wordList(actions, 'or')}; ${wordList(actions.filter((action) => FINDING_REASON_REQUIRED.has(action)), 'and')} need a reason. `
    + 'A finding that is not a defect is not-adopted, with your reason. To have a teammate fix one, first record needs-rework '
    + 'on the task that will fix it with that finding as fix-requested, or dispatch the fix with contract.fixes; then accept '
    + 'this review. The ledger was not changed.';
}

/**
 * The task a dispatch replaces: an interrupted one (`replaces_handle`), or, v0.9.101 (G3), a settled one a host-issued
 * resume_ref names. The ref's reservation goes with the dispatch: spent at admission, released when it ends unadmitted.
 * v0.9.101 (H2a): a ref of work that waited for access before any dispatch names no task: `handle` is absent, and
 * admission spends the ref and replaces nothing.
 */
type DispatchReplacement = { handle?: string; reason: string; resume?: ResumeBinding; continuation?: true };
interface ResumeBinding {
  reservation: ResumeReservation;
  /** The assignment was sent: from here the dispatch spends or releases the reservation. */
  bound: boolean;
  onAdmitted?: (handle: string) => void;
  /**
   * v0.9.101 (H2b): the kept draft the resumed task takes over, decided before its card was sent. Admission re-keys it to
   * the new attempt in the step that spends the ref and records the replacement.
   */
  adoption?: { custodian: DocumentDraftCustodian; draft: DraftRef; checkSource(): Promise<SourceCheck> };
}

/** v0.9.101 (G3): a contract sent beside a resume_ref. The ref is not used, and nothing is replaced. */
export const RESUME_REF_WITH_CONTRACT_REFUSAL = 'Error: resume_ref retries the original task\'s contract; omit contract, or '
  + 'dispatch without resume_ref for different work. The resume_ref was not used, and no task was replaced.';
const RESUME_REPLACEMENT_REASON = 'Retried by resume_ref with its own contract after the file access it lacked was granted.';

type TerminalTaskDisposition = {
  value: Extract<CoordinatorDisposition, 'superseded' | 'abandoned'>;
  replacementHandle?: string;
};

function terminalTaskDisposition(
  disposition: { value: CoordinatorDisposition; replacementHandle?: string } | undefined,
): TerminalTaskDisposition | undefined {
  if (disposition?.value !== 'superseded' && disposition?.value !== 'abandoned') return undefined;
  return {
    value: disposition.value,
    ...(disposition.replacementHandle ? { replacementHandle: disposition.replacementHandle } : {}),
  };
}

function describeTaskDisposition(disposition: { value: CoordinatorDisposition; replacementHandle?: string }): string {
  return disposition.value === 'superseded'
    ? `superseded by ${disposition.replacementHandle ?? 'another task'}`
    : disposition.value;
}

/**
 * v0.9.97: what a persisted record admits when the coordinator's tools hold no memory of the settlement, as after they
 * were rebuilt. A recorded result admits the result vocabulary, and so does an attempt cancelled after its wait timed
 * out: the timeout stands as its result, as it does in memory. A cancellation before any result takes no disposition.
 */
function persistedDispositionTarget(
  durable: CoordinatorTaskStatus | undefined,
): { agentId?: string; outcome?: DelegationOutcome; refusal?: string } | undefined {
  if (!durable?.agentId || !durable.recordedState) return undefined;
  if (durable.recordedState === 'settled') {
    return { agentId: durable.agentId, outcome: durable.evidenceOutcome ?? 'no-evidence' };
  }
  if (durable.recordedState === 'cancelled') {
    return durable.evidenceOutcome === 'timed-out'
      ? { agentId: durable.agentId, outcome: 'timed-out' }
      : { refusal: `Error: task ${durable.handle} was cancelled before any result. A cancellation is a terminal receipt and `
        + 'takes no disposition; dispatch the redo as new work. The ledger was not changed.' };
  }
  return undefined;
}

/** How far a stop of one attempt got, as the host observed it. Nothing is called stopped that was not seen to stop. */
function describeStopProgress(execution: DelegationExecutionObservation | undefined): string {
  switch (execution?.state) {
    case 'stopped':
      return 'Its process was seen to stop.';
    case 'stop-unconfirmed':
      return `UnodeAi could not confirm that its process stopped${execution.detail ? ` (${execution.detail})` : ''}; it may still be running.`;
    case 'stopping':
      return 'UnodeAi is stopping its process; its stop is not confirmed yet. inspect_task_status shows when it is.';
    case 'running':
    case 'queued':
      return 'The host still reports it as running; its stop is not confirmed yet.';
    default:
      return 'Whether its process stopped is not observed by this host.';
  }
}

/** One handle's execution for inspect_task_status. `unknown` is never shown as running or stopped. */
function describeExecution(execution: CoordinatorTaskStatus['execution']): string {
  if (!execution || execution.state === 'unknown') return 'unknown';
  if (execution.state === 'not-running') return 'not running';
  if (execution.state === 'stop-unconfirmed') return `stop-unconfirmed${execution.detail ? ` (${execution.detail})` : ''}`;
  // v0.9.103 slice 2: a live attempt whose turn ended waiting for the coordinator's answer; it is not dead work.
  if (execution.state === 'waiting-for-answer') {
    const ids = execution.exchangeIds?.length ? ` to ${execution.exchangeIds.join(', ')}` : '';
    return `waiting-for-answer (its turn ended waiting for your answer${ids}; answer with reply_to_task, do not redispatch it)`;
  }
  return execution.state;
}

/** v0.9.103: the state of a dispatch its teammate has not taken up yet, from this coordinator's live record of it. */
function unadmittedStateLine(live: LiveDispatchState, execution: CoordinatorTaskStatus['execution'], agentId: string): string {
  if (live.waitState === 'cancelled-before-timeout' || live.waitState === 'timed-out-cancelled') return 'state: cancelled before it started';
  if (live.waitState === 'interrupted') return 'state: interrupted before it started';
  // Codex's audit of c6424931, finding 1: it ended without being taken up, for example when its teammate failed to start.
  if (live.executionEnded) {
    return `state: ended before it started (${agentId} did not take it up; the error it reported says why). Dispatch it again once that is fixed.`;
  }
  return execution?.state === 'queued'
    ? `state: queued (it waits for ${agentId} to finish its other work, and starts automatically)`
    : `state: sent to ${agentId}, not started yet`;
}

/** The teammate's agent-wide status, worded so it can never be read as this handle's execution. */
function describeTeammateActivity(row: CoordinatorTaskStatus): string {
  const activity = row.workerState ?? 'unknown';
  const busy = activity === 'running' || activity === 'starting' || activity === 'consent_required';
  if (!busy) return activity;
  const state = row.execution?.state;
  if (state === 'running') return `${activity} this task`;
  if (state === undefined || state === 'unknown') return `${activity} (agent-wide; this task cannot be told apart)`;
  return 'busy, not with this task';
}


export interface TeamToolsOptions {
  pmTaskClosure?: PmTaskClosureOwner;
  /** Current host policy and the calling session's original request; supplied by product hosts. */
  runVerification?: () => Promise<VerificationCheckOutcome>;
  timeoutMs?: number;
  /** User-configured verify command (e.g. "npm run build"); run by run_checks. Empty = disabled. */
  verifyCommand?: string;
  cwd?: string;
  /**
   * v0.9.96: prepares the declared direct shell for run_checks. The same preparation is gated and runs the
   * command, so the gate and the executor never see two shells. Injectable so tests need no real build.
   */
  prepareCommand?: PrepareDirectCommand;
  commandPolicy?: CommandPolicy;
  /** Called when run_checks is blocked by CommandPolicy, so the extension can warn the user (B2).
   *  Kept as a vscode-free callback so TeamTools stays unit-testable. */
  onCommandBlocked?: (reason: string) => void;
  /** Non-blocking warning when a configured verify command names a path outside the workspace. */
  onConfigOutsideRoot?: (message: string, outsidePath: string, command: string) => void;
  /** 'ask'-mode approver, SAME one run_command uses. Without it, run_checks can't get past 'ask' and the
   *  PM deadlocks: its only verify path is blocked while run_command is delegate-gated. Optional for tests. */
  requestApproval?: CommandApprover;
  /** Router v1: called with a one-line audit string when a delegation is routed to a teammate
   *  (e.g. "Routed 'senior-dev' → senior-dev-2 (idle, least-recently-assigned)"). The extension wires
   *  it to the output channel so agent selection is explainable/reproducible. vscode-free for tests. */
  onRoute?: (line: string) => void;
  /** Max async delegations in flight at once (Option B). Beyond this, assign_task_async asks the PM
   *  to collect with await_tasks first — bounds teammate inbox pressure and PM wait time. */
  maxParallelDelegations?: number;
  /** Option B step 2: shared file-ownership registry. When set, assign_task_async's `files` are
   *  claimed and overlapping parallel dispatches are rejected up front. */
  claims?: TaskClaimRegistry;
  /** Host-owned attempt/grant registry shared with every worker tool surface. */
  taskInputResolver?: TaskInputResolver;
  /** Per-dispatch approval for a potentially user-derived coordinator brief crossing destinations. */
  approveCoordinatorBriefEgress?: (
    coordinatorId: string,
    targetAgentId: string,
    includesWordText?: boolean,
  ) => Promise<{ allowed: boolean; reason?: string }>;
  /** L3 agent-robustness escalation: switch a stuck teammate (returns nothing twice) to its fallback
   *  model for one more attempt. Wired to SessionManager.escalateToFallback. Returns what happened so
   *  the PM can be told precisely (e.g. "no fallback configured"). Absent in tests that don't need it. */
  escalate?: (agentId: string) => EscalateResult;
  /** Enable framework-verified delegation verdicts. Kept opt-in for standalone/legacy TeamTools hosts. */
  evidenceEnabled?: boolean;
  /** Host-selected coordinator identity. Supplying another id creates a worker-safe tool surface. */
  coordinatorId?: string;
  /** Receives a host-observed dispatch after the assignment was placed on the message bus. */
  onDelegationDispatched?: (event: DelegationDispatchEvent) => void;
  /** Production hosts wait for SessionManager's final identity-policy admission before recording dispatch. */
  waitForTaskAdmission?: boolean;
  /** Applies the same final policy evaluator to coordinator-only/delegate-preferred self execution. */
  admitCoordinatorAttempt?: (attempt: TaskAttemptCard) => ReviewPolicyPreflightDecision;
  /** Receives refusals that occurred before a worker was dispatched. */
  onDelegationRefused?: (event: RefusedDispatchEvent) => void;
  /**
   * Receives the framework verdict so team cards can show it independently of raw task completion. v0.9.97:
   * `executionEnded` is false for a wait that timed out: the attempt has not ended, and the run record keeps it
   * active until its result, cancellation or interruption.
   */
  onDelegationEvidence?: (event: {
    handle: string;
    agentId: string;
    outcome: DelegationOutcome;
    evidence: DelegationEvidenceRecord;
    executionEnded: boolean;
  }) => void;
  /** Receives a coordinator's explicit disposition so every rendered evidence surface can amend in place. */
  onDelegationDisposition?: (event: DelegationDispositionEvent) => void;
  bindBackgroundReply?: (agentId: string, handle: string, open: () => void) => boolean;
  retireBackgroundReply?: (agentId: string, handle: string) => boolean;
  /** Receives a rework-reply notice only if the existing async-result wake cannot be queued. */
  onDelegationReworkReply?: (event: DelegationReworkReplyEvent) => void;
  /** A rework request was held at the automatic cap; the host tells the person and offers Continue rework. */
  onReworkHeld?: (event: ReworkHeldEvent) => void;
  /** The coordinator stated a conclusion for its assignment, including one it could not finish. */
  onAssignmentCloseout?: (event: AssignmentCloseoutEvent) => void;
  /** Ask the host to interrupt this exact worker turn, never an agent selected by identity alone. */
  cancelDelegatedWorker?: (event: DelegationCancellationEvent) => boolean;
  /**
   * Stop a teammate's turn outright, whatever started it.
   *
   * `cancelDelegatedWorker` interrupts a *dispatch*, identified by handle. It cannot reach a turn a teammate
   * began because it received a message — a broadcast, a `send_message`, or the rework note
   * `record_task_disposition` forwards. That gap made a coordinator's authority conditional on how the work
   * had happened to start, which is not authority. Returns whether a running turn was actually stopped.
   */
  stopTeammate?: (agentId: string, reason: string, provenance?: CoordinatorCancellationProvenance) => boolean;
  /** Receives a terminal cancellation receipt. Cancellation is not a result disposition. */
  onDelegationCancelled?: (event: DelegationCancellationEvent) => void;
  /** Receives a terminal interruption when an admitted worker disappears without a result. */
  onDelegationInterrupted?: (event: DelegationInterruptionEvent) => void;
  /**
   * Notifies the host that a non-awaited async result is ready. The host may start an idle coordinator
   * turn and then call consumeAsyncResult(handle); until then the result remains collectable by
   * await_tasks. Kept vscode-free so the ownership/race rules are unit-testable here.
   */
  onAsyncResultReady?: (result: AsyncDelegationResult) => boolean | void;
  onDelegationNotStarted?: (handle: string, agentId: string, reason: string) => void;
  /** Settled-but-undelivered results restored after an extension-host restart. Live work is not resumed. */
  recoveredAsyncResults?: readonly AsyncDelegationResult[];
  /** Store a settled result before it can be collected or auto-delivered. */
  onAsyncResultRetained?: (result: AsyncDelegationResult) => void;
  resultRevisionFor?: (handle: string) => number | undefined;
  /**
   * v0.9.106: resolve "<reviewHandle>#F<n>" references to recorded review findings in the same run as `handle`.
   * Without it, finding references are refused.
   */
  resolveFindingRefs?: (handle: string, refs: readonly string[]) => FindingRefResolution;
  /**
   * v0.9.106 (field retest, 2026-11-18): the findings of `handle`'s latest recorded review that no decision of its request
   * names. An acceptance of that review is refused while any is left. Without it, nothing is refused for this.
   */
  undecidedReviewFindings?: (handle: string) => readonly UndecidedReviewFinding[];
  /** Remove a result from durable storage once the coordinator has consumed or cancelled it. */
  onAsyncResultConsumed?: (handle: string) => void;
  /** Records successful delivery separately from mailbox storage cleanup/cancellation. */
  onAsyncResultDelivered?: (handle: string, via: 'auto-wake' | 'collect-ready' | 'blocking-tool', revision?: number, claimed?: boolean) => void;
  claimAsyncResult?: (handle: string, via: 'collect-ready' | 'blocking-tool', revision?: number) => boolean;
  isAsyncWakeQueued?: (handle: string, revision?: number) => boolean;
  prepareAsyncResultDelivery?: (handle: string, revision?: number) => Promise<void>;
  onResultReworkStarted?: (handle: string) => void;
  isAsyncResultEligible?: (handle: string, revision?: number) => boolean;
  resultCloseoutBlockers?: () => readonly DelegationResultProjection[];
  /** Read-only current turn observation; the host matches the exact handle and member. */
  liveAttemptActivity?: (handle: string, agentId: string) => PmAttemptActivity | undefined;
  /** Read-only durable status projection scoped by the host to this coordinator. */
  inspectTaskStatus?: (handles?: readonly string[], correlationId?: string) => readonly CoordinatorTaskStatus[];
  inspectAssignedToolChecks?: (handles?: readonly string[]) => readonly Pick<CoordinatorTaskStatus, 'handle' | 'toolChecks'>[];
  /** v0.9.103: how a required output's place is looked at (tests). Defaults to the host's own local stat. */
  statOutputPlace?: StatPlace;
  /**
   * A terminal empty-delegation receipt. Its retry closure is host-owned: no rendered text, target, or
   * command crosses to a UI surface.
   */
  onDelegationEmptyOutcome?: (event: DelegationEmptyOutcomeEvent) => void;
  /** A late admission/refusal changed a footer that the host already published. */
  onTurnDelegationReceiptChanged?: (event: TurnDelegationReceipt) => void;
  /** v0.9.93: the coordinator turn that is running now, asked when a dispatch call runs. */
  turnOrigin?: () => DispatchTurnOrigin | undefined;
  /**
   * v0.9.93: the first-action gate of the coordinator's turn. `arrived` is asked before a dispatch or a
   * `close_assignment` call runs. False means the host already ended the attempt the call belongs to, or the
   * process these tools were built for, and the call is refused without running. `answered` reports the host's
   * answer to a call that was let through. Whoever builds the tools binds both to the launch they serve.
   */
  firstAction?: {
    arrived(tool: FirstActionTeamTool): boolean;
    answered(tool: FirstActionTeamTool, accepted: boolean): void;
  };
  /**
   * v0.9.94: the request limit of the coordinator these tools serve. It is asked before a call that dispatches,
   * broadcasts or runs the checks; reading results, closing the assignment and stopping a teammate never ask.
   */
  requestBoundary?: RequestBoundary;
  /**
   * v0.9.101 (G3): the host's single-use resume_refs. A dispatch_task naming one retries the stored contract of a task
   * that lacked file access, and its admission records that task as replaced. Absent, no ref is accepted.
   */
  taskResume?: TaskResumeAdmission;
  /**
   * v0.9.103 slice 2 (G2): the host's answer path for `reply_to_task`, bound to the coordinator these tools serve. The
   * host checks the exchange, its handle and its live attempt, and refuses with the reason, changing nothing.
   */
  replyToTask?: (handle: string, exchangeId: string, text: string) => { status: 'queued' | 'refused'; text: string };
}

/** The two calls that can be a coordinator's first action. A legacy dispatch alias is a dispatch. */
export type FirstActionTeamTool = 'dispatch_task' | 'close_assignment';

function firstActionTeamTool(name: string): FirstActionTeamTool | undefined {
  if (name === 'close_assignment') return 'close_assignment';
  return name === 'dispatch_task' || name === 'assign_task' || name === 'assign_task_async' ? 'dispatch_task' : undefined;
}

/** What a call from an attempt the host already ended is told. It ran nothing. */
export const ENDED_ATTEMPT_REFUSAL =
  'Error: UnodeAi already ended this attempt: its first-action deadline passed, or its process was stopped or '
  + 'replaced. The call was not run: nothing was dispatched and nothing was closed.';

/** v0.9.94: what a close is told when it offers review evidence and no admitted review is being closed. */
export const REVIEW_EVIDENCE_WITHOUT_REVIEW =
  'Error: review_evidence is accepted only when closing an admitted review task, and this assignment is not one. '
  + 'Nothing was closed; close it again without review_evidence.';

export interface TurnDelegationReceipt {
  turn: number;
  accepted: number;
  refused: number;
  pending: number;
  text: string;
}

/** Structured receipt for the existing `[BLOCKED: … returned nothing …]` terminal state. */
export interface DelegationEmptyOutcomeEvent {
  outcomeId: string;
  agentId: string;
  sessionId: string;
  /** Original host dispatch correlation; retained internally to bind later lifecycle evidence to this run. */
  correlationId: string;
  /** Re-enters contract admission, producing a new handle, attempt and grants on success. */
  retry: () => Promise<boolean>;
}

interface EmptyDelegationOutcomeRecipe {
  outcomeId: string;
  agentId: string;
  requestedRef: string;
  instruction: string;
  contract: EffectiveTaskContract;
  retry?: Promise<boolean>;
}

interface StoppedDelegationRecipe {
  agentId: string;
  requestedRef: string;
  instruction: string;
  contract: EffectiveTaskContract;
  reason: 'step-safety-limit' | 'anti-spin' | 'budget';
}

interface TeamToolOutcomeObservation {
  status: 'success' | 'refused' | 'failed';
  reason?: HostToolRefusalReason;
  /** This invocation's human note is model context; the structured outcome keeps its display text clean. */
  userNote?: string;
  cleanOutput?: string;
  /** Why the invocation failed, when the host knows more than a plain error. */
  failureKind?: CanonicalToolFailureKind;
  /** Set when the failing output carries text this host did not author (worker replies, subprocess). */
  contentSource?: 'host' | 'mixed-external';
}

export type EscalateResult = {
  switched: boolean;
  reason: 'switched' | 'no-fallback' | 'already-on-fallback' | 'unknown-agent';
  from?: string;
  to?: string;
};

export class TeamTools {
  private readonly pmTaskClosure?: PmTaskClosureOwner;
  private readonly pmClosureActions = new Map<string, Promise<PmTaskClosure | undefined>>();
  /** Per invocation: parallel delegations must never borrow one another's refusal state. */
  private readonly toolOutcomeObservation = new AsyncLocalStorage<TeamToolOutcomeObservation>();
  private timeoutMs: number;
  private verifyCommand: string;
  private runVerification?: TeamToolsOptions['runVerification'];
  /** Last framework-observed passing coordinator check. Evidence records remain immutable. */
  private lastPassingVerificationAt?: number;
  private cwd: string;
  private prepareCommand: PrepareDirectCommand;
  private commandPolicy?: CommandPolicy;
  private onCommandBlocked?: (reason: string) => void;
  private onConfigOutsideRoot?: (message: string, outsidePath: string, command: string) => void;
  private requestApproval?: CommandApprover;
  private onRoute?: (line: string) => void;
  private maxParallel: number;
  private claims?: TaskClaimRegistry;
  private taskInputResolver?: TaskInputResolver;
  private approveCoordinatorBriefEgress?: TeamToolsOptions['approveCoordinatorBriefEgress'];
  private escalate?: (agentId: string) => EscalateResult;
  private evidenceEnabled: boolean;
  private coordinatorId: string;
  private onDelegationDispatched?: TeamToolsOptions['onDelegationDispatched'];
  private waitForTaskAdmission: boolean;
  private admitCoordinatorAttempt?: TeamToolsOptions['admitCoordinatorAttempt'];
  private onDelegationRefused?: TeamToolsOptions['onDelegationRefused'];
  private onDelegationEvidence?: TeamToolsOptions['onDelegationEvidence'];
  private onDelegationDisposition?: TeamToolsOptions['onDelegationDisposition'];
  private bindBackgroundReply?: TeamToolsOptions['bindBackgroundReply'];
  private retireBackgroundReply?: TeamToolsOptions['retireBackgroundReply'];
  private onDelegationReworkReply?: TeamToolsOptions['onDelegationReworkReply'];
  private onReworkHeld?: TeamToolsOptions['onReworkHeld'];
  private onAssignmentCloseout?: TeamToolsOptions['onAssignmentCloseout'];
  private cancelDelegatedWorker?: TeamToolsOptions['cancelDelegatedWorker'];
  private stopTeammate?: TeamToolsOptions['stopTeammate'];
  private onDelegationCancelled?: TeamToolsOptions['onDelegationCancelled'];
  private onDelegationInterrupted?: TeamToolsOptions['onDelegationInterrupted'];
  private onAsyncResultReady?: TeamToolsOptions['onAsyncResultReady'];
  private readonly onDelegationNotStarted?: TeamToolsOptions['onDelegationNotStarted'];
  private onAsyncResultRetained?: TeamToolsOptions['onAsyncResultRetained'];
  private resultRevisionFor?: TeamToolsOptions['resultRevisionFor'];
  private resolveFindingRefs?: TeamToolsOptions['resolveFindingRefs'];
  private undecidedReviewFindings?: TeamToolsOptions['undecidedReviewFindings'];
  /** v0.9.106: a settled review's numbered findings, until its result is retained (then they travel with it). */
  private reviewReportsByHandle = new Map<string, ReviewReportCapture>();
  private onAsyncResultConsumed?: TeamToolsOptions['onAsyncResultConsumed'];
  private onAsyncResultDelivered?: TeamToolsOptions['onAsyncResultDelivered'];
  private claimAsyncResult?: TeamToolsOptions['claimAsyncResult'];
  private isAsyncWakeQueued?: TeamToolsOptions['isAsyncWakeQueued'];
  private prepareAsyncResultDelivery?: TeamToolsOptions['prepareAsyncResultDelivery'];
  private onResultReworkStarted?: TeamToolsOptions['onResultReworkStarted'];
  private isAsyncResultEligible?: TeamToolsOptions['isAsyncResultEligible'];
  private resultCloseoutBlockers?: TeamToolsOptions['resultCloseoutBlockers'];
  private inspectTaskStatusQuery?: TeamToolsOptions['inspectTaskStatus'];
  private inspectAssignedToolChecks?: TeamToolsOptions['inspectAssignedToolChecks'];
  private liveAttemptActivity?: TeamToolsOptions['liveAttemptActivity'];
  private onDelegationEmptyOutcome?: TeamToolsOptions['onDelegationEmptyOutcome'];
  private onTurnDelegationReceiptChanged?: TeamToolsOptions['onTurnDelegationReceiptChanged'];
  private turnOrigin?: TeamToolsOptions['turnOrigin'];
  /** Handle -> the coordinator turn its dispatch call ran in, for a receipt or refusal published later. Bounded. */
  private dispatchOrigins = new Map<string, DispatchTurnOrigin>();
  private firstAction?: TeamToolsOptions['firstAction'];
  private requestBoundary?: RequestBoundary;
  private readonly mcpCall = new AsyncLocalStorage<TeamMcpCallScope | undefined>();
  private enforcementHeld = false;
  private enforcementEpoch = 0;

  private mcpCallEnded(): boolean { return this.mcpCall.getStore()?.current() === false; }

  bindCoordinatorLaunch(bindings: Pick<TeamToolsOptions, 'firstAction' | 'runVerification' | 'commandPolicy'>): void {
    this.firstAction = bindings.firstAction;
    this.runVerification = bindings.runVerification;
    this.commandPolicy = bindings.commandPolicy;
  }

  holdForEnforcement(offendingHandle: string | undefined): void {
    this.enforcementHeld = true;
    this.enforcementEpoch++;
    this.finishCoordinatorAttempt('cancelled');
    this.delegationContentSources = [];
    this.pendingSteer = undefined;
    this.turnContentReceipts.clear();
    this.acceptedTurnDelivery = undefined;
    this.pendingTurnDelivery = undefined;
    if (offendingHandle) {
      const queued = this.queuedDispatches.get(offendingHandle);
      if (queued && !this.activeDispatches.has(offendingHandle)) this.interruptQueuedDispatch(offendingHandle, queued);
    }
    const stops = [...this.activeDispatches].flatMap(([handle, dispatch]) =>
      handle === offendingHandle || !dispatch.admittedOrQueued() ? [dispatch.interrupt()] : []);
    for (const stop of stops) stop?.();
    for (const result of this.readyAsync.values()) result.wakeQueued = false;
  }

  resumeAfterEnforcement(): void {
    if (!this.enforcementHeld) return;
    this.enforcementHeld = false;
    for (const queued of this.queuedDispatches.values()) queued.advance?.();
  }
  private readonly taskResume?: TaskResumeAdmission;
  private readonly replyToTask?: TeamToolsOptions['replyToTask'];
  /** Opaque receipt id -> original host-owned dispatch recipe. Never serialized into a model response. */
  private emptyDelegationOutcomes = new Map<string, EmptyDelegationOutcomeRecipe>();
  /** v0.9.90: each settled dispatch's typed outcome, read once by the empty-reply ladder. */
  private readonly dispatchResponseOutcomes = new Map<string, TurnResponseOutcome>();
  /** A safety-stopped result may be resumed only on its original worker conversation. */
  private stoppedDelegations = new Map<string, StoppedDelegationRecipe>();
  private continuingStoppedDelegations = new Set<string>();
  /** Only user-turn sources that cannot be re-derived by the delegate. Replaced at every coordinator turn. */
  private delegationContentSources: DelegationContentSource[] = [];
  /** In-flight async delegations (Option B): handle -> { ref, promise }. Drained by await_tasks. */
  private pending = new Map<string, PendingAsyncTask>();
  /** v0.9.99: dispatches queued behind overlapping work, and those cancelled before they started, by handle. */
  private queuedDispatches = new Map<string, QueuedDispatch>();
  /** v0.9.103: each attempt's required-output places and what they held at dispatch, by attempt id. */
  private readonly outputMarks = new Map<string, RequiredOutputMarks[]>();
  private readonly statOutputPlace: StatPlace;
  /** Entries atomically claimed by await_tasks. They cannot be auto-woken or double-delivered. */
  private awaiting = new Map<string, PendingAsyncTask>();
  /** Settled pending results, kept until the host successfully starts an auto-wake turn or await_tasks owns them. */
  private readyAsync = new Map<string, AsyncDelegationResult & { task: PendingAsyncTask; wakeQueued?: boolean }>();
  /** v0.9.91: each delegation's typed settlement by handle, until the invocation or wake that delivers it takes it. */
  private readonly delegationFacts = new Map<string, ToolResultFact>();
  /** Host-owned live overlay. A pending promise is storage, never a liveness inference. */
  private liveDispatchStateByHandle = new Map<string, LiveDispatchState>();
  private asyncWakeFlushQueued = false;
  /** Rework results share their original handle with the normal async-result delivery path. */
  private reworkResultHandles = new Set<string>();
  /** Every teammate wait currently owned by this coordinator, including blocking assign_task retries. */
  private activeDispatches = new Map<string, ActiveDispatch>();
  /** A needs-rework disposition sends a real worker turn, independent of the settled original dispatch. */
  private activeReworks = new Map<string, ActiveRework>();
  /** The attempt of a dispatched task, for the evidence of a rework turn that comes after the dispatch ended. */
  private attemptByHandle = new Map<string, TaskAttemptCard>();
  /** Rework requests sent per handle since the user last wrote to this coordinator. */
  private reworkRequestsSinceUser = new Map<string, number>();
  /** Rework requests recorded but not sent because the automatic cap was reached (handle → worker, reason, revision). */
  private reworkHeldAtCap = new Map<string, { holdId: number; agentId: string; reason: string; revision?: number }>();
  private nextReworkHoldId = 1;
  /** Listens for the user's next message only while a rework count exists, so no listener outlives it. */
  private offUserMessage?: () => void;
  /** Framework verdict of every delegation that has settled since the coordinator last read this.
   *  The coordinator's turn loop uses it to tell "the worker changed code and nobody verified it"
   *  (nudge) apart from "the worker did read-only research and the framework already called it
   *  verified" (nothing left to do — let the coordinator answer). */
  private settledOutcomes: DelegationOutcome[] = [];
  /** Current coordinator-session period. Entries are explicit framework observations, never prose inference. */
  private settledDelegations = new Map<string, SettledDelegation>();
  /** The typed retry link of each host retry and when each task was handed over: what makes an attempt history. */
  private readonly retryLinks = new Map<string, RetryLink>();
  private readonly dispatchedAtByHandle = new Map<string, string>();
  /** Cancellation receipts are deliberately outside settled results and coordinator dispositions. */
  private cancelledDelegations = new Map<string, DelegationCancellationEvent>();
  /** Every real task.assign receipt, retained so `superseded` cannot invent a replacement. */
  private dispatchReceipts = new Map<string, { agentId: string; requestedAgent: string }>();
  /** First terminal coordinator decision wins, including before a durable callback can be queried again. */
  private terminalDispositionByHandle = new Map<string, TerminalTaskDisposition>();
  /** Prevents an interrupted async promise from becoming a ready result and waking the coordinator. */
  private interruptedHandles = new Set<string>();
  /** Dispatch attempts include a claim/capability refusal; dispatched counts only messages actually sent. */
  private dispatchAttempts = 0;
  /** Turn receipts survive long enough for a busy worker's late admission to correct a published footer. */
  private turnDelegationReceipts = new Map<number, { accepted: number; refused: number; pending: number; published: boolean }>();
  private turnSequence = 0;
  private dispatchTurnByHandle = new Map<string, number>();
  /** v0.9.99: dispatched tasks a later dispatch is compared with, by handle. */
  private similarTaskCandidates = new Map<string, SimilarTaskCandidate>();
  /** The coordinator's own conclusion for this assignment, once it states one. */
  private assignmentCloseout?: AssignmentCloseoutEvent;
  /** `dispatchAttempts` when the current assignment began: the session's count stays whole for its metrics. */
  private dispatchAttemptsBeforeAssignment = 0;
  /** Results settled in an assignment the coordinator closed. They owe the next assignment no decision. */
  private closedAssignmentHandles = new Set<string>();
  /** The results the recorded close covers: settled, with no work running under them, when it was recorded. */
  private resultsCoveredByClose = new Set<string>();
  private offNextAssignment?: () => void;
  private refusedDispatches: RefusedDispatch[] = [];
  /** Blocking waits that released their coordinator before the teammate settled. This is consumed by
   *  the coordinator backend so SessionManager cannot publish that turn as `task.complete`. */
  private timedOutBlockingDispatches = 0;
  /** Role-spread bookkeeping: how many of THIS coordinator's tasks each teammate is running right now
   *  (so a role ref skips a teammate we've already loaded up), and a monotonic "last assigned" stamp
   *  per teammate (so sequential role delegations round-robin instead of always hitting the first). */
  private busyCount = new Map<string, number>();
  private lastAssigned = new Map<string, number>();
  private dispatchSeq = 0;
  private contractClaimByHandle = new Map<string, string>();
  /** A coordinator-only/fallback attempt authorises self-do tools for this turn; it is not a broad bypass. */
  private coordinatorTaskAttempt?: TaskAttemptCard;
  /** Current-turn host-issued document receipts. They are cleared before the next user/delegated turn. */
  private turnContentReceipts = new Map<string, TurnContentReceipt>();
  /** An accepted terminal delivery remains immutable for the turn, even after its one publication is consumed. */
  private acceptedTurnDelivery?: PublishedTurnDelivery;
  /** The assistant payload waiting for its backend to emit it. */
  private pendingTurnDelivery?: PublishedTurnDelivery;
  /** v0.9.103: true while a message of the person was written into the running turn and not read yet. */
  private pendingSteer?: () => boolean;

  constructor(
    private selfId: string,
    private view: TeamView,
    private bus: MessageBus,
    opts: TeamToolsOptions = {}
  ) {
    this.pmTaskClosure = opts.pmTaskClosure;
    this.timeoutMs = opts.timeoutMs ?? 300_000;
    this.verifyCommand = opts.verifyCommand ?? '';
    this.runVerification = opts.runVerification;
    // Product hosts always supply a workspace root. Standalone hosts may omit it only for
    // workspace-independent tools; run_checks refuses below instead of inheriting process.cwd().
    this.cwd = opts.cwd?.trim() ?? '';
    this.prepareCommand = opts.prepareCommand ?? createDirectCommandPreparer({
      // The workspace the checks run in may not supply the interpreter that runs them.
      shell: () => resolveDeclaredDirectShell({ resolveExecutable: (program) => resolveHostExecutable(program, { workspaceRoots: this.cwd ? [this.cwd] : [] }) }),
    });
    this.commandPolicy = opts.commandPolicy;
    this.onCommandBlocked = opts.onCommandBlocked;
    this.onConfigOutsideRoot = opts.onConfigOutsideRoot;
    this.requestApproval = opts.requestApproval;
    this.onRoute = opts.onRoute;
    this.maxParallel = Math.max(1, opts.maxParallelDelegations ?? 5);
    this.claims = opts.claims;
    this.taskInputResolver = opts.taskInputResolver;
    this.approveCoordinatorBriefEgress = opts.approveCoordinatorBriefEgress;
    this.escalate = opts.escalate;
    this.evidenceEnabled = opts.evidenceEnabled ?? false;
    this.coordinatorId = opts.coordinatorId ?? selfId;
    this.onDelegationDispatched = opts.onDelegationDispatched;
    this.waitForTaskAdmission = opts.waitForTaskAdmission ?? false;
    this.admitCoordinatorAttempt = opts.admitCoordinatorAttempt;
    this.onDelegationRefused = opts.onDelegationRefused;
    this.onDelegationEvidence = opts.onDelegationEvidence;
    this.onDelegationDisposition = opts.onDelegationDisposition;
    this.bindBackgroundReply = opts.bindBackgroundReply;
    this.retireBackgroundReply = opts.retireBackgroundReply;
    this.onDelegationReworkReply = opts.onDelegationReworkReply;
    this.onReworkHeld = opts.onReworkHeld;
    this.onAssignmentCloseout = opts.onAssignmentCloseout;
    this.cancelDelegatedWorker = opts.cancelDelegatedWorker;
    this.stopTeammate = opts.stopTeammate;
    this.onDelegationCancelled = opts.onDelegationCancelled;
    this.onDelegationInterrupted = opts.onDelegationInterrupted;
    this.onAsyncResultReady = opts.onAsyncResultReady;
    this.onDelegationNotStarted = opts.onDelegationNotStarted;
    this.onAsyncResultRetained = opts.onAsyncResultRetained;
    this.resultRevisionFor = opts.resultRevisionFor;
    this.resolveFindingRefs = opts.resolveFindingRefs;
    this.undecidedReviewFindings = opts.undecidedReviewFindings;
    this.onAsyncResultConsumed = opts.onAsyncResultConsumed;
    this.onAsyncResultDelivered = opts.onAsyncResultDelivered;
    this.claimAsyncResult = opts.claimAsyncResult;
    this.isAsyncWakeQueued = opts.isAsyncWakeQueued;
    this.prepareAsyncResultDelivery = opts.prepareAsyncResultDelivery;
    this.onResultReworkStarted = opts.onResultReworkStarted;
    this.isAsyncResultEligible = opts.isAsyncResultEligible;
    this.resultCloseoutBlockers = opts.resultCloseoutBlockers;
    this.inspectTaskStatusQuery = opts.inspectTaskStatus;
    this.inspectAssignedToolChecks = opts.inspectAssignedToolChecks;
    this.liveAttemptActivity = opts.liveAttemptActivity;
    this.statOutputPlace = opts.statOutputPlace ?? statPlace;
    this.onDelegationEmptyOutcome = opts.onDelegationEmptyOutcome;
    this.onTurnDelegationReceiptChanged = opts.onTurnDelegationReceiptChanged;
    this.turnOrigin = opts.turnOrigin;
    this.firstAction = opts.firstAction;
    this.requestBoundary = opts.requestBoundary;
    this.taskResume = opts.taskResume;
    this.replyToTask = opts.replyToTask;
    // A restarted host cannot revive an old worker promise. It can, however, restore the result the
    // worker had already delivered and which the coordinator had not yet collected. Do not auto-wake
    // here: the restored conversation already tells the coordinator to call collect_ready_tasks, and a new
    // backend is not necessarily idle when this constructor runs.
    for (const result of opts.recoveredAsyncResults ?? []) {
      if (!result.handle || !result.ref || typeof result.text !== 'string' || this.pending.has(result.handle)) {
        continue;
      }
      const task: PendingAsyncTask = { ref: result.ref, promise: Promise.resolve(result.text) };
      this.pending.set(result.handle, task);
      this.readyAsync.set(result.handle, { ...result, task });
      if (result.outcome) this.noteDelegationFact(result.handle, result.outcome);
      this.liveDispatchStateByHandle.set(result.handle, { agentId: result.ref, resultState: 'ready' });
    }
  }

  has(name: string): boolean {
    return TEAM_TOOL_NAMES.has(name);
  }

  /**
   * v0.9.94: replace the request limit boundary. An in-process backend passes the one that also ends with its
   * turn, so a held dispatch never keeps a stopped turn waiting.
   */
  setRequestBoundary(boundary: RequestBoundary | undefined): void {
    this.requestBoundary = boundary;
  }

  /**
   * Start a fresh coordinator turn. This deliberately changes no prompt or nudge text; it only retires
   * receipt ids and terminal state so no publication can reach across turns.
   */
  beginTurnContentReceipts(): void {
    this.turnSequence++;
    this.turnDelegationReceipts.set(this.turnSequence, { accepted: 0, refused: 0, pending: 0, published: false });
    for (const turn of this.turnDelegationReceipts.keys()) {
      if (turn < this.turnSequence - 20) this.turnDelegationReceipts.delete(turn);
    }
    this.turnContentReceipts.clear();
    this.acceptedTurnDelivery = undefined;
    this.pendingTurnDelivery = undefined;
  }

  /** Host-authored truth receipt for every coordinator turn; never inferred from assistant prose. */
  turnDelegationReceipt(): TurnDelegationReceipt {
    const state = this.delegationReceiptFor(this.turnSequence);
    state.published = true;
    return this.formatTurnDelegationReceipt(this.turnSequence, state);
  }

  private noteDispatchAttempt(): void {
    this.dispatchAttempts++;
  }

  /**
   * v0.9.99: one informational line when the task just admitted looks like one the same teammate already has:
   * a live task, or one settled in this or the previous two coordinator turns. Its original instruction and its
   * latest rework reason are both compared. It runs at insertion, after the executor is resolved, with no await
   * before the insertion, so two dispatches cannot both miss each other. It never refuses or cancels anything.
   * The window is this coordinator's turns, not one run: a person's follow-up request, which opens a new run, is a
   * common way the same work gets dispatched again, so a task from the previous run stays comparable within it.
   */
  private similarTaskNotice(handle: string, executorId: string, instruction: string, fields: SimilarTaskFields): string {
    const next: SimilarTaskSubject = { executorId, instruction, ...fields };
    for (const [existing, candidate] of [...this.similarTaskCandidates].reverse()) {
      if (existing === handle || !this.similarTaskEligible(existing, candidate)) continue;
      const versions = candidate.latest ? [candidate.latest, candidate.original] : [candidate.original];
      const branch = versions
        .map((version) => similarTaskMatch(next, { executorId: candidate.agentId, instruction: version, ...candidate.fields }))
        .find((match) => match !== undefined);
      if (!branch) continue;
      // Handles and the branch only: the instructions stay out of the log.
      this.onRoute?.(`Similar-task notice: ${handle} resembles ${existing} (${branch})`);
      const state = this.activeDispatches.has(existing) || this.activeReworks.has(existing) ? 'running' : 'returned';
      return `\n\nSimilar task ${existing} to ${candidate.agentId} is ${state}. This new task ${handle} was dispatched. `
        + `If it repeats ${existing}, use cancel_task with handle ${handle}.`;
    }
    return '';
  }

  /** Live, or settled in this or the previous two coordinator turns. A cancelled or interrupted task is neither. */
  private similarTaskEligible(handle: string, candidate: SimilarTaskCandidate): boolean {
    if (this.cancelledDelegations.has(handle) || this.interruptedHandles.has(handle)) {
      this.similarTaskCandidates.delete(handle);
      return false;
    }
    if (this.activeDispatches.has(handle) || this.activeReworks.has(handle) || this.pending.has(handle)) return true;
    if (candidate.lastTurn >= this.turnSequence - 2) return true;
    this.similarTaskCandidates.delete(handle);
    return false;
  }

  private rememberSimilarTaskCandidate(handle: string, agentId: string, original: string, fields: SimilarTaskFields, latest?: string): void {
    this.similarTaskCandidates.set(handle, { agentId, fields, original, ...(latest ? { latest } : {}), lastTurn: this.turnSequence });
  }

  private touchSimilarTaskCandidate(handle: string): void {
    const candidate = this.similarTaskCandidates.get(handle);
    if (candidate) candidate.lastTurn = this.turnSequence;
  }

  private noteAcceptedDispatch(turn: number): void {
    const state = this.delegationReceiptFor(turn);
    state.pending = Math.max(0, state.pending - 1);
    state.accepted++;
    this.publishUpdatedDelegationReceipt(turn, state);
  }

  private notePendingDispatch(turn: number): void {
    this.delegationReceiptFor(turn).pending++;
  }

  /**
   * v0.9.103 (G4): a dispatch that ended before its teammate took it up (cancelled, its worker lost, or settled without
   * admission) is no longer pending in its turn's receipt. It was neither accepted nor refused, so neither count moves.
   */
  private noteWithdrawnDispatch(turn: number): void {
    const state = this.delegationReceiptFor(turn);
    state.pending = Math.max(0, state.pending - 1);
    this.publishUpdatedDelegationReceipt(turn, state);
  }

  private noteRefusedDispatch(turn: number): void {
    const state = this.delegationReceiptFor(turn);
    state.pending = Math.max(0, state.pending - 1);
    state.refused++;
    this.publishUpdatedDelegationReceipt(turn, state);
  }

  private delegationReceiptFor(turn: number): { accepted: number; refused: number; pending: number; published: boolean } {
    let state = this.turnDelegationReceipts.get(turn);
    if (!state) {
      state = { accepted: 0, refused: 0, pending: 0, published: false };
      this.turnDelegationReceipts.set(turn, state);
    }
    return state;
  }

  private formatTurnDelegationReceipt(
    turn: number,
    state: { accepted: number; refused: number; pending: number },
  ): TurnDelegationReceipt {
    return {
      turn,
      accepted: state.accepted,
      refused: state.refused,
      pending: state.pending,
      text: `Delegations this turn: ${state.accepted} accepted · ${state.refused} refused`
        + `${state.pending > 0 ? ` · ${state.pending} pending` : ''}.`,
    };
  }

  private publishUpdatedDelegationReceipt(
    turn: number,
    state: { accepted: number; refused: number; pending: number; published: boolean },
  ): void {
    if (state.published) this.onTurnDelegationReceiptChanged?.(this.formatTurnDelegationReceipt(turn, state));
  }

  /**
   * Register one exact text source that a host tool returned this turn. The opaque id is the only thing a
   * model can name later; source bytes remain in this in-memory host record.
   */
  registerTurnContentReceipt(
    content: string,
    delivery: TurnContentReceiptDelivery = 'delivered',
  ): TurnContentReceipt | undefined {
    if (!content) return undefined;
    const receipt: TurnContentReceipt = {
      id: `receipt-${uuidv4()}`,
      content,
      delivered: delivery !== 'pending-observation',
      ...(delivery === 'end-check' ? { endCheck: randomBytes(6).toString('hex') } : {}),
    };
    this.turnContentReceipts.set(receipt.id, receipt);
    return receipt;
  }

  /** Claude: the host observed this receipt's exact result reach the model. Unknown ids change nothing. */
  markTurnContentReceiptDelivered(receiptId: string): boolean {
    const receipt = this.turnContentReceipts.get(receiptId);
    if (!receipt) return false;
    receipt.delivered = true;
    return true;
  }

  discardPendingTurnContentReceipt(receiptId: string): void {
    if (this.turnContentReceipts.get(receiptId)?.delivered === false) this.turnContentReceipts.delete(receiptId);
  }

  /** Read exactly once after a successful terminal call; this text becomes the real assistant reply. */
  takePublishedTurnDelivery(): PublishedTurnDelivery | undefined {
    const delivery = this.pendingTurnDelivery;
    this.pendingTurnDelivery = undefined;
    return delivery;
  }

  /** Lets a streaming backend defer raw terminal prose until its host-published receipt takes its place. */
  hasPendingTurnDelivery(): boolean {
    return this.pendingTurnDelivery !== undefined;
  }

  /**
   * v0.9.103: this turn accepted its terminal delivery. Unlike the pending slot, which its one consumption empties,
   * this stays true until the next turn begins, so a message sent after the acceptance never reaches the turn.
   */
  hasAcceptedTurnDelivery(): boolean {
    return this.acceptedTurnDelivery !== undefined;
  }

  /**
   * v0.9.103: the backend that runs this coordinator says whether a message of the person was written into the
   * running turn and not read yet. While it says so, no terminal delivery is accepted.
   */
  setPendingSteerPredicate(predicate: (() => boolean) | undefined): void {
    this.pendingSteer = predicate;
  }

  /** An old MCP client called a name that a current PM never sees. Keep its conversion auditable. */
  noteCompatibilityAlias(from: string, to: string): void {
    this.onRoute?.(`Compatibility: translated legacy ${from} to ${to}; the current PM tool manifest exposes no blocking wait.`);
  }

  /**
   * Framework verdicts for the delegations that settled since the last call; reading clears them.
   *
   * The coordinator's turn loop uses this to decide whether a delegation left anything to verify. A
   * read-only research/review task comes back 'tool-activity-recorded' (see classifyDelegationEvidence):
   * framework activity is visible, but delivery quality is deliberately not inferred. A write that nobody
   * checked comes back 'replied-not-verified'. An empty/failed task comes back 'no-evidence' and a
   * dispatch that exceeded its wait window comes back 'timed-out' — both still need attention, but the
   * latter must not be mistaken for a worker that simply made no attempt.
   */
  takeSettledOutcomes(): DelegationOutcome[] {
    const outcomes = this.settledOutcomes;
    this.settledOutcomes = [];
    return outcomes;
  }

  /** Number of blocking delegations that timed out since the coordinator last inspected them. */
  takeTimedOutBlockingDispatches(): number {
    const timedOut = this.timedOutBlockingDispatches;
    this.timedOutBlockingDispatches = 0;
    return timedOut;
  }

  /** True when this coordinator has at least one teammate to delegate to. Used to gate the PM's own
   *  write/command tools: with teammates it must delegate; with none, its file tools are a real fallback. */
  hasTeammates(): boolean {
    return this.view.list().some((a) => a.id !== this.selfId);
  }

  /**
   * Set the current coordinator turn's source receipts. Standing workspace knowledge is deliberately
   * absent: every agent independently receives conventions, rules, docs index, memory, and skills from
   * the normal turn-context builder. Keeping this at the turn boundary prevents an old user attachment
   * from leaking into a later, unrelated delegation.
   */
  setDelegationContentSources(sources: readonly DelegationContentSource[] | undefined): void {
    // A new coordinator turn ends any unconsumed self-execution attempt from the prior turn.
    this.finishCoordinatorAttempt('settled');
    this.delegationContentSources = (sources ?? []).flatMap((source) => {
      if (!source || !/^content-[1-9]\d*$/.test(source.assetId)) { return []; }
      if (source.kind !== 'user-request' && source.kind !== 'context-mention' && source.kind !== 'user-attachment') { return []; }
      if (source.mediaKind !== 'text' && source.mediaKind !== 'pdf' && source.mediaKind !== 'image' && source.mediaKind !== 'binary') { return []; }
      const wordReviewViews = source.kind === 'user-attachment' && source.mediaKind === 'binary'
        ? parseWordReviewViews(source.wordReviewViews) : undefined;
      return [{
        assetId: source.assetId,
        kind: source.kind,
        label: String(source.label ?? '').slice(0, 240),
        location: String(source.location ?? '').slice(0, 800),
        ...(Number.isSafeInteger(source.textBytes) && source.textBytes! >= 0 ? { textBytes: source.textBytes } : {}),
        ...(Number.isSafeInteger(source.bytes) && source.bytes! >= 0 ? { bytes: source.bytes } : {}),
        mediaKind: source.mediaKind,
        ...(wordReviewViews?.length ? { wordReviewViews } : {}),
      }];
    });
  }

  currentCoordinatorTaskAttempt(): TaskAttemptCard | undefined {
    return this.coordinatorTaskAttempt;
  }

  /** A self-do tool is allowed only after a contract selected the coordinator and only for declared effects. */
  canCoordinatorExecute(toolName: string): boolean {
    const card = this.coordinatorTaskAttempt;
    if (!card || !this.taskInputResolver?.isAttemptLive(card.attemptId, this.selfId)) return false;
    // v0.9.108: export_pdf starts a native application (shell) and saves a file (write); the contract must declare both.
    if (toolName === 'export_pdf' || toolName === 'convert_pdf_to_docx') return ['shell', 'write'].every(required => card.contract.requiredCapabilities.capabilities.includes(required as 'shell' | 'write'));
    const required = toolName === 'run_command' || toolName === 'check_command' || toolName === 'kill_command' || toolName === 'render_office' || toolName === 'view_pdf_pages' || toolName === 'recalculate_workbook'
      ? 'shell'
      : 'write';
    return card.contract.requiredCapabilities.capabilities.includes(required);
  }

  finishCoordinatorAttempt(state: 'cancelled' | 'settled' = 'settled'): void {
    const card = this.coordinatorTaskAttempt;
    if (!card) return;
    this.taskInputResolver?.endAttempt(card.attemptId, state);
    this.claims?.release(card.contractId);
    this.coordinatorTaskAttempt = undefined;
  }

  specs(): ToolSpec[] {
    const scopeGuidance = taskScopeGuidance(this.delegatableRoster());
    const specs = [
      spec('list_agents', 'List your teammates (id, role, and connection capability facts) so you can decide who to delegate to.', {}, []),
      spec(
        'dispatch_task',
        'Submit a versioned task contract. The host validates inputs, capabilities, scope, claims and verification sensors before selecting an executor. It dispatches asynchronously, authorises coordinator fallback only when the declared strategy permits it, or returns the distinct no-executor task state. To replace interrupted work atomically, provide replaces_handle and replacement_reason; admission then records the new durable handle and supersedes the old one in the same host step. To retry a task UnodeAi gave you a resume_ref for, provide resume_ref and no contract: the host reuses the contract of that task, and admission records the old task as replaced. Keep the contract small: version, objective, effects, inputs and required_capabilities are all it needs, and read_files and inputs are normally empty. Do not read the code to fill a field; the worker reads what it needs. A file the user attached or named goes in inputs for the worker to read; you need not read it first. A path you only mention in the objective grants nothing. ' + scopeGuidance,
        {
          agent: { type: 'string', description: 'Exact teammate id, display name, or role. Exact ids are never silently substituted; roles rotate only among candidates that pass every hard filter.' },
          instruction: { type: 'string', description: 'State the concrete action for the worker. Put any orientation the coordinator already established in contract.coordinator_brief. It cannot create capabilities, grants, scope, or dependencies; the structured contract is authoritative.' },
          contract: taskContractParameter(scopeGuidance),
          replaces_handle: { type: 'string', description: 'Optional durable interrupted handle this new task replaces. The host refuses active, settled, cancelled, foreign, or unknown handles.' },
          replacement_reason: { type: 'string', description: 'Required with replaces_handle: the concrete reason the interrupted work is being superseded.' },
          resume_ref: { type: 'string', description: 'Only a resume_ref UnodeAi gave you, exactly as given. With it, omit contract: the retry keeps the contract of the original task. Without it, contract is required.' },
        },
        ['agent', 'instruction']
      ),
      spec(
        'continue_task',
        'Continue a task that UnodeAi reported as stopped by a safety or budget boundary. This resumes the same worker conversation with its prior context and a fresh allowance, while issuing a new attempt-bound authority grant. Do not reject, blame, or dispatch the task from scratch. Optionally narrow the remaining work.',
        {
          handle: { type: 'string', description: 'The stopped delegation handle returned by the host.' },
          focus: { type: 'string', description: 'Optional concrete narrowing for the remaining work. It cannot broaden the original contract, capabilities, inputs, or write scope.' },
        },
        ['handle'],
      ),
      spec(
        'reply_to_task',
        'Answer a teammate\'s question or blocker about its running task. Give the task\'s handle and the exchange_id that '
        + 'your wake shows under the question; both are required. The answer goes into that same task: into the teammate\'s '
        + 'running turn if it can still read it, otherwise it continues the task with the answer. Refused for an unknown, '
        + 'closed or already answered exchange, and for a task that already ended (changing finished work is a rework). '
        + 'Your ordinary reply goes to the person, not to the teammate.',
        {
          handle: { type: 'string', description: 'The task\'s handle, as the wake names it.' },
          exchange_id: { type: 'string', description: 'The exchange_id of the question, as the wake names it.' },
          text: { type: 'string', description: 'Your answer.' },
        },
        ['handle', 'exchange_id', 'text'],
      ),
      spec(
        'collect_ready_tasks',
        'Inspect delegated results that are already settled; this never waits or polls. Omit handles to collect every ready result. Pending handles are reported as pending so you can end the turn and let the host wake you when work settles.',
        {
          handles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional dispatch_task handles. Omit to inspect every task that is ready or still pending.',
          },
        },
        []
      ),
      spec(
        'inspect_task_status',
        this.isCoordinator()
          ? 'Inspect durable history merged with host-owned live worker, wait, result, read-receipt and tool-check state for your own delegation handles, including reasons tasks could not start.'
          : 'Read recorded tool-check timings for tasks assigned to you.',
        {
          handles: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional delegation handles, returned in this order. Foreign handles are indistinguishable from unknown handles.',
          },
        },
        []
      ),
      spec(
        'read_saved_batches',
        'Read the saved batches of one of your own delegated tasks that was dispatched for delivery in batches: the '
        + 'latest saved revision of each section, under the host\'s final check. This is partial work, not the task '
        + 'result, and the final check confirms the section set, not the content. A stopped task\'s batches are a draft '
        + 'only the person can recover and are not returned. Set as_task_input to publish the selection as an immutable '
        + 'artifact you may declare in a later contract; it keeps every input provenance of the task and stays marked '
        + 'incomplete when the final check is. One read returns about 60,000 characters of text; a section longer than '
        + 'that is shown in part, and the result names the exact read_saved_batches call (sections, revision and offset) '
        + 'that returns the rest, so call it again with those to read on. Sections that did not fit are named the same way.',
        {
          handle: { type: 'string', description: 'The dispatch_task handle.' },
          sections: { type: 'array', items: { type: 'string' }, description: 'Optional expected section keys to read; omit for every saved section.' },
          offset: { type: 'integer', description: 'Optional: the character within the first section read to start at, as the continuation of an earlier read names it.' },
          revision: { type: 'integer', description: 'Optional: the section revision that offset came from, as the continuation names it. If the section was saved again since, the read says so.' },
          as_task_input: { type: 'boolean', description: 'true: publish the whole selection as an artifact for a later contract instead of returning the text.' },
        },
        ['handle'],
      ),
      spec(
        'close_assignment',
        'State your conclusion for the work you were given, and end it. Use this when the work is done AND when '
        + 'it cannot be finished: "partial" and "blocked" are real, reportable outcomes, not failures to hide. '
        + 'Never leave an assignment without one — an assignment with no conclusion reads to the user as a '
        + 'coordinator that stopped thinking, and UnodeAi will state the mechanical facts on your behalf.',
        {
          outcome: {
            type: 'string',
            enum: ['complete', 'partial', 'blocked'],
            description: 'complete: everything asked for was delivered. partial: some of it was, some was not. blocked: it cannot proceed as specified.',
          },
          summary: { type: 'string', description: 'What was actually delivered, in your own words. Required.' },
          incomplete: {
            type: 'array',
            description: 'Required for partial and blocked: one entry per thing not delivered, each with a concrete reason.',
            items: {
              type: 'object',
              properties: {
                item: { type: 'string', description: 'The thing that was asked for and not delivered.' },
                reason: { type: 'string', description: 'Why it could not be delivered. "Not done" is not a reason.' },
              },
              required: ['item', 'reason'],
            },
          },
          // v0.9.94: offered only while this coordinator executes a contract of its own that the host admitted as a
          // review. Every other close keeps the schema it had.
          ...(this.coordinatorReviewAttempt() ? { review_evidence: reviewEvidenceParameter() } : {}),
        },
        ['outcome', 'summary']
      ),
      spec(
        'publish_content_receipt',
        'Publish one content receipt the host returned in this coordinator turn. Name its opaque receipt id, never a path and never copy its content. shown publishes the full receipt; partial publishes a host-sliced Unicode-code-point prefix; not-delivered publishes its reason and no receipt content. The accepted terminal state is emitted as the real assistant reply, not as this tool card.',
        {
          receipt_id: { type: 'string', description: 'Opaque host-issued content receipt id from this turn.' },
          state: { type: 'string', enum: ['shown', 'partial', 'not-delivered'], description: 'shown: publish the complete receipt. partial: publish a host-sliced prefix. not-delivered: publish the stated reason with no receipt content.' },
          framing: { type: 'string', description: 'Optional text the host places before shown or partial receipt content. Do not repeat the receipt here.' },
          visible_characters: { type: 'integer', description: 'Required only for partial: a safe integer Unicode-code-point prefix length from 1 through one less than the receipt length. Fractions are refused, never rounded.' },
          reason: { type: 'string', description: 'Required only for not-delivered: the concrete reason no receipt content was published.' },
          end_check: { type: 'string', description: 'Required only when the read result ended with a check code: that code, exactly.' },
        },
        ['receipt_id', 'state']
      ),
      spec(
        'record_task_disposition',
        'Record the coordinator decision you actually made about one settled delegated result, or mark interrupted work superseded/abandoned. This does not judge the reply. Use the vocabulary precisely: needs-rework sends the concrete reason back to the delegate; needs-human escalates outside the agent loop; deferred, superseded, abandoned, and accepted-with-caveat require their reason. Prefer dispatch_task with replaces_handle for an atomic replacement. This records coordinator acceptance only, never enterprise/customer acceptance.',
        {
          handle: { type: 'string', description: 'The settled or interrupted durable delegation handle.' },
          disposition: { type: 'string', enum: [...COORDINATOR_DISPOSITIONS], description: 'Your explicit coordinator decision; it is never inferred from the delegate reply.' },
          reason: { type: 'string', description: 'Required for rejected, needs-rework, needs-human, deferred, superseded, abandoned, and accepted-with-caveat. State the actionable reason; rework reasons are forwarded to the delegate.' },
          replacement_handle: { type: 'string', description: 'Required only for superseded. First dispatch the replacement as a new task, then provide its real host handle here. This prevents a prose-only claim that work was re-dispatched.' },
          findings: {
            type: 'array',
            description: `Optional, at most ${MAX_FINDING_DISPOSITIONS}: your decision on findings a review of this request reported, each named as UnodeAi numbered it in that review's result ("<reviewHandle>#F<n>"). Findings you do not name keep their state, but a review is accepted only once each of its findings has a decision: name the undecided ones when you accept it. fix-requested is valid only with needs-rework on the task that will fix it; fixing-myself only on the review's own handle, for a reviewed workspace file you will edit yourself. not-adopted, deferred, disputed and needs-user need a reason.`,
            items: {
              type: 'object',
              properties: {
                finding: { type: 'string', description: 'The finding as "<reviewHandle>#F<n>", for example "task-3#F2".' },
                action: { type: 'string', enum: [...FINDING_ACTIONS], description: 'Your decision on that finding.' },
                reason: { type: 'string', description: `At most ${FINDING_REASON_MAX_CHARACTERS} characters; required for not-adopted, deferred, disputed and needs-user.` },
              },
              required: ['finding', 'action'],
            },
          },
        },
        ['handle', 'disposition']
      ),
      spec(
        'delegation_metrics',
        'Show current coordinator-session delegation counters: both framework calibration directions, dispatch attempts versus sent work, and coordinator closeout states. These are framework observations and coordinator decisions, not enterprise/customer acceptance.',
        {},
        []
      ),
      spec(
        'cancel_task',
        'STOP a teammate. Pass a handle to stop one assignment, agent to stop one teammate whatever it is '
        + 'doing, or all=true to stop every teammate. This ENDS their turn — it is not a request. broadcast '
        + 'and send_message only deliver a message and a running teammate finishes regardless, so use this '
        + 'when the user asks you to stop, never a broadcast.',
        {
          handle: { type: 'string', description: 'A delegation handle to stop. Only that assignment is stopped; a later turn of the same teammate is not. Use agent to stop the teammate itself. The handle of a task waiting for access abandons that task.' },
          agent: { type: 'string', description: 'A teammate id or name to stop, whatever started its turn.' },
          all: { type: 'boolean', description: 'Stop every teammate and cancel every assignment you have out.' },
          reason: { type: 'string', description: 'Why the work is being stopped. Recorded on the cancellation.' },
        },
        []
      ),
      spec(
        'broadcast',
        'Send an informational message to every teammate (fire-and-forget, no reply awaited).',
        { message: { type: 'string', description: 'The announcement to broadcast.' } },
        ['message']
      ),
      spec(
        'run_checks',
        'Build/type-check/test the WHOLE project to catch cross-file breakage after teammates edit different files. Returns pass or the failing output. Run this after implementation and after any fix.',
        {},
        []
      ),
    ];
    return this.isCoordinator()
      ? specs
      : specs.filter((entry) => !isDispatchTool(entry.function.name)
        || (entry.function.name === 'inspect_task_status' && this.inspectAssignedToolChecks));
  }

  async run(name: string, args: Record<string, any>): Promise<string> {
    if (isDispatchTool(name) && !this.isCoordinator()) {
      if (name === 'inspect_task_status' && this.inspectAssignedToolChecks) {
        return formatAssignedToolChecks(this.inspectAssignedToolChecks(Array.isArray(args.handles) ? args.handles.map(String) : undefined));
      }
      this.markToolRefused('capability');
      return 'Error: task dispatch belongs to the coordinator. Ask the coordinator directly to consider and dispatch the work; no task was dispatched.';
    }
    // v0.9.94: a dispatch, a broadcast and a check run are effects of the request. At a reached request limit
    // the call waits here for the person, and is refused when they stop the request.
    if (this.requestBoundary && isGovernedTeamTool(name, args)
      && await awaitRequestBoundary(this.requestBoundary, 'effect', { tool: name, signal: this.mcpCall.getStore()?.signal }) === 'stopped') {
      this.markToolRefused('safety-limit');
      return REQUEST_LIMIT_STOPPED_REFUSAL;
    }
    if (this.mcpCallEnded() || this.enforcementHeld && this.mcpCall.getStore()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
    switch (name) {
      case 'list_agents':
        return this.listAgents();
      case 'assign_task':
        return this.assignWithValidatedScope(String(args.agent ?? ''), String(args.instruction ?? ''), args.scope, args.verification_plan);
      case 'dispatch_task': {
        if (args.resume_ref !== undefined) {
          return this.dispatchResumed(String(args.agent ?? ''), String(args.instruction ?? ''), args);
        }
        // v0.9.111: a contentAsset input may name a result reference this coordinator holds; it becomes that asset's id
        // before the contract is compiled, so every existing input check applies to it unchanged.
        const referenced = this.resolveContractResultRefs(args.contract);
        if ('error' in referenced) {
          const error = `Error: invalid task contract. ${referenced.error}`;
          this.recordRefusedDispatch(String(args.agent ?? ''), error);
          return error;
        }
        const compiled = compileTaskContract(referenced.contract, this.selfId, this.cwd);
        if (!compiled.contract) {
          const error = `Error: invalid task contract. ${compiled.error}`;
          this.recordRefusedDispatch(String(args.agent ?? ''), error);
          return error;
        }
        // v0.9.101 (G1): a parsable contract its own scope cannot carry is not ready. Nobody is judged or started, and no
        // fallback takes it: the coordinator fixes the scope.
        const issues = taskReadinessIssues(compiled.contract, this.cwd);
        if (issues.length) {
          const error = `Error: task contract is not ready; no teammate was started. ${issues.map((issue) => `${issue.code}: ${issue.reason}`).join('; ')}.`;
          this.recordRefusedDispatch(String(args.agent ?? ''), error);
          return error;
        }
        // v0.9.106: the findings a recheck or a fix names are resolved by the host now, or the dispatch is refused.
        const findingRefs = this.resolveContractFindings(compiled.contract);
        if ('error' in findingRefs) {
          const error = `Error: invalid task contract. ${findingRefs.error} No teammate was started.`;
          this.recordRefusedDispatch(String(args.agent ?? ''), error);
          return error;
        }
        return this.assignContract(
          String(args.agent ?? ''),
          String(args.instruction ?? ''),
          findingRefs.contract,
          typeof args.replaces_handle === 'string' ? args.replaces_handle : undefined,
          typeof args.replacement_reason === 'string' ? args.replacement_reason : undefined,
        );
      }
      case 'continue_task':
        return this.continueStoppedTask(
          String(args.handle ?? ''),
          typeof args.focus === 'string' ? args.focus : undefined,
        );
      case 'assign_task_async':
        return this.assignAsyncWithValidatedScope(
          String(args.agent ?? ''),
          String(args.instruction ?? ''),
          Array.isArray(args.files) ? args.files.map(String) : undefined,
          args.scope,
          args.verification_plan,
        );
      case 'reply_to_task': {
        // v0.9.103 slice 2 (G2): the host checks the exchange, the handle and the live attempt; this surface only relays.
        if (!this.replyToTask) return this.toolFailure('Error: answering a teammate\'s question is not available in this host. Nothing was sent.');
        const outcome = this.replyToTask(String(args.handle ?? ''), String(args.exchange_id ?? ''), String(args.text ?? ''));
        return outcome.status === 'refused' ? this.toolFailure(outcome.text) : outcome.text;
      }
      case 'collect_ready_tasks':
        return this.collectReadyTasks(Array.isArray(args.handles) ? args.handles.map(String) : undefined);
      case 'inspect_task_status':
        return this.inspectTaskStatus(Array.isArray(args.handles) ? args.handles.map(String) : undefined);
      case 'read_saved_batches':
        return this.readSavedBatches(args);
      case 'await_tasks':
        return this.awaitTasks(Array.isArray(args.handles) ? args.handles.map(String) : undefined);
      case 'close_assignment':
        return this.closeAssignment(args);
      case 'publish_content_receipt':
        return this.publishContentReceipt(args);

      case 'record_task_disposition':
        return this.recordTaskDisposition(
          String(args.handle ?? ''),
          String(args.disposition ?? ''),
          typeof args.reason === 'string' ? args.reason : undefined,
          typeof args.replacement_handle === 'string' ? args.replacement_handle : undefined,
          args.findings,
        );
      case 'delegation_metrics':
        return this.delegationMetrics();
      case 'cancel_task':
        return this.cancelTask(args);
      case 'broadcast':
        this.bus.broadcast(this.selfId, 'broadcast.info', { instruction: String(args.message ?? '') });
        return 'Broadcast sent to all teammates. NOTE: a broadcast is a message, not a stop — a teammate '
          + 'already running finishes its turn regardless. Use cancel_task to actually stop a teammate.';
      case 'run_checks':
        return this.runChecks();
      default:
        this.markToolFailed();
        return `Error: unknown team tool "${name}".`;
    }
  }

  /**
   * Structured host boundary used by the in-process tool loop. `run` remains the explicit text adapter
   * for the MCP bridge and older embedders; its text is never handed to toolSummary as a host result.
   */
  async runOutcome(name: string, args: Record<string, any>, scope?: TeamMcpCallScope): Promise<HostToolOutcome> {
    const firstAction = firstActionTeamTool(name);
    const firstActionHooks = this.firstAction;
    // Asked before anything runs: a call from an attempt the host already ended has no effect at all.
    if (firstAction && firstActionHooks && !firstActionHooks.arrived(firstAction)) {
      return hostToolRefused(ENDED_ATTEMPT_REFUSAL, 'safety-limit');
    }
    const handles = new Set<string>();
    const outcome = await this.mcpCall.run(scope && {
      ...scope,
      dispatched: handle => { handles.add(handle); scope.dispatched(handle); },
    }, () => this.observedOutcome(name, args));
    if (scope?.current() && outcome.status === 'success') {
      for (const handle of handles) this.activeDispatches.get(handle)?.acceptQueue();
    }
    if (firstAction && scope?.current() !== false) firstActionHooks?.answered(firstAction, outcome.status === 'success');
    return outcome;
  }

  private async observedOutcome(name: string, args: Record<string, any>): Promise<HostToolOutcome> {
    const observed: TeamToolOutcomeObservation = { status: 'success' };
    return this.toolOutcomeObservation.run(observed, async () => {
      try {
        const output = await this.run(name, args);
        if (observed.status === 'refused') {
          return withHumanDeclineNote(hostToolRefused(
            observed.cleanOutput ?? output,
            observed.reason ?? 'capability',
            undefined,
            { contentSource: observed.contentSource ?? 'host' },
          ), observed.userNote);
        }
        if (observed.status === 'failed') {
          return hostToolFailed(output, {
            contentSource: observed.contentSource ?? 'host',
            ...(observed.failureKind ? { failureKind: observed.failureKind } : {}),
          });
        }
        return hostToolSucceeded(output, { contentSource: 'mixed-external' });
      } catch (error) {
        return hostToolFailed(`Team tool failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  /**
   * `contentSource` is about the OUTPUT, not the decision. A failure whose text quotes a worker reply
   * or a subprocess is still a host decision, but its content was not written here and must not be
   * presented as though it were.
   */
  private markToolFailed(contentSource: 'host' | 'mixed-external' = 'host', failureKind?: CanonicalToolFailureKind): void {
    const observed = this.toolOutcomeObservation.getStore();
    if (!observed || observed.status === 'refused') return;
    observed.status = 'failed';
    if (contentSource === 'mixed-external') observed.contentSource = 'mixed-external';
    if (failureKind && failureKind !== 'error') observed.failureKind = failureKind;
  }

  /**
   * v0.9.91: record how a delegation settled, where it settled. Settlement often happens in a bus or timer callback,
   * outside the invocation that started the delegation, so the fact is kept by handle until a consumer takes it.
   */
  private noteDelegationFact(handle: string, fact: ToolResultFact): void {
    if (handle) this.delegationFacts.set(handle, fact);
  }

  /** The settlement of the delegation a retry replaced now belongs to the original handle. */
  private carryDelegationFact(fromHandle: string, toHandle: string): void {
    const fact = this.delegationFacts.get(fromHandle);
    this.delegationFacts.delete(fromHandle);
    if (fact && toHandle) this.delegationFacts.set(toHandle, fact);
  }

  /** Take a delegation's settlement; undefined for a result retained before v0.9.91, which stays unclassified. */
  private takeDelegationFact(handle: string): ToolResultFact | undefined {
    const fact = this.delegationFacts.get(handle);
    this.delegationFacts.delete(handle);
    return fact;
  }

  /** Mark the running invocation with a delegation's settlement. Called in that invocation, never in a callback. */
  private markDelegationOutcome(fact: ToolResultFact | undefined): void {
    if (!fact || fact.status === 'success') return;
    if (fact.status === 'refused') this.markToolRefused(fact.reason, 'mixed-external');
    else this.markToolFailed('mixed-external', fact.failureKind);
  }

  private markToolRefused(
    reason: HostToolRefusalReason,
    contentSource: 'host' | 'mixed-external' = 'host',
  ): void {
    const observed = this.toolOutcomeObservation.getStore();
    if (!observed) return;
    observed.status = 'refused';
    observed.reason = reason;
    if (contentSource === 'mixed-external') observed.contentSource = 'mixed-external';
  }

  /**
   * Both collectors go through here, so neither can word a failure for the model without marking the invocation. The
   * mark is the combined typed outcome of the delivered results, exact where it can be; the header is only how a
   * known failure or refusal among them is worded.
   */
  private delegationOutcomeHeader(facts: ReadonlyArray<ToolResultFact | undefined>): string {
    this.markDelegationOutcome(aggregateDelegationFacts(facts));
    return facts.some((fact) => fact && fact.status !== 'success')
      ? '[tasks FAILED] one or more delegated tasks failed.\n\n'
      : '';
  }

  private toolFailure(output: string): string {
    this.markToolFailed();
    return output;
  }

  private toolRefusal(output: string, reason: HostToolRefusalReason, userNote?: string): string {
    this.markToolRefused(reason);
    const observed = this.toolOutcomeObservation.getStore();
    if (userNote?.trim() && observed) {
      observed.cleanOutput = output;
      observed.userNote = userNote.trim();
    }
    return modelFacingToolOutput(withHumanDeclineNote(hostToolRefused(output, reason), userNote));
  }

  private isCoordinator(): boolean {
    return this.selfId === this.coordinatorId;
  }

  /**
   * Stop dispatched work, on the coordinator's own instruction.
   *
   * The machinery for this was complete and unreachable. `activeDispatches` has carried a `cancel` for every
   * dispatch — bus interruption, correlation-scoped, removing the assignment outright if the worker had not
   * started — and `cancelPending` has cancelled all of them since the Stop button needed it. No tool exposed
   * either, so a coordinator asked to stop everything could only broadcast, which delivers a message and
   * stops nothing. Field report, 2026-08-21: a PM told the user it had "sent direct instructions to stop"
   * and then, correctly, that it had no way to enforce them and they should press Stop themselves.
   *
   * **A coordinator's authority must not depend on how the work happened to start.** The first version of
   * this tool cancelled dispatches only, and reported honestly that a turn begun from a message kept
   * running. Owner, 2026-08-21: that limit is the thing to remove, not to document. So it stops the teammate
   * as well — the same power the host's Stop button has — and the caveat it used to carry is gone because
   * the gap it described is gone.
   */
  /** Host-only typed action, deliberately absent from run(), specs() and every model registry. */
  closePmTask(target: PmTaskTarget, kind: PmTaskClosure['kind'] = 'cancel'): Promise<PmTaskClosure | undefined> {
    if (target.coordinatorId !== this.selfId || !this.pmTaskClosure?.ledger.matchesPmTaskTarget(target)) return Promise.resolve(undefined);
    const key = JSON.stringify([target.runId, target.handle, target.attempt, kind]);
    const running = this.pmClosureActions.get(key);
    if (running) return running;
    const action = this.performPmTaskClosure(target, kind).finally(() => this.pmClosureActions.delete(key));
    this.pmClosureActions.set(key, action);
    return action;
  }

  private async performPmTaskClosure(target: PmTaskTarget, kind: PmTaskClosure['kind']): Promise<PmTaskClosure | undefined> {
    const owner = this.pmTaskClosure!;
    const previous = owner.ledger.pmTaskClosure(this.selfId, target.handle);
    const intent = owner.ledger.requestPmTaskClosure(target, kind);
    if (!intent) return undefined;
    await owner.persist();
    if (!owner.ledger.matchesPmTaskTarget(target)) return undefined;
    this.retireBackgroundReply?.(target.agentId, target.handle);
    if (kind === 'close-follow-up' || previous && previous.state !== 'requested' && previous.state !== 'failed') {
      if (intent.followUpClosed) this.reworkHeldAtCap.delete(target.handle);
      return owner.ledger.pmTaskClosure(this.selfId, target.handle);
    }
    let receipt: PmStopReceipt = 'unconfirmed';
    const row = this.durableTaskStatus(target.handle);
    if (row?.recordedState === 'settled') receipt = 'settled';
    else if (row?.interruption?.notStarted) receipt = 'not-started';
    else {
      const queued = this.queuedDispatches.get(target.handle);
      if (queued && !this.activeDispatches.has(target.handle)) {
        this.cancelQueuedDispatch(target.handle, queued);
        receipt = 'not-started';
      }
      else if (this.taskResume?.abandonPreparation?.(this.selfId, target.handle)) receipt = 'not-started';
      else {
        const event: DelegationCancellationEvent = { coordinatorId: this.selfId, handle: target.handle,
          agentId: this.activeDispatches.get(target.handle)?.agentId ?? target.agentId,
          cancelledAt: new Date().toISOString(), reason: DEFAULT_CANCEL_REASON };
        try {
          if (owner.stop) receipt = await owner.stop(event);
          else {
            const reached = this.cancelDelegatedWorker?.(event);
            const execution = this.observedExecution(event.agentId, target.handle);
            receipt = reached && execution?.state === 'stopped' ? 'stopped'
              : reached && execution?.state === 'not-running' ? 'not-started' : 'unconfirmed';
          }
        } catch { receipt = 'failed'; }
        if (receipt !== 'failed' && owner.ledger.matchesPmTaskTarget(target)) {
          this.activeDispatches.get(target.handle)?.closeUserWait(receipt === 'stopped' || receipt === 'not-started');
        }
      }
    }
    let result = owner.ledger.settlePmTaskClosure(target, intent.actionId, receipt);
    if (row?.recordedState === 'interrupted' && result?.state === 'unconfirmed') {
      result = owner.ledger.requestPmTaskClosure(target, 'close-follow-up');
    }
    await owner.persist();
    if (result?.state === 'failed') {
      const ready = this.readyAsync.get(target.handle);
      if (ready) ready.wakeQueued = false;
      this.flushAsyncResultReady();
    }
    if (result?.followUpClosed) this.reworkHeldAtCap.delete(target.handle);
    return result;
  }

  private pmFollowUpBlocked(handle: string): boolean {
    return this.pmTaskClosure?.ledger.pmTaskFollowUpBlocked(this.selfId, handle) === true;
  }

  private pmFollowUpClosed(handle: string): boolean {
    return this.pmTaskClosure?.ledger.pmTaskClosure(this.selfId, handle)?.followUpClosed === true;
  }

  private cancelTask(args: Record<string, unknown>): string {
    const provenance: CoordinatorCancellationProvenance = { kind: 'coordinator-tool', actorId: this.selfId };
    const reason = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim()
      : 'Coordinator cancelled the assignment.';
    const handle = typeof args.handle === 'string' ? args.handle.trim() : '';
    const all = args.all === true;

    const agentRef = typeof args.agent === 'string' ? args.agent.trim() : '';

    if (!all && !handle && !agentRef) {
      return this.toolFailure('Error: cancel_task needs a handle, an agent, or all=true.');
    }

    if (all) {
      const cancelled = this.cancelPending(reason, provenance);
      // Every teammate, not only the ones holding a dispatch: a coordinator told to stop everything means
      // everything, and the teammate quietly working from an earlier message is exactly the one it would
      // otherwise miss.
      const stopped = this.delegatableRoster()
        .filter((teammate) => this.stopTeammate?.(teammate.id, reason, provenance))
        .map((teammate) => teammate.name);
      if (cancelled === 0 && stopped.length === 0) {
        return 'Nothing was running: no assignments out and no teammate mid-turn.';
      }
      return `Stopped ${stopped.length} teammate(s)${stopped.length ? ` (${stopped.join(', ')})` : ''} `
        + `and cancelled ${cancelled} assignment(s). Their turns are ended, not asked to end. ${PROCESS_STOP_REPORTED_SEPARATELY}`;
    }

    if (agentRef) {
      const target = this.resolveTarget(agentRef);
      if (!target) {
        return this.toolFailure(`Error: no teammate matches "${agentRef}". Use list_agents to see who is on the team.`);
      }
      const stopped = this.stopTeammate?.(target.id, reason, provenance) ?? false;
      return stopped
        ? `Stopped ${agentRef}. Its turn is ended, not asked to end. ${PROCESS_STOP_REPORTED_SEPARATELY}`
        : `${agentRef} was not running; nothing to stop.`;
    }

    // v0.9.97: a handle names one attempt, and only that attempt is stopped. The host's cancellation is bound to
    // the handle, so it reaches the attempt's own turn, or its assignment still waiting in the inbox, and nothing
    // else. It used to be followed by a stop of the teammate, which ended whatever turn the teammate was in: a later
    // direct request from the user, or another assignment. Stopping the teammate is `agent`'s scope.
    const dispatch = this.activeDispatches.get(handle);
    if (dispatch) {
      const reached = dispatch.cancel(reason, provenance);
      return this.describeHandleCancellation(handle, dispatch.agentId, reached);
    }
    // v0.9.99: a dispatch still queued behind overlapping work, or being started, never reached a teammate.
    const queued = this.queuedDispatches.get(handle);
    if (queued) {
      if (queued.state === 'cancelled') {
        return `Assignment ${handle} was already cancelled before it started; nothing is queued or running under it.`;
      }
      if (queued.state === 'interrupted') {
        return `Assignment ${handle} was already interrupted before it started (its coordinator's session was stopped by `
          + 'UnodeAi); nothing is queued or running under it. Replace it with replaces_handle, or record it abandoned.';
      }
      this.cancelQueuedDispatch(handle, queued, reason, provenance);
      return `Cancelled ${handle} before it started: it was queued behind overlapping work and never ran, so nothing `
        + 'was stopped and no result will be delivered. Other queued and running work was not affected.';
    }
    // v0.9.101 (H2a): a task that waits for access, named by the handle its needs-access result gave. It ends here:
    // nothing was started for it, and a later grant starts nothing.
    const abandoned = this.taskResume?.abandonPreparation?.(this.selfId, handle);
    if (abandoned === 'dispatch') {
      return `Abandoned task "${handle}": it was waiting for access and never started, so nothing was stopped. A later `
        + 'grant does not start it. Tell the user it was not done.';
    }
    // v0.9.101 (H2b): a settled task that waited for its save or its retry: nothing of it was running.
    if (abandoned) {
      return `Abandoned task "${handle}": its earlier attempt had settled and it was waiting for access, so nothing was stopped. `
        + `A later grant does not start it${abandoned === 'save' ? ', and its prepared draft is not saved' : ''}. Tell the user it was not done.`;
    }
    // Distinguish "already finished" from "never existed": a coordinator acting on a stale handle needs
    // to know which, and an error that covers both teaches it to retry the wrong thing.
    const backgroundAgent = this.settledDelegations.get(handle)?.agentId ?? this.durableTaskStatus(handle)?.agentId;
    if (backgroundAgent && this.retireBackgroundReply?.(backgroundAgent, handle)) {
      return `Cancelled the background follow-up for ${handle}. Its earlier reply is still available.`;
    }
    const known = this.pending.has(handle) || this.awaiting.has(handle);
    if (known) {
      return `Assignment ${handle} has already settled; there is nothing running to stop. Its result is still collectable.`;
    }
    const durable = this.durableTaskStatus(handle);
    const agentId = durable?.agentId ?? this.dispatchReceipts.get(handle)?.agentId;
    const recordedEnded = durable?.recordedState !== undefined
      ? durable.recordedState !== 'active'
      : !!durable && durable.lifecycle !== 'unknown' && durable.lifecycle !== 'active' && durable.lifecycle !== 'timed-out';
    if (durable && (recordedEnded || durable.lifecycle === 'policy-refused')) {
      const reason = durable.lifecycle === 'interrupted' && durable.interruption
        ? ` (${durable.interruption.reason}; detected ${durable.interruption.detectedAt})`
        : '';
      const disposition = durable.disposition ? `; ${describeTaskDisposition(durable.disposition)}` : '';
      const execution = agentId ? this.observedExecution(agentId, handle) : undefined;
      // A cancellation is terminal for the task, not proof that its process ended: say only what was observed.
      const now = execution?.state === 'stopping' || execution?.state === 'stop-unconfirmed'
        || (!execution && durable.recordedState === 'cancelled')
        ? ` ${describeStopProgress(execution)}`
        : ' Nothing is running to stop.';
      return `Assignment ${handle} is already terminal: ${durable.lifecycle}${reason}${disposition}.${now}`;
    }
    // No dispatch of this instance owns the attempt, and nothing records its end: after the coordinator's tools are
    // rebuilt, or a wait whose end this instance did not see. The attempt may still run, so the host is asked to stop
    // exactly this handle; it answers whether it found one.
    if (agentId && (durable || this.dispatchReceipts.has(handle))) {
      const event: DelegationCancellationEvent = {
        coordinatorId: this.selfId,
        handle,
        agentId,
        reason,
        provenance,
        cancelledAt: new Date().toISOString(),
      };
      const reached = this.cancelDelegatedWorker?.(event);
      if (reached) {
        this.cancelledDelegations.set(handle, event);
        this.onDelegationCancelled?.(event);
      }
      return this.describeHandleCancellation(handle, agentId, reached);
    }
    return this.toolFailure(`Error: no assignment with handle ${handle} is running for you. Use collect_ready_tasks to see what is in flight.`);
  }

  /** What a handle's cancellation reached, in the host's words. A stop is never reported before it was observed. */
  private describeHandleCancellation(handle: string, agentId: string, reached: boolean | undefined): string {
    const name = this.view.list().find((entry) => entry.id === agentId)?.name ?? agentId;
    const others = `Other work of ${name} was not stopped; cancel_task with agent stops the teammate itself.`;
    if (reached === undefined) {
      return `Cancelled the wait for ${handle}. This host cannot stop a teammate's attempt from here, so nothing was stopped. ${others}`;
    }
    if (!reached) {
      return `Cancelled the wait for ${handle}, but UnodeAi found no running or queued instance of it, so nothing was stopped. ${others}`;
    }
    const execution = this.observedExecution(agentId, handle);
    const progress = execution?.state === 'not-running'
      ? 'It had not started, so it was removed before it ran.'
      : describeStopProgress(execution);
    // v0.9.97: what a task that delivers in batches had saved stays as its draft, the person's to recover.
    const kept = this.savedBatchesLines(handle, this.liveDispatchStateByHandle.get(handle), undefined, true);
    return `Cancelled ${handle}: its attempt can no longer act, and its result will not be delivered. ${progress} ${others}`
      + (kept.length ? ` [${kept.join('; ')}]` : '');
  }

  /** The host's observation of one handle's execution, or undefined when this host has no execution view. */
  private observedExecution(agentId: string, handle: string): DelegationExecutionObservation | undefined {
    if (!this.view.execution) return undefined;
    try {
      return this.view.execution(agentId, handle);
    } catch {
      return undefined;
    }
  }

  /**
   * Cancel every delegation wait owned by this coordinator. Used when the user presses Stop or the
   * coordinator backend is torn down; releases async file claims immediately so future work is not
   * blocked by stale ownership.
   */
  cancelPending(reason = DEFAULT_CANCEL_REASON, provenance?: CoordinatorCancellationProvenance): number {
    // Stop also ends any rework held at the automatic cap: a later Continue rework sends nothing.
    this.reworkHeldAtCap.clear();
    const active = [...this.activeDispatches.entries()];
    const activeHandles = new Set(active.map(([handle]) => handle));
    for (const [, dispatch] of active) {
      dispatch.cancel(reason, provenance);
    }
    // v0.9.99: queued dispatches too, including one being started; one already sent was cancelled above.
    let queuedCancelled = 0;
    for (const [handle, queued] of this.queuedDispatches) {
      if (queued.state === 'cancelled' || queued.state === 'interrupted' || activeHandles.has(handle)) continue;
      this.cancelQueuedDispatch(handle, queued, reason, provenance);
      queuedCancelled++;
    }
    let backgroundCancelled = 0;
    for (const [handle, settled] of this.settledDelegations) {
      if (this.retireBackgroundReply?.(settled.agentId, handle)) backgroundCancelled++;
    }
    const pendingHandles = [...this.pending.keys(), ...this.awaiting.keys()];
    for (const handle of pendingHandles) {
      // An active dispatch was already settled as a cancellation above. A ready result, by contrast,
      // has genuinely completed and is merely being discarded with its coordinator, not re-labelled.
      if (activeHandles.has(handle)) {
        continue;
      }
      this.pending.delete(handle);
      this.awaiting.delete(handle);
      this.readyAsync.delete(handle);
      this.updateLiveDispatch(handle, { resultState: 'none' });
      this.releaseDispatchClaim(handle);
      this.onAsyncResultConsumed?.(handle);
    }
    return activeHandles.size + pendingHandles.filter((handle) => !activeHandles.has(handle)).length + queuedCancelled + backgroundCancelled;
  }

  /**
   * v0.9.103 (F1): the host stopped this coordinator's session (a restart, a settings change, closing the window, its
   * process ending), not the person. Every delegation it owns ends interrupted, `host-stopped`, and can be replaced with
   * replaces_handle. Each running one is settled first and only then is its exact attempt stopped, so the teammate's own
   * receipt finds it settled and cannot turn it into a cancellation. A task already cancelled, or a result already
   * returned, keeps its state. A person's Stop cancels everything first (`cancelPending`); this then finds nothing.
   */
  interruptPending(): number {
    this.reworkHeldAtCap.clear();
    const active = [...this.activeDispatches.entries()];
    const activeHandles = new Set(active.map(([handle]) => handle));
    const stops = active.map(([, dispatch]) => dispatch.interrupt());
    let queuedInterrupted = 0;
    for (const [handle, queued] of this.queuedDispatches) {
      if (queued.state === 'cancelled' || queued.state === 'interrupted' || activeHandles.has(handle)) continue;
      this.interruptQueuedDispatch(handle, queued);
      queuedInterrupted++;
    }
    const pendingHandles = [...this.pending.keys(), ...this.awaiting.keys()].filter((handle) => !activeHandles.has(handle));
    for (const handle of pendingHandles) {
      // A ready result has completed; it is only discarded with this coordinator's tools, never relabelled.
      this.pending.delete(handle);
      this.awaiting.delete(handle);
      this.readyAsync.delete(handle);
      this.updateLiveDispatch(handle, { resultState: 'none' });
      this.releaseDispatchClaim(handle);
      this.onAsyncResultConsumed?.(handle);
    }
    // Only now, with every dispatch settled, is any teammate asked to stop.
    for (const stop of stops) stop?.();
    return stops.filter(Boolean).length + queuedInterrupted;
  }

  /**
   * v0.9.99: end a queued dispatch before it reaches a teammate. Its release listener goes and its place in flight is
   * freed; a start already under way sees the cancellation after each wait (`startContractAttempt`) and undoes what it
   * took. No result is delivered for it, and the entry stays so its status reads as cancelled.
   */
  private cancelQueuedDispatch(handle: string, queued: QueuedDispatch, reason = DEFAULT_CANCEL_REASON, provenance?: CoordinatorCancellationProvenance): void {
    queued.state = 'cancelled';
    queued.cancelledAt = new Date().toISOString();
    queued.stopListening();
    if (this.pending.get(handle) === queued.placeholder) this.pending.delete(handle);
    this.pmTaskClosure?.ledger.endPmPendingTask(this.selfId, handle, reason, queued.cancelledAt, provenance);
  }

  /**
   * v0.9.103 (F1): the sibling of `cancelQueuedDispatch` for a host stop. The dispatch stops listening, frees its place in
   * flight and never starts, also one being started (the same checks after each wait); its interruption is recorded
   * under the handle the coordinator already holds, so inspect_task_status reads interrupted and replaces_handle takes it.
   */
  private interruptQueuedDispatch(handle: string, queued: QueuedDispatch): void {
    const interruptedAt = new Date().toISOString();
    queued.state = 'interrupted';
    queued.interruptedAt = interruptedAt;
    queued.stopListening();
    if (this.pending.get(handle) === queued.placeholder) this.pending.delete(handle);
    const exact = this.delegatableRoster().find((entry) => entry.id === queued.ref);
    this.onDelegationInterrupted?.({
      coordinatorId: this.selfId,
      handle,
      agentId: exact?.id ?? queued.ref,
      reason: 'host-stopped',
      lastObservedAt: queued.queuedAt,
      detectedAt: interruptedAt,
      notStarted: {
        requestedAgent: queued.ref,
        instruction: this.normalizeSharedPaths(queued.instruction),
        contract: queued.contract,
        queuedAt: queued.queuedAt,
        ...originFields(queued.origin),
      },
    });
  }

  /** v0.9.99: a queued dispatch was cancelled while it was being started. v0.9.103 (F1): or interrupted. */
  private queuedDispatchCancelled(handle: string | undefined): boolean {
    if (handle && this.pmFollowUpBlocked(handle)) return true;
    const state = handle !== undefined ? this.queuedDispatches.get(handle)?.state : undefined;
    return state === 'cancelled' || state === 'interrupted';
  }

  /**
   * Capture an already-made coordinator decision. Collecting a result is not acceptance, and requiring
   * ceremony on every delegation would manufacture a signal. A rejection is nevertheless actionable: its
   * reason is delivered to the same delegate before any rework is assigned.
   */
  /**
   * The coordinator states a conclusion for the work it was given, including one it could not finish.
   *
   * Before this existed the vocabulary only covered a delegate's RESULT — nine dispositions, all of them
   * about a task that came back. There was no way to end an assignment that could not be completed, so a
   * coordinator handed an impossible or under-specified job had nothing to say and simply stopped. From the
   * user's side that is indistinguishable from a coordinator that quit thinking. (Owner, 2026-08-12:
   * "PM 也应该能自动收尾而不是悬在那里.")
   *
   * `partial` and `blocked` require per-item reasons for the same reason a rejection does: a bare label is
   * ceremony. And `complete` is REFUSED while a settled result carries no disposition — a conclusion that
   * steps over undisposed work is not a conclusion, and asking the model not to do it would be guidance.
   */
  private closeAssignment(args: Record<string, unknown>): string {
    const outcome = String(args.outcome ?? '') as AssignmentOutcome;
    if (outcome !== 'complete' && outcome !== 'partial' && outcome !== 'blocked') {
      return this.toolFailure('Error: outcome must be one of complete, partial, blocked.');
    }
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) {
      return this.toolFailure('Error: summary is required. State what was actually delivered.');
    }
    if (summary.length > 4_000) {
      return this.toolFailure('Error: summary exceeds the 4000-character limit; state the outcome concisely.');
    }
    const rawIncomplete = Array.isArray(args.incomplete) ? args.incomplete : [];
    const incomplete = rawIncomplete
      .map((entry) => (entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}))
      .map((entry) => ({
        item: typeof entry.item === 'string' ? entry.item.trim() : '',
        reason: typeof entry.reason === 'string' ? entry.reason.trim() : '',
      }))
      .filter((entry) => entry.item || entry.reason);
    if (outcome !== 'complete') {
      if (incomplete.length === 0) {
        return this.toolFailure(`Error: ${outcome} requires an incomplete list naming what was not delivered and why. `
          + 'Without it the outcome cannot be acted on by anyone.');
      }
      const bare = incomplete.find((entry) => !entry.item || !entry.reason);
      if (bare) {
        return this.toolFailure('Error: every incomplete entry needs both an item and a concrete reason. "Not done" is not a reason.');
      }
    }
    const closeout = this.coordinatorCloseoutState();
    if (outcome === 'complete' && (this.resultCloseoutBlockers?.().length ?? 0) > 0) {
      return this.toolFailure('Error: a delegated result still needs a decision, rework, or a human answer. '
        + 'Use inspect_task_status to see it, finish that work, or close as partial and say what is unresolved.');
    }
    if (outcome === 'complete' && closeout.settledButUndisposed > 0) {
      const which = (closeout.undisposed ?? []).map((entry) => `${entry.agentName} (handle ${entry.handle})`).join(', ');
      return this.toolFailure(`Error: ${closeout.settledButUndisposed} settled delegation(s) still have no disposition`
        + `${which ? `: ${which}` : ''}. Record those first, or close as partial and say what is unresolved.`);
    }
    // Work still running has delivered nothing yet, so it cannot be complete. A partial or blocked close says so.
    if (outcome === 'complete' && closeout.hasLiveDelegationWork) {
      return this.toolFailure('Error: delegated work is still running, including any rework. Wait for its result and '
        + 'record a decision on it, or close as partial and say what is unresolved.');
    }
    // v0.9.94: review evidence belongs to an admitted review. What a coordinator closes here is the work the user
    // gave it, which is no task contract; only a contract it is executing itself can be one. Evidence that does not
    // hold closes nothing, and evidence offered where no review is being closed is refused rather than dropped.
    const review = this.coordinatorReviewAttempt();
    const evidenceOffered = args.review_evidence !== undefined && args.review_evidence !== null;
    let reviewEvidence: ReviewEvidenceState | undefined;
    let reviewNotClosed: string | undefined;
    if (review) {
      const closed = this.taskInputResolver!.closeReviewAssignment(review.attemptId, this.selfId, args.review_evidence);
      // v0.9.95: refused evidence fails the call, so it can be corrected or left out. A review that is refused with
      // no evidence offered is one whose target changed: nothing this call could say would close it. The assignment
      // must not stay open with it, so the close goes on, carries what that review has recorded so far, and says
      // that the review itself was not closed.
      if (closed.status === 'refused' && evidenceOffered) return this.toolFailure(closed.reason);
      if (closed.status === 'refused') {
        reviewNotClosed = closed.finding;
        reviewEvidence = this.taskInputResolver!.reviewEvidenceForAttempt(review.attemptId);
      }
      if (closed.status === 'closed') reviewEvidence = closed.evidence;
    }
    if (evidenceOffered && !reviewEvidence) {
      return this.toolFailure(REVIEW_EVIDENCE_WITHOUT_REVIEW);
    }
    const event: AssignmentCloseoutEvent = {
      outcome,
      summary,
      incomplete,
      recordedAt: new Date().toISOString(),
      ...(reviewEvidence ? { reviewEvidence } : {}),
    };
    this.assignmentCloseout = event;
    this.resultsCoveredByClose = new Set([...this.settledDelegations.keys()].filter((handle) => !this.isLiveHandle(handle)));
    for (const handle of this.resultsCoveredByClose) {
      const agentId = this.settledDelegations.get(handle)?.agentId;
      if (agentId) this.retireBackgroundReply?.(agentId, handle);
    }
    this.onAssignmentCloseout?.(event);
    this.beginAssignmentOnNextRequest();
    const recorded = outcome === 'complete'
      ? 'Recorded: assignment closed as complete.'
      : `Recorded: assignment closed as ${outcome} with ${incomplete.length} unresolved item(s). `
        + 'This is a reportable outcome; it does not need to be retried before you answer the user.';
    if (reviewNotClosed) return `${recorded} This call did not close the review you ran yourself: ${reviewNotClosed}`;
    return reviewEvidence
      ? `${recorded} For the review you ran yourself, recorded: ${describeReviewEvidenceState(reviewEvidence)}`
      : recorded;
  }

  /**
   * The person's next request after a recorded close begins a new assignment: the close no longer stands, and the
   * results it covered belong to the closed one. Work still running at the close, and a result that came back
   * after it, are not covered: the new assignment carries them, and owes them a decision. A request while no
   * close is recorded continues the same assignment, so a question in the middle of a job does not reset it.
   */
  private beginAssignmentOnNextRequest(): void {
    if (this.offNextAssignment) return;
    this.offNextAssignment = this.bus.onType('ask.question', (message) => {
      if (message.from !== 'user' || message.to !== this.selfId) return;
      this.offNextAssignment?.();
      this.offNextAssignment = undefined;
      for (const handle of this.resultsCoveredByClose) this.closedAssignmentHandles.add(handle);
      this.assignmentCloseout = undefined;
      this.dispatchAttemptsBeforeAssignment = this.dispatchAttempts;
    });
  }

  /** Work still runs under this handle, of the kinds `hasLiveDelegationWork` counts: its dispatch, a result not
   *  yet in (or one `await_tasks` is collecting), or a rework turn. */
  private isLiveHandle(handle: string): boolean {
    if (this.pmFollowUpClosed(handle)) return false;
    return this.activeDispatches.has(handle) || this.activeReworks.has(handle) || this.awaiting.has(handle)
      || (this.pending.has(handle) && !this.readyAsync.has(handle));
  }

  /** v0.9.94: the coordinator's own live attempt, when the host admitted it as a marked review. */
  private coordinatorReviewAttempt(): TaskAttemptCard | undefined {
    const card = this.coordinatorTaskAttempt;
    return card && this.taskInputResolver?.admittedReview(card.attemptId, this.selfId) ? card : undefined;
  }

  /**
   * Publish host-owned receipt bytes as the final assistant reply. The coordinator chooses which current
   * receipt and state apply, but never retypes bytes the host already owns.
   */
  private publishContentReceipt(args: Record<string, unknown>): string {
    // v0.9.103: the CLI reads the person's message once this call returns; the publication waits for it.
    if (this.pendingSteer?.() === true) return this.toolFailure(PUBLICATION_STEER_PENDING_ERROR);
    if (this.acceptedTurnDelivery) {
      return this.toolFailure('Error: a terminal content receipt was already accepted for this turn. Start a new turn rather than revising a published state.');
    }
    const receiptId = typeof args.receipt_id === 'string' ? args.receipt_id.trim() : '';
    if (!receiptId) return this.toolFailure('Error: receipt_id is required. Name the opaque receipt id returned by a successful read in this turn.');
    const receipt = this.turnContentReceipts.get(receiptId);
    if (!receipt) {
      return this.toolFailure('Error: unknown or foreign content receipt. A receipt may be published only in the coordinator turn that recorded it.');
    }
    const state = args.state as ReceiptDeliveryState;
    if (state !== 'shown' && state !== 'partial' && state !== 'not-delivered') {
      return this.toolFailure('Error: state must be one of shown, partial, not-delivered.');
    }
    // Content is shown as exact only when the host knows it reached the model (§5.5). A non-delivery reason
    // shows no content, so it needs no proof.
    if (state !== 'not-delivered') {
      if (!receipt.delivered) return this.toolFailure(CONTENT_RECEIPT_PENDING_ERROR);
      const endCheck = typeof args.end_check === 'string' ? args.end_check.trim() : '';
      if (receipt.endCheck !== undefined && endCheck !== receipt.endCheck) {
        return this.toolFailure(CONTENT_RECEIPT_END_CHECK_ERROR);
      }
    }

    const framing = typeof args.framing === 'string' ? args.framing : '';
    if (framing.length > 4_000) return this.toolFailure('Error: framing exceeds the 4000-character limit; state it concisely.');
    let text: string;
    let visibleCharacters: number | undefined;
    let verbatim: VerbatimSpan | undefined;

    if (state === 'shown') {
      text = frameReceiptContent(framing, receipt.content);
      verbatim = verbatimSpanOf(framing, receipt.content);
    } else if (state === 'partial') {
      const totalCharacters = unicodeCharacterCount(receipt.content);
      const requestedVisible = args.visible_characters;
      if (typeof requestedVisible !== 'number' || !Number.isSafeInteger(requestedVisible) || requestedVisible <= 0 || requestedVisible >= totalCharacters) {
        return this.toolFailure(`Error: partial requires visible_characters as a safe integer from 1 through ${Math.max(0, totalCharacters - 1)}. Fractions are not rounded.`);
      }
      visibleCharacters = requestedVisible;
      const prefix = unicodePrefix(receipt.content, requestedVisible);
      text = frameReceiptContent(framing, prefix);
      verbatim = verbatimSpanOf(framing, prefix);
    } else {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (!reason) return this.toolFailure('Error: not-delivered requires a concrete reason.');
      if (reason.length > 4_000) return this.toolFailure('Error: reason exceeds the 4000-character limit; state it concisely.');
      text = reason;
    }

    const delivery: PublishedTurnDelivery = {
      text,
      state,
      receiptId,
      ...(visibleCharacters === undefined ? {} : { visibleCharacters }),
      ...(verbatim ? { verbatim } : {}),
    };
    this.acceptedTurnDelivery = delivery;
    this.pendingTurnDelivery = delivery;
    return state === 'shown'
      ? `Recorded: host is publishing receipt ${receiptId} as the final reply.`
      : state === 'partial'
        ? `Recorded: host is publishing the first ${visibleCharacters} Unicode code point(s) of receipt ${receiptId} as the final reply.`
        : 'Recorded: host is publishing the stated non-delivery reason as the final reply.';
  }

  private recordTaskDisposition(
    handle: string,
    rawDisposition: string,
    rawReason?: string,
    rawReplacementHandle?: string,
    rawFindings?: unknown,
  ): string {
    const key = handle.trim();
    if (this.pmFollowUpBlocked(key)) return 'The user closed this task’s PM follow-up.';
    const settled = this.settledDelegations.get(key);
    const durable = this.durableTaskStatus(key);
    // A wait that timed out keeps its row's lifecycle `timed-out`; whether the attempt was then interrupted is the
    // recorded state's to say.
    const interrupted = durable?.lifecycle === 'interrupted' || durable?.recordedState === 'interrupted' ? durable : undefined;
    // v0.9.97: a decision is recorded about an attempt that has ended. One that still runs is refused, whatever the
    // decision: recording `deferred` on running work would show it as settled while it still acts.
    const notEnded = this.attemptNotEnded(key, settled?.agentId ?? durable?.agentId, durable);
    if (notEnded) {
      return this.toolFailure(`Error: ${notEnded}. A disposition records a decision about an attempt that has ended; `
        + 'it does not stop one. Stop it with cancel_task, or end this turn and wait for its result. The ledger was not changed.');
    }
    // After the coordinator's tools are rebuilt their memory of a settlement is gone, but the persisted record is not.
    const persisted = !settled && !interrupted ? persistedDispositionTarget(durable) : undefined;
    if (!settled && !interrupted && persisted?.refusal) {
      return this.toolFailure(persisted.refusal);
    }
    if (!settled && !interrupted && !persisted) {
      return this.toolFailure('Error: no framework-observed settled delegation or interrupted task has that durable handle. Use inspect_task_status; do not guess a disposition for in-flight work.');
    }
    const disposition = rawDisposition as CoordinatorDisposition;
    if (!COORDINATOR_DISPOSITIONS.has(disposition)) {
      return this.toolFailure(`Error: disposition must be one of ${[...COORDINATOR_DISPOSITIONS].join(', ')}.`);
    }
    const settledTerminal = settled?.dispositions
      .map((event) => terminalTaskDisposition({ value: event.disposition, replacementHandle: event.replacementHandle }))
      .find((event): event is TerminalTaskDisposition => event !== undefined);
    const existingTerminal = this.terminalDispositionByHandle.get(key)
      ?? terminalTaskDisposition(durable?.disposition)
      ?? settledTerminal;
    if (existingTerminal) {
      return this.toolFailure(`Error: task ${key} is already ${describeTaskDisposition(existingTerminal)}. `
        + `Its terminal disposition cannot be changed to ${disposition}; the ledger was not changed.`);
    }
    const reason = rawReason?.trim();
    if (REASON_REQUIRED_DISPOSITIONS.has(disposition) && !reason) {
      return this.toolFailure(`Error: ${disposition} requires a concrete reason. A bare label would be ceremony, not an actionable decision.`);
    }
    if (reason && reason.length > 2_000) {
      return this.toolFailure('Error: disposition reason exceeds the 2000-character limit; state the actionable reason concisely.');
    }
    if (interrupted && disposition !== 'superseded' && disposition !== 'abandoned') {
      return this.toolFailure('Error: interrupted work accepts only superseded or abandoned. It has no result to accept, reject, defer, or send for rework.');
    }
    if (!interrupted && disposition === 'abandoned') {
      return this.toolFailure('Error: abandoned is only valid for interrupted work. Use the settled-result disposition that matches the decision actually made.');
    }
    // v0.9.102 (design §4.1): a result whose stored copies conflict, or whose decision scope is unknown, is not known to
    // be the result a decision would be about. Only a real replacement or a rejection ends it; any other decision would
    // be recorded and change nothing, so it is refused with the two that work.
    const unresolvedResult = !interrupted && durable?.result?.state === 'unknown'
      && (durable.result.conflict === true || durable.result.recovery === 'decision-scope-unknown');
    if (unresolvedResult && disposition !== 'superseded' && disposition !== 'rejected') {
      return this.toolFailure(`Error: UnodeAi cannot tell which result of task ${key} a decision would apply to `
        + `(${durable!.result!.conflict ? 'its stored copies conflict' : 'its decision scope is unknown'}), so ${disposition} cannot settle it. `
        + 'Record superseded with the replacement_handle of a real new dispatch_task if the work is redone, or rejected with '
        + 'your reason if it is not needed; either closes it. The ledger was not changed.');
    }
    const replacementHandle = rawReplacementHandle?.trim();
    const replacementStatus = replacementHandle ? this.durableTaskStatus(replacementHandle) : undefined;
    const replacementReceipt = replacementHandle ? this.dispatchReceipts.get(replacementHandle) : undefined;
    // v0.9.103: a replacement queued behind overlapping work has no ledger record until it is sent; this coordinator's
    // queue is what knows it, as for inspect_task_status. One cancelled or interrupted before it started replaces nothing.
    const replacementQueued = replacementHandle && !replacementStatus ? this.queuedDispatches.get(replacementHandle) : undefined;
    // v0.9.103 (field smoke of d71485c5, item 8): likewise one sent to a teammate that has not taken it up yet.
    const replacementUnadmitted = replacementHandle && !replacementStatus ? this.liveDispatchStateByHandle.get(replacementHandle) : undefined;
    const replacementAgentId = replacementStatus && replacementStatus.lifecycle !== 'unknown' && replacementStatus.lifecycle !== 'policy-refused'
      ? replacementStatus.agentId
      : replacementQueued && (replacementQueued.state === 'queued' || replacementQueued.state === 'starting') ? replacementQueued.ref
      : replacementUnadmitted && !replacementUnadmitted.executionEnded
        && (replacementUnadmitted.waitState === 'within-deadline' || replacementUnadmitted.waitState === 'timed-out-result-pending')
        ? replacementUnadmitted.agentId
      : !this.inspectTaskStatusQuery ? replacementReceipt?.agentId : undefined;
    if (disposition === 'superseded') {
      if (!replacementHandle) {
        return this.toolFailure('Error: superseded requires replacement_handle from a real new dispatch_task. Record needs-rework when the same teammate should revise its own result.');
      }
      if (!replacementAgentId || replacementHandle === key) {
        return this.toolFailure('Error: superseded replacement_handle must identify a different host-observed dispatch_task. No replacement was inferred from coordinator prose.');
      }
    } else if (replacementHandle) {
      return this.toolFailure('Error: replacement_handle is valid only with superseded.');
    }

    const findingDecisions = rawFindings === undefined || (Array.isArray(rawFindings) && rawFindings.length === 0)
      ? undefined : this.findingDecisions(key, disposition, !!interrupted, rawFindings);
    if (findingDecisions && !findingDecisions.ok) {
      return this.toolFailure(`Error: ${findingDecisions.reason} The ledger was not changed.`);
    }
    // v0.9.106 (field retest, 2026-11-18): accepting a review decides none of its findings. A finding left undecided read
    // "not decided yet" in the request's result while the task read accepted, so an acceptance decides each one first.
    if (!interrupted && isAcceptanceDisposition(disposition) && this.undecidedReviewFindings) {
      const named = findingDecisions?.ok ? findingDecisions.findings.entries.map((entry) => entry.ref) : [];
      const undecided = this.undecidedReviewFindings(key).filter((entry) => !named.some((ref) => sameFindingRef(ref, entry.ref)));
      if (undecided.length) return this.toolFailure(undecidedFindingsRefusal(key, disposition, undecided));
    }

    const agentId = (settled?.agentId ?? interrupted?.agentId ?? persisted?.agentId)!;
    const event: DelegationDispositionEvent = {
      eventId: `disposition-${uuidv4()}`,
      handle: key,
      agentId,
      disposition,
      ...(reason ? { reason } : {}),
      ...(findingDecisions?.ok ? { findings: findingDecisions.findings } : {}),
      ...(disposition === 'superseded' ? { replacementHandle } : {}),
      recordedAt: new Date().toISOString(),
      // The original timeout fact stands: a decision never rewrites the outcome it was made about.
      outcome: settled?.outcome ?? interrupted?.evidenceOutcome ?? persisted?.outcome ?? 'no-evidence',
    };
    // A later disposition replaces an outstanding rework request. In particular, an
    // accepted-after-rework or superseded result must not leave a stale late-reply notice behind.
    if (disposition !== 'needs-rework') {
      this.endPendingRework(key);
      this.reworkHeldAtCap.delete(key);
    }
    settled?.dispositions.push(event);
    this.onDelegationDisposition?.(event);
    if (isAcceptanceDisposition(disposition) || disposition === 'rejected' || disposition === 'superseded'
      || disposition === 'abandoned') this.retireBackgroundReply?.(agentId, key);
    const terminal = terminalTaskDisposition({ value: disposition, replacementHandle });
    if (terminal) this.terminalDispositionByHandle.set(key, terminal);

    if (disposition === 'needs-rework') {
      // The reason asks for the result that will stand next, so a later task is compared with it too.
      const candidate = this.similarTaskCandidates.get(key);
      if (candidate && reason) {
        candidate.latest = reason;
        candidate.lastTurn = this.turnSequence;
      }
      const round = this.countReworkRequest(key);
      if (round > MAX_AUTOMATIC_REWORK_ROUNDS) {
        // Recorded, but deliberately not sent: the person is told and decides, with one click to send it.
        const holdId = this.nextReworkHoldId++;
        this.reworkHeldAtCap.set(key, { holdId, agentId, reason: reason ?? '', revision: this.resultRevisionFor?.(key) });
        this.onReworkHeld?.({ handle: key, holdId, agentId, rounds: round });
        return `Recorded needs-rework for ${key}, but it was NOT sent to ${agentId}: this is rework request ${round} `
          + `since the user last wrote, and automatic rework stops after ${MAX_AUTOMATIC_REWORK_ROUNDS}. The user has `
          + 'been shown a Continue rework button. Tell the user what is still missing and let them decide: continue '
          + 'the rework, or accept the result.';
      }
      this.sendRework(key, agentId, reason ?? '');
      return `Recorded needs-rework for ${key}; the actionable reason was sent to ${agentId}.`;
    }
    if (disposition === 'rejected') {
      // This is a directed, actionable message rather than a status decoration. The worker may be asked to
      // redo the work later, but it receives the reason first (standing rule 15).
      this.bus.send(
        this.selfId,
        agentId,
        'agent.message',
        { instruction: `Coordinator rejected delegation ${key}. Reason: ${reason}\n\nDo not redo work until you receive a new assignment; retain this reason for that rework.` },
        'high',
        key,
      );
      return `Recorded coordinator rejection for ${key}; the reason was sent to ${agentId}. The displayed framework verdict is visibly amended, not rewritten.`;
    }
    if (disposition === 'needs-human') {
      return `Recorded that ${key} requires human intervention: ${reason}. This is not coordinator acceptance and is not enterprise acceptance.`;
    }
    if (disposition === 'deferred') {
      return `Recorded deferred for ${key}: ${reason}. The result remains in the append-only decision history.`;
    }
    if (disposition === 'superseded') {
      return `Recorded ${key} as superseded: ${reason}. Replacement ${replacementHandle} was host-dispatched to ${replacementAgentId}; ${interrupted ? 'the interrupted task remains terminal' : 'the framework verdict is retained for calibration'}.`;
    }
    if (disposition === 'abandoned') {
      return `Recorded interrupted assignment ${key} as abandoned: ${reason}. It remains terminal and will not be woken or resumed.`;
    }
    if (disposition === 'accepted-with-caveat') {
      return `Recorded coordinator acceptance with caveat for ${key}: ${reason}. This is not enterprise/customer acceptance.`;
    }
    if (disposition === 'accepted-after-rework') {
      return `Recorded coordinator acceptance after rework for ${key}. This is not enterprise/customer acceptance.`;
    }
    if (disposition === 'accepted-despite-framework-no-evidence') {
      return `Recorded acceptance despite framework no-evidence for ${key}. The evidence verdict remains unchanged for calibration.`;
    }
    return `Recorded coordinator acceptance for ${key}. This is coordinator-accepted only; it is not enterprise/customer acceptance.`;
  }

  private durableTaskStatus(handle: string): CoordinatorTaskStatus | undefined {
    if (!handle || !this.inspectTaskStatusQuery) return undefined;
    return this.inspectTaskStatusQuery([handle]).find((row) => row.handle === handle && row.lifecycle !== 'unknown');
  }

  /**
   * Why the handle's own attempt has not ended, or undefined when it has. A dispatch of this instance that saw no
   * terminal still owns a running attempt. Without one, a persisted attempt that has no recorded end is asked of the
   * host; one the host cannot place is not taken to have ended.
   */
  private attemptNotEnded(
    handle: string,
    agentId: string | undefined,
    durable: CoordinatorTaskStatus | undefined,
  ): string | undefined {
    const execution = agentId ? this.observedExecution(agentId, handle) : undefined;
    const running = execution && execution.state !== 'not-running'
      ? `task ${handle} is still running (execution state: ${describeExecution(execution)}); its wait may have ended, but its attempt did not`
      : undefined;
    if (this.activeDispatches.has(handle)) {
      return running ?? `task ${handle} is still running as far as this host knows: its wait may have ended, but no end of its attempt was observed`;
    }
    if (durable?.recordedState !== 'active') return undefined;
    if (running) return running;
    return execution
      ? `task ${handle} has no recorded end, and the host has no instance of it`
      : `task ${handle} has no recorded end, and this host cannot see whether it still runs`;
  }

  /** Current in-memory coordinator-session period. A new coordinator tool surface starts a new period. */
  private delegationMetrics(): string {
    // Deliveries and acceptance are counted of the work as it stands. The three calibration lines compare a
    // framework verdict with the coordinator's decision, and a superseded result is such a decision: they keep
    // every settled result.
    const everySettled = [...this.settledDelegations.values()];
    const projection = this.standingWork();
    const settled = everySettled.filter((entry) => !projection.byHandle.get(entry.handle)?.historical);
    const settledCount = settled.length;
    const stateOf = (entry: SettledDelegation) => projection.byHandle.get(entry.handle)?.state;
    const completeDeliveries = settled.filter((entry) => stateOf(entry) === 'complete').length;
    const partialDeliveries = settled.filter((entry) => stateOf(entry) === 'partial').length;
    const completionNotObserved = settled.filter((entry) => entry.evidence?.completionState === 'not-observed').length;
    const changesRefused = settled.filter((entry) => (entry.evidence?.refusedEffects ?? 0) > 0 && stateOf(entry) === 'blocked').length;
    const cancelled = this.cancelledDelegations.size;
    const latest = (entry: SettledDelegation) => entry.dispositions.length > 0
      ? entry.dispositions[entry.dispositions.length - 1]
      : undefined;
    const accepted = settled.filter((entry) => isAcceptanceDisposition(latest(entry)?.disposition)).length;
    const greenThenRejected = everySettled.filter((entry) =>
      entry.outcome === 'verified' && isRejectionDisposition(latest(entry)?.disposition)
    ).length;
    const underCredited = everySettled.filter((entry) =>
      (entry.outcome === 'no-evidence' || entry.outcome === 'timed-out' || entry.outcome === 'replied-not-verified') &&
      isAcceptanceDisposition(latest(entry)?.disposition)
    ).length;
    const acceptedPartial = settled.filter((entry) =>
      stateOf(entry) === 'partial' && isAcceptanceDisposition(latest(entry)?.disposition)
    ).length;
    const humanIntervention = everySettled.filter((entry) =>
      entry.dispositions.some((event) => event.disposition === 'needs-human')
    ).length;
    const closeout = this.closeoutState('session');
    const everyCount = everySettled.length;
    const share = (count: number) => everyCount === 0 ? 'n/a (no settled delegations)' : `${count}/${everyCount} (${((count / everyCount) * 100).toFixed(1)}%)`;
    return [
      '[delegation metrics: current coordinator session]',
      `dispatch attempts: ${this.dispatchAttempts}; dispatched: ${this.dispatchAttempts - this.refusedDispatches.length}; rejected at dispatch: ${this.refusedDispatches.length}.`,
      `delegated tasks settled: ${settledCount}.`,
      `superseded or retried attempts kept as history, not counted as tasks: ${projection.historical.length}.`,
      `complete deliveries: ${completeDeliveries}.`,
      `partial deliveries: ${partialDeliveries}.`,
      `completion state not observed: ${completionNotObserved}.`,
      `deliveries blocked because every file change they asked for was refused: ${changesRefused}.`,
      `delegated tasks cancelled: ${cancelled}. Cancellation is a terminal receipt, not a result or coordinator disposition.`,
      `coordinator-accepted: ${accepted}/${settledCount}.`,
      `accepted partial deliveries: ${acceptedPartial}/${settledCount}.`,
      `green framework verdict then coordinator-rejected: ${share(greenThenRejected)}.`,
      `framework no-evidence/timed-out/replied-not-verified then coordinator-accepted: ${share(underCredited)}.`,
      `explicit human intervention required: ${share(humanIntervention)}.`,
      `settled-but-undisposed: ${closeout.settledButUndisposed}.`,
      `accepted-but-ungated: ${closeout.acceptedButUngated}.`,
      `idle-with-no-live-work: ${closeout.idleWithNoLiveWork}.`,
      'Limit: coordinator-accepted is an agent coordinator decision, NOT enterprise/customer acceptance. A person\'s run verdict, when recorded, remains separate and is never inferred from coordinator acceptance.',
    ].join('\n');
  }

  /**
   * The settled delegations of this coordinator session as the work now stands. A host retry that was handed
   * over makes its earlier attempt history at once, before the retry settles: the link is the proof, not the
   * retry's result.
   */
  private standingWork(): StandingWorkProjection {
    const attempts: StandingWorkAttempt[] = [];
    const linkOf = (handle: string) => {
      const link = this.retryLinks.get(handle);
      return {
        dispatchedAt: this.dispatchedAtByHandle.get(handle) ?? '',
        ...(link ? { retryOfHandle: link.retryOfHandle, retryStage: link.retryStage } : {}),
      };
    };
    for (const entry of this.settledDelegations.values()) {
      const evidence = entry.evidence;
      const declaredCheck = declaredCheckOf(evidence);
      attempts.push({
        handle: entry.handle,
        ...linkOf(entry.handle),
        lifecycle: 'settled',
        ...(evidence ? { completionState: evidence.completionState } : {}),
        dispositions: entry.dispositions,
        ...(evidence?.refusedEffects ? {
          effects: {
            refusedOutstanding: evidence.refusedEffects,
            succeeded: evidence.changedFiles.length > 0 || evidence.unrecordedWrites,
          },
        } : {}),
        ...(declaredCheck ? { declaredCheck } : {}),
      });
    }
    for (const handle of this.retryLinks.keys()) {
      if (this.settledDelegations.has(handle)) continue;
      attempts.push({
        handle,
        ...linkOf(handle),
        lifecycle: this.cancelledDelegations.has(handle) ? 'cancelled' : 'working',
        dispositions: [],
      });
    }
    return projectStandingWork(attempts);
  }

  /**
   * Current report-only coordinator closeout state. It never infers result quality from prose, and it counts the
   * work as it stands: a superseded result and an attempt the host retried are history and owe no decision.
   */
  coordinatorCloseoutState(): CoordinatorCloseoutState {
    return this.closeoutState('assignment');
  }

  /** v0.9.106 (retest R3): the teammate's start was refused for this task; mark it, unless a decision exists. */
  private markNotTaken(handle: string): void {
    const settled = this.settledDelegations.get(handle);
    if (settled && !decisionOnStandingResult(settled)) settled.notTaken = true;
  }

  /**
   * v0.9.106 (retest R3): a task its teammate never took (its start was refused), with no decision recorded, after its
   * refusal was given to the coordinator. There is no result to decide on, and the coordinator knows; counting it
   * as owed made every later reply of the coordinator end with "1 delegation result still needs a decision".
   */
  private refusedStartGiven(entry: SettledDelegation): boolean {
    return entry.notTaken === true && !decisionOnStandingResult(entry)
      && !this.pending.has(entry.handle) && !this.awaiting.has(entry.handle);
  }

  /** `assignment` leaves out results of an assignment already closed; the session's metrics count them all. */
  private closeoutState(scope: 'assignment' | 'session'): CoordinatorCloseoutState {
    const projection = this.standingWork();
    const settled = [...this.settledDelegations.values()].filter((entry) =>
      !projection.byHandle.get(entry.handle)?.historical
      && !this.pmFollowUpClosed(entry.handle)
      && (scope === 'session' || !this.closedAssignmentHandles.has(entry.handle))
      && !this.refusedStartGiven(entry));
    const latest = decisionOnStandingResult;
    const settledButUndisposed = settled.filter((entry) => !latest(entry)).length;
    const recordedDispositionCount = settled.filter((entry) => !!latest(entry)).length;
    const namesById = new Map(this.view.list().map((entry) => [entry.id, entry.name]));
    // v0.9.106 (retest R3): which results still owe a decision, so that the person and the coordinator can act.
    const undisposed = settled.filter((entry) => !latest(entry)).map((entry) => {
      const task = taskLabelOf(this.attemptByHandle.get(entry.handle)?.contract.objective
        ?? this.similarTaskCandidates.get(entry.handle)?.original);
      return { agentName: namesById.get(entry.agentId) ?? entry.agentId, handle: entry.handle, ...(task ? { task } : {}) };
    });
    const latestDispositions = settled.flatMap((entry) => {
      const disposition = latest(entry)?.disposition;
      return disposition ? [{ agentName: namesById.get(entry.agentId) ?? entry.agentId, disposition }] : [];
    });
    const reworkHeldAtCap = [...this.reworkHeldAtCap.entries()].map(([handle, held]) => ({
      agentName: namesById.get(held.agentId) ?? held.agentId,
      rounds: this.reworkRequestsSinceUser.get(handle) ?? MAX_AUTOMATIC_REWORK_ROUNDS + 1,
    }));
    const acceptedButUngated = settled.filter((entry) => {
      const evidence = entry.evidence;
      const acceptedAt = Date.parse(latest(entry)?.recordedAt ?? '');
      const acceptanceCoveredByLaterCheck = this.lastPassingVerificationAt !== undefined &&
        Number.isFinite(acceptedAt) && acceptedAt < this.lastPassingVerificationAt;
      return isAcceptanceDisposition(latest(entry)?.disposition) &&
        !!evidence && (evidence.changedFiles.length > 0 || evidence.unrecordedWrites) &&
        evidence.outcome !== 'no-applicable-sensor' &&
        !evidence.verification.passed && !acceptanceCoveredByLaterCheck;
    }).length;
    const noApplicableSensor = settled.filter((entry) => entry.outcome === 'no-applicable-sensor').length;
    const verificationNotRun = settled.filter((entry) => entry.evidence?.verificationPlanStatus === 'not-run').length;
    const verificationFailed = settled.filter((entry) => entry.outcome === 'verification-failed').length;
    const awaitingHuman = settled.some((entry) => latest(entry)?.disposition === 'needs-human');
    const hasLiveDelegationWork = this.hasLiveDelegationWork();
    const thread = this.currentTurnOrigin()?.correlationId;
    let waitingForAccess = false;
    try { waitingForAccess = !!thread && this.taskResume?.waitingInThread?.(this.selfId, thread) === true; } catch { waitingForAccess = false; }
    let currentRows: readonly CoordinatorTaskStatus[] = [];
    try {
      if (scope === 'assignment' && thread) currentRows = this.inspectTaskStatusQuery?.(undefined, thread) ?? [];
    } catch { /* Without exact durable facts, retain the ordinary fallback. */ }
    const standingRows = currentRows.filter(row => row.disposition?.value !== 'superseded');
    const cancellations = standingRows.filter(row => row.recordedState === 'cancelled' && !row.pmPending
      && !row.disposition && row.cancellationProvenance?.kind === 'coordinator-tool' && row.cancellationProvenance.actorId === this.selfId
      && row.cancellationReason && row.terminalAt && Number.isFinite(Date.parse(row.terminalAt)));
    const coordinatorCancellations = cancellations.length && cancellations.length === standingRows.length ? {
      count: cancellations.length, entries: cancellations.slice(0, 3).map(row => ({
        agentName: namesById.get(row.agentId ?? '') ?? row.agentId ?? row.requestedAgent ?? 'Member',
        coordinatorName: namesById.get(this.selfId) ?? this.selfId, reason: row.cancellationReason!.slice(0, 1000), cancelledAt: row.terminalAt!,
      })),
    } : undefined;
    const idleWithNoLiveWork = settledButUndisposed > 0 && !awaitingHuman && !hasLiveDelegationWork ? 1 : 0;
    return {
      ...(coordinatorCancellations ? { coordinatorCancellations } : {}),
      settledButUndisposed,
      undisposed,
      recordedDispositionCount,
      latestDispositions,
      acceptedButUngated,
      noApplicableSensor,
      verificationNotRun,
      verificationFailed,
      idleWithNoLiveWork,
      hasLiveDelegationWork,
      hasQueuedDelegationContinuation: [...this.readyAsync.values()].some(result =>
        (this.isAsyncWakeQueued?.(result.handle, result.resultRevision) ?? result.wakeQueued) && this.isAsyncResultReady(result.handle)),
      ...(waitingForAccess ? { waitingForAccess } : {}),
      reworkHeldAtCap,
      hasVerificationPath: this.verifyCommand.trim().length > 0,
      assignmentClosed: !!this.assignmentCloseout,
      // A conclusion is owed only once the coordinator actually took work on: a dispatch in this assignment, or
      // work it carries from the last one. A turn that answered from its own knowledge owes nothing, and
      // demanding a closeout there would be ceremony.
      assignmentOpen: this.dispatchAttempts > this.dispatchAttemptsBeforeAssignment || settled.length > 0 || hasLiveDelegationWork || !!coordinatorCancellations,
    };
  }

  private hasLiveDelegationWork(): boolean {
    return [...this.activeDispatches.keys(), ...this.activeReworks.keys()].some(handle => !this.pmFollowUpClosed(handle))
      || this.liveAsyncTaskCount() > 0;
  }

  /** The current launch still owns a delegation or a result that its coordinator has yet to read. */
  hasPendingDelegationWork(): boolean {
    return this.hasLiveDelegationWork() || [...this.readyAsync.keys()].some((handle) => this.isAsyncResultReady(handle));
  }

  /**
   * Observe the terminal response to the rework turn the coordinator already sent.
   *
   * A rework is a new worker turn, but it belongs to the original delegation handle. Store its result in
   * the same pending/ready path as assign_task_async so SessionManager can issue its existing bounded PM
   * wake instead of leaving an idle coordinator unaware of the reply.
   */
  private beginPendingRework(handle: string, agentId: string,
    replyHeader = `[rework reply] ${agentId} replied to the PM's rework request.`): void {
    // A rework asked for after a close brings a result that close did not see: the open assignment owes it.
    this.resultsCoveredByClose.delete(handle);
    this.closedAssignmentHandles.delete(handle);
    const existing = this.activeReworks.get(handle);
    if (existing?.agentId === agentId) {
      existing.outstanding += 1;
      return;
    }
    this.endPendingRework(handle);

    this.onResultReworkStarted?.(handle);

    let resolveResult!: (text: string) => void;
    const task: PendingAsyncTask = {
      ref: agentId,
      promise: new Promise<string>((resolve) => { resolveResult = resolve; }),
    };
    // A settled rework must be delivered through the original handle. `needs-rework` is recorded only
    // after the initial result has reached the PM, so this cannot replace an undelivered initial result.
    this.pending.set(handle, task);
    this.reworkResultHandles.add(handle);
    this.updateLiveDispatch(handle, { agentId, resultState: 'pending' });
    void task.promise.then(
      (text) => this.noteAsyncResultUnlessInterrupted(handle, task, text),
      (reason) => {
        this.noteDelegationFact(handle, delegationFailed('error'));
        this.noteAsyncResultUnlessInterrupted(handle, task, `Error: ${String(reason)}`);
      },
    );

    let offComplete: () => void = () => undefined;
    let offPartial: () => void = () => undefined;
    let offError: () => void = () => undefined;
    const matches = (message: Message) =>
      message.correlationId === handle && message.from === agentId && message.to === this.selfId;
    const complete = (message: Message, isReply: boolean) => {
      const active = this.activeReworks.get(handle);
      if (!active || active.agentId !== agentId || active.seenTerminalMessageIds.has(message.id)) return;
      active.seenTerminalMessageIds.add(message.id);
      active.outstanding = Math.max(0, active.outstanding - 1);
      if (active.outstanding === 0) {
        active.dispose();
        this.activeReworks.delete(handle);
      }
      const reply = typeof message.payload.instruction === 'string' ? message.payload.instruction : '';
      this.noteDelegationFact(handle, isReply ? DELEGATION_SUCCEEDED : delegationFailed('error'));
      // What came back is a new result, and the decisions so far were on the one before it.
      const settled = this.settledDelegations.get(handle);
      if (settled) settled.decisionsBeforeResult = settled.dispositions.length;
      // v0.9.106: a reply is a result of its teammate, which owes a decision whatever the first attempt was.
      if (settled && isReply) delete settled.notTaken;
      resolveResult(isReply
        ? `${replyHeader}\n\n${this.recordReworkEvidence(handle, agentId, reply, message)}${backgroundCommandNote(message.payload.metadata)}\n\n${this.withDispositionPrompt('', handle)}`
        : `Error: ${agentId}'s rework turn ended without a reply. ${reply}`.trim());
    };
    offComplete = this.bus.onType('task.complete', (message) => {
      if (matches(message)) complete(message, true);
    });
    offPartial = this.bus.onType('task.partial', (message) => {
      if (matches(message)) complete(message, true);
    });
    offError = this.bus.onType('system.error', (message) => {
      if (matches(message)) complete(message, false);
    });
    this.activeReworks.set(handle, {
      agentId,
      task,
      outstanding: 1,
      seenTerminalMessageIds: new Set<string>(),
      dispose: () => {
        offComplete();
        offPartial();
        offError();
      },
    });
  }

  /**
   * v0.9.99 (B14): the person pressed Continue rework. Send the request held at the cap for exactly the result
   * revision it was made about, and start this task's count again, as a message from the person would. Nothing is
   * sent when the hold has ended, a newer result revision arrived, or a rework of this task is already running.
   */
  continueHeldRework(handle: string, holdId: number): ReworkContinueOutcome {
    if (this.pmFollowUpBlocked(handle)) return 'decided';
    const held = this.reworkHeldAtCap.get(handle);
    if (!held) return 'decided';
    // An older offer for this task: the newer hold has its own offer and is left as it is.
    if (held.holdId !== holdId) return 'stale';
    this.reworkHeldAtCap.delete(handle);
    if (this.activeReworks.has(handle)) return 'running';
    if (this.resultRevisionFor?.(handle) !== held.revision) return 'stale';
    this.reworkRequestsSinceUser.delete(handle);
    this.countReworkRequest(handle);
    this.sendRework(handle, held.agentId, held.reason);
    return 'sent';
  }

  /**
   * v0.9.100 (field): a rework turn does the task's work too, and what it did is the task's evidence. Without this the
   * record kept the first turn's: a worker that called no tools, was asked again and then wrote the file stayed
   * `no-evidence`, and its coordinator handed real work to a person. The record covers both turns: a file the first turn
   * changed stays changed when the second only replies. Returns the reply as the coordinator is to read it.
   */
  private recordReworkEvidence(handle: string, agentId: string, reply: string, message: Message): string {
    const settled = this.settledDelegations.get(handle);
    if (!this.evidenceEnabled || !settled) return reply;
    const { metadata } = message.payload;
    const turn = delegationEvidenceFromMetadata(metadata);
    const prior = settled.evidence;
    const covered: DelegationTurnEvidence = {
      ...turn,
      hadToolActions: !!turn?.hadToolActions || !!prior?.hadToolActions,
      changedFiles: [...new Set([...(prior?.changedFiles ?? []), ...(turn?.changedFiles ?? [])])],
      unrecordedWrites: !!turn?.unrecordedWrites || !!prior?.unrecordedWrites,
      verification: turn?.verification?.ran ? turn.verification : prior?.verification ?? turn?.verification,
    };
    const classified = classifyDelegationEvidence(reply, covered, prior?.verificationPlan,
      message.type === 'task.partial' ? 'partial' : 'complete', responseOutcomeOf(metadata));
    const record = this.settlementEvidence(classified.outcome, classified, this.attemptByHandle.get(handle), false, 'terminal', reply);
    this.rememberSettledDelegation(handle, agentId, record.outcome, record, true);
    return formatDelegationEvidence(reply, record);
  }

  private sendRework(handle: string, agentId: string, reason: string): void {
    if (this.pmFollowUpBlocked(handle)) return;
    // The directed message below starts real work. Its original dispatch listener has already settled,
    // so keep a narrow listener for the rework response instead of calling this an unsent follow-up.
    this.beginPendingRework(handle, agentId);
    this.bus.send(
      this.selfId,
      agentId,
      'agent.message',
      { instruction: `Coordinator requested rework for delegation ${handle}. Reason: ${reason}\n\nAddress this specific gap and return the corrected result with concrete evidence.`,
        metadata: { delegationRework: true } },
      'high',
      handle,
    );
  }

  /**
   * Count one rework request for `handle` and return its round since the user last wrote. Only a person's
   * message re-arms automatic rework: the host's async-result wake arrives from `unode`, not from `user`.
   */
  private countReworkRequest(handle: string): number {
    const round = (this.reworkRequestsSinceUser.get(handle) ?? 0) + 1;
    this.reworkRequestsSinceUser.set(handle, round);
    if (!this.offUserMessage) {
      this.offUserMessage = this.bus.onType('ask.question', (message) => {
        if (message.from !== 'user' || message.to !== this.selfId) return;
        this.reworkRequestsSinceUser.clear();
        this.reworkHeldAtCap.clear();
        this.offUserMessage?.();
        this.offUserMessage = undefined;
      });
    }
    return round;
  }

  private endPendingRework(handle: string): void {
    const active = this.activeReworks.get(handle);
    if (!active) return;
    active.dispose();
    this.activeReworks.delete(handle);
    if (this.pending.get(handle) === active.task) {
      this.pending.delete(handle);
      this.readyAsync.delete(handle);
      this.reworkResultHandles.delete(handle);
    }
  }

  /**
   * An objective coordinator check discharges acceptances that were already recorded when it passed.
   * The delegation evidence is a receipt and must never be rewritten after the fact.
   */
  noteCoordinatorVerificationPassed(observedAt = Date.now()): void {
    this.lastPassingVerificationAt = Math.max(this.lastPassingVerificationAt ?? 0, observedAt);
  }

  /**
   * v0.9.101 (G3): admission of a retry by resume_ref replaced this coordinator's settled task. The ledger records it from
   * the dispatch receipt; this keeps the tools' own view of that task the same, as a recorded superseded decision does.
   */
  private noteResumedReplacement(handle: string | undefined, replacementHandle: string, reason: string): void {
    // v0.9.101 (H2a): work that waited for access before any dispatch replaces no task.
    if (!handle) return;
    const settled = this.settledDelegations.get(handle);
    if (settled) {
      settled.dispositions.push({ handle, agentId: settled.agentId, disposition: 'superseded', reason, replacementHandle,
        recordedAt: new Date().toISOString(), outcome: settled.outcome });
    }
    this.endPendingRework(handle);
    this.reworkHeldAtCap.delete(handle);
    this.terminalDispositionByHandle.set(handle, { value: 'superseded', replacementHandle });
  }

  /** Refused dispatches are not result dispositions: no worker ran and no settled handle exists. */
  private recordRefusedDispatch(
    ref: string,
    reason: string,
    taskState?: 'no-executor' | 'policy-refused' | 'not-started',
    details: { handle?: string; policyId?: string; refusalReason?: HostToolRefusalReason } = {},
  ): void {
    const dispatchTurn = details.handle ? this.dispatchTurnByHandle.get(details.handle) : this.turnSequence;
    this.noteRefusedDispatch(dispatchTurn ?? this.turnSequence);
    if (details.refusalReason) this.markToolRefused(details.refusalReason);
    else this.markToolFailed();
    const recordedAt = new Date().toISOString();
    this.refusedDispatches.push({ ref, reason, recordedAt, disposition: 'rejected-at-dispatch' });
    // A refusal of a dispatch that was already issued belongs to the turn that issued it, whenever it arrives.
    const origin = (details.handle ? this.dispatchOrigins.get(details.handle) : undefined) ?? this.currentTurnOrigin();
    this.onDelegationRefused?.({
      coordinatorId: this.selfId,
      requestedAgent: ref,
      reason,
      recordedAt,
      ...(taskState ? { taskState } : {}),
      ...(details.handle ? { handle: details.handle } : {}),
      ...(details.policyId ? { policyId: details.policyId } : {}),
      ...originFields(origin),
    });
  }

  /** The coordinator turn that is running now, as the host reports it. Nothing when the host reports none. */
  private currentTurnOrigin(): DispatchTurnOrigin | undefined {
    let origin: DispatchTurnOrigin | undefined;
    try { origin = this.turnOrigin?.(); } catch { origin = undefined; }
    const correlationId = typeof origin?.correlationId === 'string' && origin.correlationId ? origin.correlationId : undefined;
    const turnId = typeof origin?.turnId === 'string' && origin.turnId ? origin.turnId : undefined;
    return correlationId || turnId ? { ...(correlationId ? { correlationId } : {}), ...(turnId ? { turnId } : {}) } : undefined;
  }

  private rememberDispatchOrigin(handle: string, origin = this.currentTurnOrigin()): DispatchTurnOrigin | undefined {
    if (!origin) return undefined;
    this.dispatchOrigins.set(handle, origin);
    while (this.dispatchOrigins.size > DISPATCH_ORIGINS_RETAINED) {
      this.dispatchOrigins.delete(this.dispatchOrigins.keys().next().value!);
    }
    return origin;
  }

  /**
   * `executionEnded` is false only for the wait's own fact, a timeout: the attempt goes on, and the run record must
   * not take the wait's end for the attempt's (v0.9.97).
   */
  private rememberSettledDelegation(
    handle: string,
    agentId: string,
    outcome: DelegationOutcome,
    evidence: DelegationEvidenceRecord | undefined,
    executionEnded: boolean,
  ): DelegationEvidenceRecord {
    this.touchSimilarTaskCandidate(handle);
    // A late completion within its window replaces the wait outcome, retaining its timeout receipt and decisions.
    if (!this.settledDelegations.has(handle)) {
      const observed = evidence ?? noEvidenceRecord(outcome);
      this.settledDelegations.set(handle, { handle, agentId, outcome, evidence: observed, dispositions: [] });
      this.onDelegationEvidence?.({ handle, agentId, outcome, evidence: observed, executionEnded });
    } else if (evidence) {
      const settled = this.settledDelegations.get(handle)!;
      const refreshed: DelegationEvidenceRecord = {
        ...evidence,
        ...(settled.evidence?.receiptSnapshots || evidence.receiptSnapshots
          ? { receiptSnapshots: { ...settled.evidence?.receiptSnapshots, ...evidence.receiptSnapshots } }
          : {}),
      };
      settled.outcome = refreshed.outcome;
      settled.evidence = refreshed;
      this.onDelegationEvidence?.({ handle, agentId: settled.agentId, outcome: settled.outcome, evidence: refreshed, executionEnded });
    }
    return this.settledDelegations.get(handle)!.evidence!;
  }

  /**
   * v0.9.102 (field fix 4): the contract's required outputs this attempt did not write where the contract names them,
   * by the identity a retry's finished work is judged by, and the files it did change. Host facts only: the attempt's
   * contract and the changed files the host recorded. Paths are shown absolute where the host knows their folder.
   */
  /**
   * v0.9.103 (Codex's audit of 04be3005, finding 1): a required output's place is looked at only where `agentId` may write
   * it now, by the host's own authority judgement. Without that judgement nothing is looked at.
   */
  private mayLookAtOutput(agentId: string): MayLookAt {
    return (place) => this.view.contractOutputAccess?.(agentId, place, this.selfId).status === 'writable';
  }

  private requiredOutputGap(
    attempt: TaskAttemptCard,
    changedFiles: readonly string[],
  ): { gap?: RequiredOutputGap; observedOnDisk: Array<{ outputId: string; path: string }> } {
    if (!attempt.contract.outputs?.length) return { observedOnDisk: [] };
    const bases = this.pathBasesFor(attempt.agentId).pathBases;
    const notWritten = requiredOutputsNotWritten(attempt.contract.outputs, changedFiles, bases);
    // v0.9.103 (field smoke of d71485c5): an output no file tool wrote, but created or changed on disk since dispatch.
    const observedOnDisk = notWritten.length === 0 ? [] : outputsObservedOnDisk(
      this.outputMarks.get(attempt.attemptId), notWritten.map((output) => output.outputId), this.mayLookAtOutput(attempt.agentId), this.statOutputPlace);
    const missing = notWritten.filter((output) => !observedOnDisk.some((seen) => seen.outputId === output.outputId));
    if (missing.length === 0) return { observedOnDisk };
    const shown = (file: string, base: string | undefined) => !base || path.isAbsolute(file) ? file : path.resolve(base, file);
    return {
      gap: {
        missing: missing.map((output) => ({ outputId: output.outputId, path: shown(output.path, bases?.contract) })),
        written: [...new Set(changedFiles.map((file) => shown(file, bases?.changes)))],
      },
      observedOnDisk,
    };
  }

  /** Derive W5's structural receipt from the resolver held by the host, not any worker-sent metadata. */
  private settlementEvidence(
    outcome: DelegationOutcome,
    evidence: DelegationEvidenceRecord,
    attempt: TaskAttemptCard | undefined,
    preserveOutcome = false,
    snapshotKind: 'timeout' | 'terminal' | undefined = 'terminal',
    reply = '',
  ): DelegationEvidenceRecord {
    // v0.9.102 (field fix 4): a required output of the contract that this attempt did not write at its contract path is
    // a required check not passed, whatever else passed. Nothing is refused or moved; the result says where the file is.
    const outputs = attempt ? this.requiredOutputGap(attempt, evidence.changedFiles) : undefined;
    if (outputs?.observedOnDisk.length) evidence = { ...evidence, outputsObservedOnDisk: outputs.observedOnDisk };
    const gap = outputs?.gap;
    if (gap) {
      const fails = !preserveOutcome && evidence.completionState === 'complete' && OUTPUT_GAP_FAILS.has(outcome);
      if (fails) outcome = 'verification-failed';
      evidence = withRequiredOutputGap(evidence, gap, fails);
    }
    const summary = attempt ? this.taskInputResolver?.requiredInputReadSummary(attempt.attemptId) : undefined;
    const documentReads = attempt ? this.taskInputResolver?.taskDocumentEvidence(attempt.attemptId, reply) : undefined;
    if (!summary) return evidence;
    const allRequiredReadReceiptsNotObserved = summary.requiredInputCount > 0
      && summary.requiredInputReadNotObservedCount === summary.requiredInputCount;
    const snapshot: RequiredInputReceiptSnapshot = {
      requiredInputCount: summary.requiredInputCount,
      requiredInputReadNotObservedCount: summary.requiredInputReadNotObservedCount,
      observedAt: new Date().toISOString(),
    };
    // v0.9.94: for an admitted review, what closing it recorded. Read from the host's attempt registry here, like
    // the counts above, so a worker's message can neither supply nor hide it.
    const reviewEvidence = attempt ? this.taskInputResolver?.reviewEvidenceForAttempt(attempt.attemptId) : undefined;
    const reviewDocumentDelivery = snapshotKind === 'terminal' && attempt && reviewEvidence?.state === 'citations-checked'
      ? this.taskInputResolver?.reviewDocumentDelivery(attempt.attemptId) : undefined;
    // v0.9.102 (R4): what that review covers is the file as dispatched. A settling review whose file is not that any
    // more says so here, whoever changed it, so its earlier close is never taken for the content there now.
    const reviewTargetChange = attempt
      ? this.taskInputResolver?.reviewTargetChangeAtSettlement(attempt.attemptId, evidence.changedFiles)
      : undefined;
    return {
      ...evidence,
      outcome: preserveOutcome || !allRequiredReadReceiptsNotObserved ? outcome : 'required-input-read-not-observed',
      requiredInputCount: summary.requiredInputCount,
      requiredInputReadNotObservedCount: summary.requiredInputReadNotObservedCount,
      ...(snapshotKind ? { receiptSnapshots: { ...evidence.receiptSnapshots, [snapshotKind]: snapshot } } : {}),
      ...(reviewTargetChange ? { reviewTargetChange } : {}),
      ...(documentReads ? { documentReads } : {}),
      ...(reviewDocumentDelivery ? { reviewDocumentDelivery } : {}),
      ...(reviewEvidence ? { reviewEvidence } : {}),
    };
  }

  private withDispositionPrompt(text: string, handle: string): string {
    return `${text}\n\n[coordinator disposition] Handle: ${handle}. Before ending this turn, record the decision you actually made: accepted, rejected, needs-rework, deferred, accepted-with-caveat, accepted-after-rework, accepted-despite-framework-no-evidence, superseded, or needs-human. Reasons are required for rejected, needs-rework, deferred, accepted-with-caveat, superseded, and needs-human. needs-rework keeps this same teammate; superseded requires a separate, real dispatch_task first and its replacement_handle. If the result says a user-supplied source is missing, report that gap before widening reach; do not web-search for a user-supplied fact before noting it missing. Do not invent a decision merely because this result arrived.`;
  }

  // ─── Private ──────────────────────────────────────────────────────────

  /** Advertised v0.9.61 path: candidate set first, every hard filter second, rotation last. */
  private async assignContract(
    ref: string,
    instruction: string,
    contract: EffectiveTaskContract,
    rawReplacesHandle?: string,
    rawReplacementReason?: string,
    /** v0.9.99: set when a dispatch queued behind overlapping work starts; it keeps the handle the coordinator has. */
    queued?: { handle: string },
    /** v0.9.101 (G3): a retry by resume_ref, holding the ref's reservation. */
    resume?: ResumeBinding,
  ): Promise<string> {
    const predecessor = rawReplacesHandle ?? resume?.reservation.predecessorHandle ?? resume?.reservation.preparationHandle;
    const noExecutor = (reason: string, recovery?: string) => this.noExecutor(ref, reason, recovery, contract);
    if (predecessor && this.pmFollowUpBlocked(predecessor)) return 'The user closed this task’s PM follow-up.';
    if (!queued) this.noteDispatchAttempt();
    const replacement: { ok: true; value?: DispatchReplacement } | { ok: false; error: string } = resume
      ? { ok: true, value: { handle: resume.reservation.predecessorHandle, reason: RESUME_REPLACEMENT_REASON, resume } }
      : this.validateInterruptedReplacement(rawReplacesHandle, rawReplacementReason);
    if (!replacement.ok) {
      return this.toolFailure(replacement.error);
    }
    // A retry by resume_ref keeps its contract's strategy exactly: a coordinator fallback simply replaces nothing.
    if (replacement.value && !replacement.value.resume && contract.executionStrategy !== 'delegate-required') {
      return this.toolFailure('Error: replacing interrupted work requires execution_strategy "delegate-required" so coordinator fallback cannot leave the replacement unrecorded.');
    }
    if (!this.taskInputResolver) {
      return noExecutor('the host input resolver is unavailable; no attempt was created');
    }
    if (contract.executionStrategy === 'coordinator-only') return this.authorizeCoordinatorExecution(contract);
    // A queued dispatch already holds one in-flight place of its own.
    const inFlight = this.liveAsyncTaskCount() - (queued ? 1 : 0);
    if (inFlight >= this.maxParallel) {
      const error = `Error: too many parallel tasks in flight (${inFlight}/${this.maxParallel}). End this turn and retry after one settles.`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    // One read of the roster decides all of what follows: whether anyone can be dispatched to, who the target
    // names, and which teammates a refusal lists.
    const candidateSet = this.contractCandidateSet(ref);
    // Nobody can be dispatched to at all, so no target could have been the right one and there is nothing to
    // correct. A contract that allows the coordinator to do the work gets that at once, by the coordinator's
    // own filters; one that forbids it is refused.
    if (candidateSet.roster.length === 0) {
      if (queued) return noExecutor('there is no teammate to dispatch this queued assignment to');
      return contract.executionStrategy === 'delegate-preferred'
        ? this.authorizeCoordinatorExecution(contract, '[no teammate to dispatch to]')
        : noExecutor('there is no teammate to dispatch to');
    }
    // v0.9.101 (the Owner, 2026-11-07, after the smoke): the access the contract declares is asked for all at once, before
    // the work starts. A required outside output the teammate cannot write yet, and a grant could open, holds it back as an
    // ungranted input does, so the dispatch waits for both and starts once, with everything it declared. Where waiting is
    // not possible (a queued start, a retry by a ref that no waiting preparation holds), the output stays a requirement
    // the work is told about, as before.
    const outputsWait = !queued && (!resume || !!resume.reservation.preparationHandle) && !!this.taskResume?.prepareDispatch;
    const evaluated = candidateSet.candidates.map((candidate) => {
      const failures = this.contractCandidateFailures(contract, candidate, 'dispatch-task', queued?.handle);
      if (!outputsWait || !failures.every((failure) => failure.startsWith('grant-needed:'))) return { candidate, failures };
      return { candidate, failures: [...failures, ...this.grantNeededOutputs(contract, candidate)
        .map((need) => `grant-needed: required output ${need.label} (${need.target}) needs Read + Write`)] };
    });
    const survivors = evaluated.filter((entry) => entry.failures.length === 0).map((entry) => entry.candidate);
    // There are teammates and the target names none of them: invalid input under every strategy. It is not a
    // teammate that failed a filter, so it is no ground for the coordinator to do the work instead. The
    // coordinator is told who can be named, and nobody is chosen for it.
    if (evaluated.length === 0) {
      return noExecutor(`no teammate matches "${ref}"`, this.unmatchedTargetRecovery(candidateSet.roster));
    }
    if (survivors.length === 0) {
      // Every teammate the target names failed a filter, which is what a declared fallback is for. An exact id
      // forbids choosing a different teammate; it does not forbid the fallback the contract declared.
      const reasons = candidateSet.exact
        ? `${evaluated[0].failures.join('; ')}; exact-id target was not substituted`
        : evaluated.map((entry) => `${entry.candidate.id}: ${entry.failures.join('; ')}`).join(' | ');
      // v0.9.99: when the only obstacle is that its files overlap work in flight, the dispatch is queued and starts
      // when that work settles, instead of being refused. A queued dispatch that still cannot start reports why.
      const overlapOnly = !!this.claims && evaluated.every((entry) => entry.failures.length > 0
        && entry.failures.every((failure) => failure.startsWith('file-claim:')));
      if (overlapOnly && !queued && !resume?.onAdmitted) {
        // v0.9.101 (G3, audit R7): a retry by resume_ref is queued like any dispatch. The ref is not held meanwhile: the
        // queued start reserves it again, and spends it only at that start's admission.
        return this.queueOverlappingContract(ref, instruction, contract, rawReplacesHandle, rawReplacementReason, reasons,
          resume ? { ref: resume.reservation.ref, predecessorHandle: resume.reservation.predecessorHandle } : undefined);
      }
      if (queued) return `Error: ${reasons}`;
      // v0.9.101 (H2a): a teammate whose only obstacle is access to required inputs the person has not granted yet can
      // take the work once they do. The dispatch is kept waiting, not refused: Grant access is offered for each input,
      // and the coordinator is told in this request when the dispatch can run. Any other obstacle keeps no-executor.
      const waiting = this.waitForInputAccess(ref, contract, evaluated, resume);
      if (waiting) return waiting;
      // v0.9.100 (field, 4c06a304 T2): the refusal says to choose Grant access, and only a refused file tool offered it,
      // so nothing on screen could be chosen for the folder a task was to write in. Offered only once the dispatch is
      // really refused: another candidate may have been able to take it.
      const scope = contract.effects.writeScope;
      const refusedForScope = evaluated.find((entry) => entry.failures.some((failure) => failure.startsWith('task-scope:')));
      const judgedScope = scope && refusedForScope
        ? this.admissionScope(contract, this.candidateFacts(refusedForScope.candidate, contract), 'dispatch-task') : undefined;
      if (judgedScope && refusedForScope) this.view.offerTaskScopeAccess?.(refusedForScope.candidate.id, judgedScope, this.selfId);
      this.offerOutsideInputs(contract, evaluated.map((entry) => entry.candidate));
      return contract.executionStrategy === 'delegate-preferred'
        ? this.authorizeCoordinatorExecution(contract, `[delegate filters exhausted] ${reasons}`)
        : noExecutor(reasons);
    }
    const target = this.rotateContractCandidates(survivors);
    // v0.9.101 (H2b): a resumed save takes over its kept draft, or is told why not; decided before the card is sent.
    let draftCard = '';
    if (resume?.reservation.draft) {
      const plan = await this.planDraftAdoption(resume, target.id, contract);
      if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
      if (plan?.kind === 'wait' && resume.reservation.preparationHandle && resume.reservation.waitAgain?.(plan.needs)) {
        for (const need of plan.needs) {
          this.view.offerInputAccess?.(need.target, this.selfId, need.access, { agentId: target.id, handle: resume.reservation.preparationHandle });
        }
        return needsAccessResult(resume.reservation.preparationHandle, plan.needs);
      }
      if (plan?.kind === 'limit' && resume.reservation.endForLimit?.([plan.need])) {
        return `Error: task state needs-action. ${plan.text} Task ${resume.reservation.predecessorHandle ?? ''} cannot continue for `
          + `this, and no grant is asked for. Its draft is kept with ${resume.reservation.draft.ref.agentId}, unsaved; nothing waits `
          + 'for access for it. Tell the user what limits it.';
      }
      // v0.9.101 (H2b, audit H2b-1): the source could not be compared now. The ref is not used, the draft is kept with
      // its owner, nothing is said to have changed and no grant is offered: the same dispatch can be tried again later.
      if (plan?.kind === 'unreadable') {
        return `Error: resume_ref ${resume.reservation.ref} was not used: ${plan.need.label} (${plan.need.target}) could not be read `
          + `now, so the kept draft could not be compared with it. Nothing says the source changed, the draft is kept with `
          + `${resume.reservation.draft.ref.agentId}, and no teammate was started. A grant would not help: try the same dispatch_task `
          + 'with this resume_ref again later, or tell the user the source could not be read.';
      }
      if (plan?.kind === 'card') draftCard = plan.text;
    }
    const started = await this.startContractAttempt(target.id, ref, `${instruction}${draftCard}`, contract, replacement.value, undefined, queued?.handle);
    if (this.mcpCallEnded() && !started.ok) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
    if (!started.ok && queued) return `Error: ${started.error}`;
    if (!started.ok) {
      if (started.briefConsentDeclined) {
        const error = contractIncludesWordText(contract)
          ? `Error: ${started.error}` : `Error: coordinator brief dispatch was not approved. ${started.error}`;
        this.recordRefusedDispatch(ref, error, undefined, { refusalReason: 'consent' });
        return error;
      }
      if (started.taskState === 'policy-refused') {
        return this.toolRefusal(`Error: task state policy-refused. ${started.error}`, 'capability');
      }
      // Whatever this teammate had been given (an attempt, its grants, a claim) was ended before
      // startContractAttempt returned, so the coordinator's attempt is never a second one on the contract.
      return contract.executionStrategy === 'delegate-preferred'
        ? this.authorizeCoordinatorExecution(contract, `[delegate filters exhausted] ${started.error}`)
        : noExecutor(started.error);
    }
    this.onRoute?.(`Routed contract ${contract.contractId} "${ref}" -> ${target.id} (${target.reason})`);
    // A replacement already names its relation to the work it replaces; it is not an accidental duplicate.
    const fields = similarTaskFieldsOf(contract);
    const similar = replacement.value ? '' : this.similarTaskNotice(started.handle, target.id, instruction, fields);
    this.rememberSimilarTaskCandidate(started.handle, target.id, instruction, fields);
    const enforcementEpoch = this.enforcementEpoch;
    const compliant = started.promise.then(result => this.mcpCall.run(undefined, () =>
      this.enforcementHeld || this.enforcementEpoch !== enforcementEpoch
        ? result : this.enforceContractCompliance(ref, target.id, instruction, result, contract, started.handle)));
    const task: PendingAsyncTask = { ref: target.id, promise: queued && started.requestedScopeNotEnforced
      ? compliant.then((text) => appendScopeFallbackNote(text, target.id, true)) : compliant };
    this.pending.set(started.handle, task);
    void task.promise.then(
      (text) => this.noteAsyncResultUnlessInterrupted(started.handle, task, text),
      (reason) => {
        this.noteDelegationFact(started.handle, delegationFailed('error'));
        this.noteAsyncResultUnlessInterrupted(started.handle, task, `Error: ${String(reason)}`);
      },
    );
    if (resume?.onAdmitted && !await started.admission) return this.toolFailure('The worker did not admit the replacement.');
    // v0.9.100 (field, 7fc21c4b T2): a scope admitted narrowed said nothing of what it left out, and the coordinator
    // told the user the teammate could read and write what it could not. What was left out is named, and offered.
    const scope = started.requestedScopeNotEnforced ? undefined : contract.effects.writeScope;
    const shortfall = scope ? this.view.taskScopeShortfall?.(target.id, scope, this.selfId) ?? [] : [];
    if (scope && shortfall.length) this.view.offerTaskScopeAccess?.(target.id, scope, this.selfId);
    // v0.9.101 (H1): what was left out stays in the task's need, so a grant made while the task runs reaches it. The
    // shortfall is exactly that pending need: both are what the scope names and the teammate cannot reach yet, and
    // both are empty under a hard limit (its own Folder Access; an untrusted workspace refuses outside entries).
    const narrowed = shortfall.length
      ? `Not granted yet for this task: ${shortfall.join(', ')}. UnodeAi has asked the user for Grant access to each (Read `
        + '+ Write for a folder the task writes in). The teammate does the work that does not need it, and can use each one '
        + 'as soon as it is granted while the task runs; it is not dispatched again for it. Do not tell the user the teammate '
        + 'has this access before it is granted. '
      : '';
    return `Dispatched contract ${contract.contractId} to ${target.id}. Handle: ${started.handle}. ${scopeFallbackNote(target.id, started.requestedScopeNotEnforced)}${narrowed}`
      + this.unwritableOutputs(target.id, contract, shortfall)
      + (replacement.value?.resume && !replacement.value.handle
        ? `The task ${resume?.reservation.preparationHandle ? `"${resume.reservation.preparationHandle}" ` : ''}that waited for access is resumed by this task. `
        : replacement.value?.resume
        ? `Task ${replacement.value.handle} will be recorded as replaced by this task when this worker is admitted. `
        : replacement.value
          ? `Interrupted handle ${replacement.value.handle} will be superseded atomically when this worker is admitted. `
          : '')
      + `${DISPATCHED_END_OF_TURN}${similar}`;
  }

  /**
   * Resume a safety-stopped task without throwing away the worker's conversation.  The original attempt
   * is terminal, so normal admission issues a fresh correlation-bound card; conversation continuity is
   * provided by routing the new turn to the exact same backend session.
   */
  canContinueStoppedTask(handle: string): boolean {
    if (!this.stoppedDelegations.has(handle) || this.continuingStoppedDelegations.has(handle) || this.pmFollowUpBlocked(handle)) return false;
    const status = this.durableTaskStatus(handle);
    const execution = status?.agentId ? this.view.execution?.(status.agentId, handle)?.state : undefined;
    return status?.executionOutcome !== 'unknown' && execution !== 'stop-unconfirmed' && execution !== 'stopping';
  }

  async continueStoppedTask(rawHandle: string, rawFocus?: string, onAdmitted?: (handle: string) => void): Promise<string> {
    if (this.pmFollowUpBlocked(rawHandle.trim())) return 'The user closed this task’s PM follow-up.';
    const handle = rawHandle.trim();
    const recipe = this.stoppedDelegations.get(handle);
    const status = this.durableTaskStatus(handle);
    const execution = status?.agentId ? this.view.execution?.(status.agentId, handle)?.state : undefined;
    if (status?.executionOutcome === 'unknown' || execution === 'stop-unconfirmed' || execution === 'stopping') {
      return this.toolFailure('Check the affected files before retrying. The previous tool outcome or stop is unconfirmed.');
    }
    if (!recipe) {
      if (status?.recordedState === 'settled') {
        return this.toolFailure(`Task ${handle} has ended. Start a new attempt for the work still needed if the task details are available.`);
      }
      return this.toolFailure(`Error: ${handle || 'that handle'} is not a resumable stopped task owned by this coordinator.`);
    }
    if (this.continuingStoppedDelegations.has(handle)) {
      return this.toolFailure(`Error: stopped task ${handle} is already being continued.`);
    }
    const focus = rawFocus?.trim();
    if (focus && focus.length > 2_000) {
      return this.toolFailure('Error: continue_task focus exceeds the 2000-character limit.');
    }
    const coordinator = this.view.list().find((entry) => entry.id === this.selfId);
    const worker = this.view.list().find((entry) => entry.id === recipe.agentId);
    if (!coordinator || coordinator.status === 'stopped' || coordinator.status === 'error' || !worker || isUnavailableStatus(worker.status)) {
      return this.toolFailure(`Error: the original coordinator or worker for stopped task ${handle} is no longer reachable.`);
    }

    this.continuingStoppedDelegations.add(handle);
    const continuationInstruction =
      `[HOST CONTINUATION] Resume the same task from your existing conversation after a ${recipe.reason} stop. `
      + 'Keep the files, evidence, and conclusions you already gathered; do not restart or re-read everything. '
      + 'Finish the remaining work and return the decisive result the original task requested.'
      + (focus ? `\n\nNarrowed remaining focus: ${focus}` : '')
      + `\n\nOriginal task: ${recipe.instruction}`;
    try {
      const started = await this.startContractAttempt(
        recipe.agentId,
        recipe.requestedRef,
        continuationInstruction,
        recipe.contract,
        { handle, reason: 'Continued in the same worker conversation.', continuation: true }, undefined, undefined, handle,
      );
      if (!started.ok) {
        return this.toolFailure(`Error: stopped task ${handle} could not be continued: ${started.error}`);
      }
      // The continuation names its relation to the stopped task, so it gets no notice; a later accidental repeat
      // of the work is compared with it.
      this.rememberSimilarTaskCandidate(started.handle, recipe.agentId, recipe.instruction, similarTaskFieldsOf(recipe.contract), focus);
      const compliant = started.promise.then((result) => this.enforceContractCompliance(
        recipe.requestedRef,
        recipe.agentId,
        continuationInstruction,
        result,
        recipe.contract,
        started.handle,
      ));
      const task: PendingAsyncTask = { ref: recipe.agentId, promise: compliant };
      this.pending.set(started.handle, task);
      void compliant.then(
        (text) => this.noteAsyncResultUnlessInterrupted(started.handle, task, text),
        (reason) => {
          this.noteDelegationFact(started.handle, delegationFailed('error'));
          this.noteAsyncResultUnlessInterrupted(started.handle, task, `Error: ${String(reason)}`);
        },
      );
      if (onAdmitted && !await started.admission) {
        return this.toolFailure('The worker did not admit the continuation.');
      }
      this.stoppedDelegations.delete(handle);
      onAdmitted?.(started.handle);
      return `Continued stopped task ${handle} on the same ${recipe.agentId} conversation. New handle: ${started.handle}. `
        + scopeFallbackNote(recipe.agentId, started.requestedScopeNotEnforced)
        + 'The worker has a fresh safety allowance and newly admitted attempt authority. End this turn; UnodeAi will wake you when it settles.';
    } finally {
      this.continuingStoppedDelegations.delete(handle);
    }
  }

  /**
   * v0.9.101 (G3): dispatch_task with a resume_ref. The retry is compiled from the stored contract of the task the ref
   * names, under a fresh contract id, and goes through ordinary admission to the teammate the coordinator names. A
   * contract sent beside the ref, or a ref the host does not hold valid now, is refused: the ref is not used, nothing is
   * recorded and nobody is started. The ref is spent only when the new attempt is admitted.
   */
  retryAdmittedTask(ref: string, instruction: string, resumeRef: string, onAdmitted: (handle: string) => void): Promise<string> {
    return this.dispatchResumed(ref, instruction, { resume_ref: resumeRef }, onAdmitted);
  }

  private async dispatchResumed(ref: string, instruction: string, args: Record<string, unknown>,
    onAdmitted?: (handle: string) => void): Promise<string> {
    if (args.contract !== undefined) return this.toolFailure(RESUME_REF_WITH_CONTRACT_REFUSAL);
    if (args.replaces_handle !== undefined || args.replacement_reason !== undefined) {
      return this.toolFailure('Error: resume_ref already names the task it replaces; send it without replaces_handle and '
        + 'replacement_reason. The resume_ref was not used, and no task was replaced.');
    }
    const resumeRef = typeof args.resume_ref === 'string' ? args.resume_ref.trim() : '';
    const reserved = resumeRef && this.taskResume
      ? this.taskResume.reserve(resumeRef, this.selfId)
      : { ok: false as const, reason: resumeRef ? 'this host accepts no resume_ref' : 'it is empty' };
    // v0.9.101 (H2b): what the task needs is outside a limit no grant can change: the work ends, and nothing is retried.
    if (!reserved.ok && reserved.limit) {
      return `Error: task state needs-action. resume_ref ${resumeRef} cannot be used: ${reserved.reason}. No grant is asked for, `
        + 'and nothing waits for access for this task any more. No teammate was started. Tell the user what limits it.';
    }
    if (!reserved.ok) {
      return this.toolFailure(`Error: resume_ref ${resumeRef || '(empty)'} cannot be used: ${reserved.reason}. Dispatch the work `
        + 'without resume_ref, with its contract; the earlier task stays as it is. Nothing was recorded, and no teammate was started.');
    }
    const binding: ResumeBinding = { reservation: reserved.reservation, bound: false, onAdmitted };
    try {
      const contract: EffectiveTaskContract = {
        ...structuredClone(reserved.reservation.contract),
        // The compiler's identity form: a stored contract is restored only under it (audit R1b).
        contractId: `contract-${uuidv4()}`,
        compiledAt: new Date().toISOString(),
      };
      const issues = taskReadinessIssues(contract, this.cwd);
      if (issues.length) {
        return this.toolFailure(`Error: the contract of task ${reserved.reservation.predecessorHandle ?? `"${reserved.reservation.preparationHandle}"`} is not ready now, so no teammate `
          + `was started: ${issues.map((issue) => `${issue.code}: ${issue.reason}`).join('; ')}. The resume_ref was not used.`);
      }
      return await this.assignContract(ref, instruction, contract, undefined, undefined, undefined, binding);
    } finally {
      // Not sent to a teammate: refused, held by the coordinator's own fallback, or failed. The ref stays unused.
      if (!binding.bound) reserved.reservation.release();
    }
  }

  private validateInterruptedReplacement(
    rawHandle?: string,
    rawReason?: string,
  ): { ok: true; value?: DispatchReplacement } | { ok: false; error: string } {
    const handle = rawHandle?.trim();
    if (handle && this.pmFollowUpBlocked(handle)) return { ok: false, error: 'The user closed this task’s PM follow-up.' };
    const reason = rawReason?.trim();
    if (!handle && !reason) return { ok: true };
    if (!handle || !reason) {
      return { ok: false, error: 'Error: replaces_handle and replacement_reason must be supplied together.' };
    }
    if (reason.length > 2_000) {
      return { ok: false, error: 'Error: replacement_reason exceeds the 2000-character limit.' };
    }
    const durable = this.inspectTaskStatusQuery?.([handle]).find((row) => row.handle === handle);
    if (!durable || durable.lifecycle !== 'interrupted') {
      return { ok: false, error: `Error: replaces_handle must identify your durable interrupted task; ${handle} is ${durable?.lifecycle ?? 'unknown'}.` };
    }
    if (durable.disposition?.value === 'superseded') {
      return { ok: false, error: `Error: interrupted task ${handle} is already superseded by ${durable.disposition.replacementHandle ?? 'another task'}.` };
    }
    if (durable.disposition?.value === 'abandoned') {
      return { ok: false, error: `Error: interrupted task ${handle} is already abandoned.` };
    }
    return { ok: true, value: { handle, reason } };
  }

  /** Who a target names, and the roster it was looked up in, so that nothing downstream reads the roster again. */
  /**
   * v0.9.111: each contentAsset input that gives `result_ref` (instead of asset_id) is rewritten to the asset that
   * reference names, when this coordinator holds it. A reference in any other text grants nothing.
   */
  private resolveContractResultRefs(contract: unknown): { contract: unknown } | { error: string } {
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return { contract };
    const inputs = (contract as Record<string, unknown>).inputs;
    if (!Array.isArray(inputs) || !inputs.some((input) => !!input && typeof input === 'object' && 'result_ref' in input)) return { contract };
    const sourceIds = this.delegationContentSources.map((source) => source.assetId);
    const resolved: unknown[] = [];
    for (let index = 0; index < inputs.length; index++) {
      const input = inputs[index];
      if (!input || typeof input !== 'object' || !('result_ref' in input)) { resolved.push(input); continue; }
      const { result_ref: ref, ...rest } = input as Record<string, unknown>;
      if (rest.kind !== 'contentAsset') return { error: `contract.inputs[${index}].result_ref is only for a contentAsset input.` };
      if ('asset_id' in rest) return { error: `contract.inputs[${index}] gives asset_id and result_ref; give one of them.` };
      const assetId = typeof ref === 'string' && /^result-[1-9]\d*$/.test(ref)
        ? this.taskInputResolver?.resultRefAsset(ref, this.selfId, sourceIds) : undefined;
      if (!assetId) return { error: `contract.inputs[${index}].result_ref is not a result reference you hold. Use one named in a result you received, or the source's asset_id.` };
      resolved.push({ ...rest, asset_id: assetId });
    }
    return { contract: { ...(contract as Record<string, unknown>), inputs: resolved } };
  }

  private contractCandidateSet(ref: string): { exact: boolean; candidates: TeamRosterEntry[]; roster: TeamRosterEntry[] } {
    const needle = ref.trim();
    const roster = this.delegatableRoster();
    const exact = roster.find((entry) => entry.id === needle);
    if (exact) return { exact: true, candidates: [exact], roster };
    const lower = needle.toLowerCase();
    return {
      exact: false,
      candidates: roster.filter((entry) => entry.role.toLowerCase() === lower || entry.name.toLowerCase() === lower),
      roster,
    };
  }

  private dispatchContentSources(queued?: QueuedDispatch): readonly DelegationContentSource[] {
    return queued?.sources ?? this.delegationContentSources;
  }

  private candidateFacts(entry: TeamRosterEntry, contract?: EffectiveTaskContract, queuedHandle?: string): CandidateContractAgent {
    const sources = this.dispatchContentSources(queuedHandle ? this.queuedDispatches.get(queuedHandle) : undefined);
    const sourceIds = sources.map((source) => source.assetId);
    const ownedIds = (contract?.inputs ?? [])
      .filter((input) => input.kind === 'contentAsset')
      .map((input) => input.assetId)
      .filter((assetId) => this.taskInputResolver?.canDelegateOwnedContentAsset(assetId, this.selfId) === true);
    const authorizedContentAssetIds = [...new Set([...sourceIds, ...ownedIds])];
    return {
      agentId: entry.id,
      ...(entry.workspaceRoot ? { workspaceRoot: entry.workspaceRoot } : {}),
      capabilities: entry.capabilities
        ? { read: entry.capabilities.read, write: entry.capabilities.write, shell: entry.capabilities.shell }
        : undefined,
      taskScope: entry.capabilities?.taskScope,
      verificationSensors: entry.capabilities?.verificationSensors,
      authorizedContentAssetIds,
      attachmentWordViews: Object.fromEntries(sources.flatMap(source =>
        source.kind === 'user-attachment' && source.wordReviewViews?.length ? [[source.assetId, source.wordReviewViews]] : [])),
      liveContentAssetIds: this.taskInputResolver?.liveContentAssetIds(authorizedContentAssetIds) ?? [],
      readyArtifacts: this.taskInputResolver?.readyArtifacts() ?? [],
      ...this.outsideInputFacts(entry, contract),
    };
  }

  /** v0.9.101 (A1): the host's access fact for each outside input, for this candidate, asked now. */
  private outsideInputFacts(entry: TeamRosterEntry, contract?: EffectiveTaskContract): Pick<CandidateContractAgent, 'outsideInputs'> {
    const outside = (contract?.inputs ?? []).flatMap((input) =>
      input.kind === 'workspacePath' && isOutsideContractPath(input.path) ? [input] : []);
    if (outside.length === 0) return {};
    const unavailable: OutsideInputAccess = { status: 'unavailable', detail: 'this host cannot judge access to it' };
    return { outsideInputs: Object.fromEntries(outside.map((input) =>
      [input.inputId, this.view.contractInputAccess?.(entry.id, input.path, this.selfId) ?? unavailable])) };
  }

  /**
   * v0.9.101 (G1): the required outside outputs the dispatched teammate cannot write yet, by the host's fact for its live
   * authority, said as what each is. An output is a requirement: the work is still dispatched, since what can be done
   * without the save goes on, and nothing is granted for it here. One a narrowed scope already named is not named twice.
   */
  private unwritableOutputs(agentId: string, contract: EffectiveTaskContract, named: readonly string[]): string {
    const gaps = (contract.outputs ?? []).flatMap((output) => {
      if (!output.required || !isOutsideContractPath(output.path)
        || named.some((target) => isPathInsideOrEqual(target, output.path))) return [];
      const access: OutsideOutputAccess = this.view.contractOutputAccess?.(agentId, output.path, this.selfId)
        ?? { status: 'unavailable', detail: 'this host cannot judge access to it' };
      const subject = `Required output "${output.outputId}" (${output.path})`;
      switch (access.status) {
        case 'writable':
          return [];
        case 'grant-needed':
          return [`${subject} is outside the workspace, and the teammate may not write it yet (Read is not Write): it can `
            + 'prepare the work, but cannot save it there until the user grants Read + Write for it. '];
        case 'explicit-limit':
          return [`${subject} is outside the teammate's own Folder Access, a limit a grant does not widen: it cannot save `
            + 'it there. Choose a teammate that can write it, or the user can change that Folder Access. '];
        default:
          return [`${subject} is outside the workspace, and the host could not check that the teammate can write it`
            + `${access.detail ? ` (${access.detail})` : ''}. `];
      }
    });
    return gaps.length ? `${gaps.join('')}Tell the user exactly this, and do not tell them the output was saved. ` : '';
  }

  /**
   * v0.9.101 (A1): the scope admission judges for this candidate. An outside input it cannot read is left out of it:
   * that input has its own precise refusal (a missing grant is never reported as a missing path), and a share or device
   * path no grant covers is not probed by the scope's own resolution. The rest of the scope is judged as before.
   */
  private admissionScope(contract: EffectiveTaskContract, facts: CandidateContractAgent, policy: ContractAdmissionPolicy = 'strict'): DelegationTaskScope | undefined {
    const scope = contract.effects.writeScope;
    if (requestedScopeNotEnforced(contract, facts.taskScope, policy)) return undefined;
    if (!scope || !facts.outsideInputs) return scope;
    const unreadable = new Set(contract.inputs.flatMap((input) => input.kind === 'workspacePath'
      && facts.outsideInputs?.[input.inputId] && facts.outsideInputs[input.inputId].status !== 'readable' ? [input.path] : []));
    if (unreadable.size === 0) return scope;
    const folderAccess = scope.folderAccess.filter((entry) => !(entry.permission === 'read' && unreadable.has(entry.path)));
    return folderAccess.length ? { folderAccess } : undefined;
  }

  /**
   * v0.9.101 (A1): a dispatch really refused (no teammate could take it) for a required outside input that a grant
   * would open offers the person Grant access for it, once, as a refused file tool does. A Folder Access limit is not
   * offered: a grant never widens it.
   */
  private offerOutsideInputs(contract: EffectiveTaskContract, candidates: readonly TeamRosterEntry[], handle?: string): void {
    const offered = new Set<string>();
    for (const candidate of candidates) {
      const facts = this.outsideInputFacts(candidate, contract).outsideInputs ?? {};
      for (const input of contract.inputs) {
        if (input.kind !== 'workspacePath' || !input.required || offered.has(input.path)
          || facts[input.inputId]?.status !== 'grant-needed') continue;
        offered.add(input.path);
        this.view.offerInputAccess?.(input.path, this.selfId, 'read', { agentId: candidate.id, ...(handle ? { handle } : {}) });
      }
    }
  }

  private contractCandidateFailures(
    contract: EffectiveTaskContract, entry: TeamRosterEntry, policy: ContractAdmissionPolicy = 'strict', queuedHandle?: string,
  ): string[] {
    const failures: string[] = [];
    if (isUnavailableStatus(entry.status)) failures.push('connection status is error');
    const facts = this.candidateFacts(entry, contract, queuedHandle);
    const preflight = preflightInputGrants(contract, facts, policy);
    failures.push(...preflight.failures.map((failure) => `${failure.filter}: ${failure.reason}`));
    const missingBriefGrant = contract.coordinatorBrief?.basisRefs.find((inputId) =>
      !preflight.decisions.some((decision) => decision.inputId === inputId),
    );
    if (missingBriefGrant) {
      failures.push(`input-grant: coordinator brief cites input "${missingBriefGrant}", which was not granted; grant it or remove the reference`);
    }
    const judgedScope = this.admissionScope(contract, facts, policy);
    if (judgedScope) {
      const scopeFailure = this.view.preflightTaskScope
        ? this.view.preflightTaskScope(entry.id, judgedScope, this.selfId)
        : 'host task-scope preflight is unavailable';
      if (scopeFailure) failures.push(`task-scope: ${scopeFailure}`);
    }
    const claimCheck = this.claims?.check(contract.contractId, contractWriteClaims(contract));
    if (claimCheck && !claimCheck.ok) failures.push(`file-claim: ${(claimCheck.conflicts ?? []).join('; ')}`);
    return failures;
  }

  private rotateContractCandidates(candidates: TeamRosterEntry[]): { id: string; reason: string } {
    const ranked = candidates.map((entry) => ({
      entry,
      busy: (this.busyCount.get(entry.id) ?? 0) > 0 || isBusyStatus(entry.status),
      last: this.lastAssigned.get(entry.id) ?? -1,
    })).sort((a, b) => Number(a.busy) - Number(b.busy) || a.last - b.last);
    const selected = ranked[0];
    return {
      id: selected.entry.id,
      reason: candidates.length === 1
        ? 'only candidate surviving every hard filter'
        : `${selected.busy ? 'least-busy' : 'free'}, least-recently-assigned among ${candidates.length} filtered candidates`,
    };
  }

  /**
   * v0.9.99: a dispatch whose files overlap work in flight waits for that work instead of being refused. The coordinator
   * gets its handle now; the handle counts as in flight (so a closeout still waits for it), and the dispatch runs
   * through the same candidate filters, claims and grants when a claim is released and it no longer overlaps. If it
   * then cannot start, the coordinator receives that as the task's result, with the reason.
   */
  private queueOverlappingContract(
    ref: string,
    instruction: string,
    contract: EffectiveTaskContract,
    rawReplacesHandle: string | undefined,
    rawReplacementReason: string | undefined,
    reasons: string,
    /** v0.9.101 (G3, audit R7): a retry by resume_ref; its ref is reserved again when the queued dispatch starts. */
    resume?: { ref: string; predecessorHandle?: string },
  ): string {
    const claims = this.claims!;
    const handle = uuidv4();
    let settle!: (text: string) => void;
    const placeholder: PendingAsyncTask = { ref, promise: new Promise<string>((resolve) => { settle = resolve; }) };
    this.pending.set(handle, placeholder);
    void placeholder.promise.then((text) => this.noteAsyncResultUnlessInterrupted(handle, placeholder, text));
    const queued: QueuedDispatch = {
      ref, contractId: contract.contractId, placeholder, state: 'queued', stopListening: () => {},
      instruction, contract, queuedAt: new Date().toISOString(), origin: this.currentTurnOrigin(),
      turn: this.turnSequence, sources: [...this.delegationContentSources],
    };
    this.queuedDispatches.set(handle, queued);
    this.mcpCall.getStore()?.dispatched(handle);
    this.pmTaskClosure?.ledger.recordPmPendingTask({ coordinatorId: this.selfId, handle, agentId: ref, instruction, contract,
      ...originFields(queued.origin), stage: 'queued' });
    const needsCoordinator = !!contract.coordinatorBrief || !!resume || contractIncludesWordText(contract);
    const withAuthority = this.view.captureQueuedAuthority?.(this.selfId, handle) ?? (start => start());
    queued.advance = () => {
      if (queued.state !== 'queued' || needsCoordinator && this.enforcementHeld) return;
      if (this.view.isDispatchOwner?.(this.selfId) === false) {
        this.interruptQueuedDispatch(handle, queued);
        return;
      }
      if (this.pmFollowUpBlocked(handle)) return;
      if (this.pending.get(handle) !== placeholder) { queued.stopListening(); return; }
      if (!claims.check(contract.contractId, contractWriteClaims(contract)).ok) return;
      queued.state = 'starting';
      queued.stopListening();
      const epoch = this.enforcementEpoch;
      // Sent, or reported as not started; a cancellation meanwhile keeps the entry and delivers nothing.
      const ended = (detail?: string) => {
        if (queued.state === 'cancelled' || queued.state === 'interrupted') return;
        if (needsCoordinator && epoch !== this.enforcementEpoch && this.pending.get(handle) === placeholder) {
          queued.state = 'queued';
          queued.stopListening = claims.onRelease(queued.advance!);
          queued.advance?.();
          return;
        }
        this.queuedDispatches.delete(handle);
        if (detail !== undefined) {
          this.pmTaskClosure?.ledger.endPmPendingTask(this.selfId, handle, detail);
          if (this.pending.get(handle) === placeholder) settle(`Error: queued contract ${contract.contractId} could not start. ${detail}`);
        }
      };
      const starting = withAuthority(() => this.mcpCall.run(needsCoordinator ? {
        current: () => epoch === this.enforcementEpoch && !this.enforcementHeld && queued.state === 'starting',
        dispatched: () => {},
      } : undefined, () => resume
        ? this.startQueuedResume(ref, instruction, contract, resume.ref, handle)
        : this.assignContract(ref, instruction, contract, rawReplacesHandle, rawReplacementReason, { handle })));
      void starting
        .then((text) => ended(this.pending.get(handle) === placeholder ? text : undefined), (error) => ended(String(error)));
    };
    queued.stopListening = claims.onRelease(queued.advance);
    this.onRoute?.(`Queued contract ${contract.contractId} "${ref}" behind overlapping in-flight work`);
    return `Queued contract ${contract.contractId}: its files overlap work in flight (${reasons}). It starts automatically `
      + `when that work settles. Handle: ${handle}. `
      + (resume?.predecessorHandle ? `When it is admitted, task ${resume.predecessorHandle} is recorded as replaced by it. ` : '')
      + DISPATCHED_END_OF_TURN;
  }

  /**
   * v0.9.101 (G3, audit R7): the start of a retry by resume_ref that was queued behind overlapping work. Its ref is
   * checked again now, as at the call (used, voided by Stop, replaced task, revoked grant), and held only by this start:
   * spent at its admission, released when it is not admitted. Its request was checked when the call queued it.
   */
  private async startQueuedResume(ref: string, instruction: string, contract: EffectiveTaskContract, resumeRef: string, handle: string): Promise<string> {
    const reserved = this.taskResume?.reserve(resumeRef, this.selfId, { queuedStart: true })
      ?? { ok: false as const, reason: 'this host accepts no resume_ref' };
    if (!reserved.ok) return `Error: resume_ref ${resumeRef} cannot be used now: ${reserved.reason}. No task was replaced.`;
    const binding: ResumeBinding = { reservation: reserved.reservation, bound: false };
    try {
      return await this.assignContract(ref, instruction, contract, undefined, undefined, { handle }, binding);
    } finally {
      if (!binding.bound) reserved.reservation.release();
    }
  }

  private async startContractAttempt(
    targetId: string,
    requestedRef: string,
    instruction: string,
    contract: EffectiveTaskContract,
    replacement?: DispatchReplacement,
    retry?: RetryLink,
    /** v0.9.99: the handle a queued dispatch already gave the coordinator. */
    presetHandle?: string,
    followUpHandle?: string,
  ): Promise<{ ok: true; handle: string; promise: Promise<string>; admission: Promise<boolean>; requestedScopeNotEnforced?: true } | { ok: false; error: string; taskState?: 'policy-refused'; briefConsentDeclined?: true }> {
    const parentHandle = followUpHandle ?? replacement?.handle ?? replacement?.resume?.reservation.preparationHandle ?? retry?.retryOfHandle;
    const followUpClosed = () => this.mcpCallEnded() || this.view.isDispatchOwner?.(this.selfId) === false || !!parentHandle && this.pmFollowUpBlocked(parentHandle);
    if (followUpClosed()) return { ok: false, error: 'The user closed this task’s PM follow-up.' };
    let target = this.delegatableRoster().find((entry) => entry.id === targetId);
    if (!target || !this.taskInputResolver) return { ok: false, error: `target ${targetId} is unavailable` };
    const failures = this.contractCandidateFailures(contract, target, 'dispatch-task', presetHandle);
    if (failures.length) return { ok: false, error: failures.join('; ') };
    const approveCoordinatorBriefEgress = this.approveCoordinatorBriefEgress;
    const includesWordText = contractIncludesWordText(contract);
    const needsEgress = contract.coordinatorBrief || includesWordText;
    if (needsEgress && !approveCoordinatorBriefEgress) {
      return {
        ok: false,
        error: includesWordText ? 'The host could not check the destination for this Word text.'
          : 'The host cannot obtain destination-specific consent for the coordinator-authored brief; no attempt was created.',
        briefConsentDeclined: true,
      };
    }
    if (needsEgress) {
      const approval = includesWordText
        ? await approveCoordinatorBriefEgress!(this.selfId, target.id, true)
        : await approveCoordinatorBriefEgress!(this.selfId, target.id);
      if (!approval.allowed) {
        return {
          ok: false,
          error: approval.reason ?? 'The user declined to send the coordinator-authored brief to this destination.',
          briefConsentDeclined: true,
        };
      }
    }
    // v0.9.99: a queued dispatch cancelled while this waited is not started; after the grants, what it took is undone.
    if (this.queuedDispatchCancelled(presetHandle) || followUpClosed()) return { ok: false, error: 'cancelled before it started' };
    // Consent can yield before the attempt starts; recheck the selected member after it.
    if (needsEgress) {
      target = this.delegatableRoster().find((entry) => entry.id === targetId);
      if (!target) return { ok: false, error: `target ${targetId} is unavailable` };
      const currentFailures = this.contractCandidateFailures(contract, target, 'dispatch-task', presetHandle);
      if (currentFailures.length) return { ok: false, error: currentFailures.join('; ') };
    }
    const handle = presetHandle ?? uuidv4();
    const claimed = this.claims?.claim(contract.contractId, target.id, contractWriteClaims(contract), instruction);
    if (claimed && !claimed.ok) return { ok: false, error: `file-claim: ${(claimed.conflicts ?? []).join('; ')}` };
    this.contractClaimByHandle.set(handle, contract.contractId);
    const attempt = await this.taskInputResolver.beginAttempt(
      contract, this.candidateFacts(target, contract, presetHandle), this.selfId, 'dispatch-task',
    );
    if (!attempt.card || this.queuedDispatchCancelled(presetHandle) || followUpClosed()) {
      if (attempt.card) this.taskInputResolver.endAttempt(attempt.card.attemptId, 'cancelled');
      this.claims?.release(contract.contractId);
      this.contractClaimByHandle.delete(handle);
      return { ok: false, error: attempt.card ? 'cancelled before it started' : attempt.error ?? 'input grants could not be issued' };
    }
    const dispatched = this.dispatch(
      target.id, instruction, handle, attempt.card.requestedScopeNotEnforced ? undefined : contract.effects.writeScope, contract.verificationPlan,
      contract.effects.readFiles, contract, attempt.card, requestedRef, replacement, retry,
    );
    if (!dispatched.ok) {
      this.taskInputResolver.endAttempt(attempt.card.attemptId, 'cancelled');
      this.claims?.release(contract.contractId);
      this.contractClaimByHandle.delete(handle);
      return dispatched;
    }
    return { ok: true, handle: dispatched.handle, promise: dispatched.promise, admission: dispatched.admission,
      requestedScopeNotEnforced: attempt.card.requestedScopeNotEnforced };
  }

  private async enforceContractCompliance(
    ref: string,
    targetId: string,
    instruction: string,
    firstResult: string,
    contract: EffectiveTaskContract,
    originHandle = '',
  ): Promise<string> {
    if (originHandle && this.pmFollowUpBlocked(originHandle)) return firstResult;
    const firstEmpty = this.settledEmpty(originHandle, firstResult);
    if (!firstEmpty) return firstResult;
    // Claims are keyed by contractId, and TaskClaimRegistry.check skips an existing claim with that same
    // task ID. This firm retry re-claims the same contractId, so it cannot conflict with its own first
    // attempt. If claim identity is ever narrowed per attempt or handle, releasing the first claim becomes
    // load-bearing again. The retry still acquires a fresh execution lease through startContractAttempt.
    const secondAttempt = await this.startContractAttempt(
      targetId, targetId, this.firmRetry(instruction), contract, undefined, retryLinkTo(originHandle, 'firm-retry'),
    );
    if (!secondAttempt.ok) {
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      return `[BLOCKED: ${ref} returned an empty reply (no text and no tool call), and the attempt-bound retry was not `
        + `admitted: ${secondAttempt.error}${emptyReplyFacts(firstEmpty)}]\n\n${firstResult}`;
    }
    const second = await secondAttempt.promise;
    this.contractClaimByHandle.delete(secondAttempt.handle);
    if (this.mcpCallEnded() || this.enforcementHeld) return second;
    const secondEmpty = this.settledEmpty(secondAttempt.handle, second);
    this.carryDelegationFact(secondAttempt.handle, originHandle);
    if (!secondEmpty) return appendScopeFallbackNote(second, targetId, secondAttempt.requestedScopeNotEnforced);
    const escalation = this.escalate?.(targetId);
    if (!escalation?.switched) {
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      this.recordEmptyDelegationOutcome(ref, targetId, instruction, contract, originHandle);
      return appendScopeFallbackNote(`[BLOCKED: ${ref} returned an empty reply (no text and no tool call) again after a fresh attempt-bound retry, `
        + `and no usable fallback execution exists.${emptyReplyFacts(secondEmpty)}]`, targetId, secondAttempt.requestedScopeNotEnforced);
    }
    this.claims?.release(contract.contractId);
    const thirdAttempt = await this.startContractAttempt(
      targetId, targetId, this.firmRetry(instruction), contract, undefined, retryLinkTo(secondAttempt.handle, 'fallback-model'),
    );
    if (!thirdAttempt.ok) {
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      return appendScopeFallbackNote(`[BLOCKED: ${ref} returned an empty reply (no text and no tool call) again after a fresh attempt-bound retry. `
        + `It was switched to its fallback model ${escalation.to}, but that attempt was not admitted: ${thirdAttempt.error}`
        + `${emptyReplyFacts(secondEmpty)}]`, targetId, secondAttempt.requestedScopeNotEnforced);
    }
    const third = await thirdAttempt.promise;
    this.contractClaimByHandle.delete(thirdAttempt.handle);
    const thirdEmpty = this.settledEmpty(thirdAttempt.handle, third);
    this.carryDelegationFact(thirdAttempt.handle, originHandle);
    if (thirdEmpty) {
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      this.recordEmptyDelegationOutcome(ref, targetId, instruction, contract, originHandle);
      return appendScopeFallbackNote(`[BLOCKED: ${ref} returned an empty reply (no text and no tool call) after a retry and a fallback attempt.`
        + `${emptyReplyFacts(thirdEmpty)}]`, targetId, secondAttempt.requestedScopeNotEnforced || thirdAttempt.requestedScopeNotEnforced);
    }
    return appendScopeFallbackNote(`[Note: switched ${ref} from ${escalation.from} to ${escalation.to} for a new attempt.]\n\n${third}`, targetId, secondAttempt.requestedScopeNotEnforced || thirdAttempt.requestedScopeNotEnforced);
  }

  /** `whyNotDelegated` is the note the coordinator reads first: why this work did not go to a teammate. */
  private async authorizeCoordinatorExecution(contract: EffectiveTaskContract, whyNotDelegated?: string): Promise<string> {
    if (this.coordinatorTaskAttempt
      && this.taskInputResolver?.isAttemptLive(this.coordinatorTaskAttempt.attemptId, this.selfId)) {
      return this.noExecutor(this.selfId, `coordinator already has live contract ${this.coordinatorTaskAttempt.contractId}; finish or cancel it before another coordinator attempt`);
    }
    this.coordinatorTaskAttempt = undefined;
    const coordinator = this.view.list().find((entry) => entry.id === this.selfId);
    if (!coordinator || !this.taskInputResolver) return this.noExecutor(this.selfId, 'coordinator capability facts or input resolver unavailable');
    const failures = this.contractCandidateFailures(contract, coordinator);
    if (failures.length) return this.noExecutor(this.selfId, failures.join('; '));
    const claimed = this.claims?.claim(contract.contractId, coordinator.id, contractWriteClaims(contract), contract.objective);
    if (claimed && !claimed.ok) return this.noExecutor(this.selfId, `file-claim: ${(claimed.conflicts ?? []).join('; ')}`);
    const attempt = await this.taskInputResolver.beginAttempt(contract, this.candidateFacts(coordinator, contract), this.selfId);
    if (!attempt.card || this.mcpCallEnded()) {
      if (attempt.card) this.taskInputResolver.endAttempt(attempt.card.attemptId, 'cancelled');
      this.claims?.release(contract.contractId);
      return attempt.card ? this.toolFailure(ENDED_ATTEMPT_REFUSAL)
        : this.noExecutor(this.selfId, attempt.error ?? 'coordinator input grants could not be issued');
    }
    const admission = this.admitCoordinatorAttempt?.(attempt.card);
    if (admission && !admission.allowed) {
      this.taskInputResolver.endAttempt(attempt.card.attemptId, 'cancelled');
      this.claims?.release(contract.contractId);
      this.recordRefusedDispatch(this.selfId, admission.reason, 'policy-refused', {
        handle: attempt.card.attemptId,
        policyId: admission.policyId,
        refusalReason: 'capability',
      });
      return `Error: task state policy-refused for "${this.selfId}". ${admission.reason}`;
    }
    this.coordinatorTaskAttempt = admission?.code === 'allowed-author-unknown' ? { ...attempt.card, reviewPolicyNotice: admission.reason } : attempt.card;
    return `${whyNotDelegated ? `${whyNotDelegated}\n\n` : ''}`
      + 'Coordinator execution is authorised for this contract only. Every capability, input, scope, claim and sensor gate was re-evaluated.\n\n'
      + formatTaskAttemptCard(this.coordinatorTaskAttempt);
  }

  /**
   * v0.9.101 (H2a): when some teammate's only failures are required inputs it may not read until the person grants
   * access, the dispatch waits instead of being refused. That teammate is chosen as admission chooses one, with that
   * access taken as granted. Grant access is offered for each input, the waiting work is kept with its compiled
   * contract, and the coordinator's result says so. A resumed dispatch that finds its access missing again waits again
   * under its own handle. Undefined: no teammate is held back by missing access alone, and the refusal stands.
   */
  private waitForInputAccess(
    ref: string,
    contract: EffectiveTaskContract,
    evaluated: ReadonlyArray<{ candidate: TeamRosterEntry; failures: readonly string[] }>,
    resume?: ResumeBinding,
  ): string | undefined {
    if (!this.taskResume?.prepareDispatch) return undefined;
    const grantOnly = evaluated.filter((entry) => entry.failures.length > 0
      && entry.failures.every((failure) => failure.startsWith('grant-needed:')));
    if (grantOnly.length === 0) return undefined;
    const selected = this.rotateContractCandidates(grantOnly.map((entry) => entry.candidate));
    const candidate = grantOnly.find((entry) => entry.candidate.id === selected.id)!.candidate;
    const outputs = this.grantNeededOutputs(contract, candidate);
    const needs = [...this.grantNeededInputs(contract, candidate), ...outputs];
    if (needs.length === 0) return undefined;
    // v0.9.101 (the access table): each need is offered for the step that waits for it, once its handle exists, so its
    // rows are that teammate's (R2 §1).
    const offer = (handle?: string) => {
      this.offerOutsideInputs(contract, [candidate], handle);
      for (const need of outputs) this.view.offerInputAccess?.(need.target, this.selfId, need.access, { agentId: candidate.id, ...(handle ? { handle } : {}) });
    };
    // v0.9.101 (H2b): a resumed save or retry of a settled task waits again under its own handle too.
    if (resume?.reservation.preparationHandle) {
      if (!resume.reservation.waitAgain?.(needs)) { offer(); return undefined; }
      offer(resume.reservation.preparationHandle);
      return needsAccessResult(resume.reservation.preparationHandle, needs);
    }
    // A retry of a settled task keeps that task's own ref path; it is not turned into new waiting work.
    if (resume) { offer(); return undefined; }
    const origin = this.currentTurnOrigin();
    if (!origin?.correlationId) { offer(); return undefined; }
    let handle: string | undefined;
    try {
      const ledger = this.pmTaskClosure?.ledger;
      handle = this.taskResume.prepareDispatch({ coordinatorId: this.selfId, correlationId: origin.correlationId, contract,
        candidateId: candidate.id, needs,
        ...(ledger ? { onWithdrawn: (handle, reason) => { ledger.endPmPendingTask(this.selfId, handle, reason); } } : {}),
      });
    } catch { handle = undefined; }
    offer(handle);
    if (!handle) return undefined;
    this.pmTaskClosure?.ledger.recordPmPendingTask({ coordinatorId: this.selfId, handle, agentId: candidate.id,
      instruction: contract.objective, contract, ...originFields(origin), stage: 'access' });
    const text = needsAccessResult(handle, needs);
    const recordedAt = new Date().toISOString();
    this.onDelegationRefused?.({
      coordinatorId: this.selfId,
      requestedAgent: ref,
      reason: text,
      recordedAt,
      taskState: 'needs-access',
      handle,
      awaitingAccess: needs.map((need) => ({ label: need.label, path: need.target, access: need.access, step: 'dispatch' as const })),
      ...originFields(origin),
    });
    this.onRoute?.(`Contract ${contract.contractId} "${ref}" waits for access as ${handle} (${candidate.id})`);
    return text;
  }

  /**
   * v0.9.101 (H2b): a settled task that did not do its work, for access a grant can open. Its request keeps it waiting:
   * for the save of the draft of a required output it holds, kept with every part, or for its retry. The save's next step
   * needs the destination's Read + Write and the Read of each source the draft was digested from. Undefined: nothing of
   * it waits, and the G3 line, if any, applies.
   */
  private settledAccessWait(handle: string, agentId: string): string | undefined {
    const resume = this.taskResume;
    if (!resume?.prepareAtSettlement) return undefined;
    const correlationId = this.dispatchOrigins.get(handle)?.correlationId;
    const input: SettledPreparationInput = { coordinatorId: this.selfId, handle, agentId, ...(correlationId ? { correlationId } : {}) };
    const attempt = this.attemptByHandle.get(handle);
    const held = attempt ? this.heldDraftOf(attempt) : undefined;
    if (held?.limit && resume.endAtSettlementForLimit) {
      return resume.endAtSettlementForLimit({ ...input, draft: held.ref }, held.limit,
        `${held.limit.label} is outside ${agentId}'s Folder Access; a grant cannot change that.`);
    }
    if (held) Object.assign(input, { draft: held.ref, needs: held.needs, alsoRequires: held.requires });
    return resume.prepareAtSettlement(input);
  }

  /** v0.9.101 (H2b): the draft of a required output the attempt's own agent holds, whose final save waits for access. */
  private heldDraftOf(attempt: TaskAttemptCard): { ref: DraftRef; needs: AccessNeed[]; requires: AccessNeed[]; limit?: AccessNeed } | undefined {
    const resolver = this.taskInputResolver;
    const custodian = resolver?.draftCustodianOf(attempt.attemptId);
    if (!resolver || !custodian || custodian.agentId !== attempt.agentId) return undefined;
    const held = custodian.awaitingSave(attempt.attemptId).find((draft) => this.isRequiredOutputOf(attempt.contract, attempt.agentId, draft.target));
    if (!held) return undefined;
    const recorded = held.adoptedDigests ? { digests: held.adoptedDigests, undigested: [] } : resolver.sourceDigestsOf(attempt.attemptId);
    const ref: DraftRef = { agentId: attempt.agentId, attemptId: attempt.attemptId, draftName: held.name, target: held.target,
      ...(held.tool ? { tool: held.tool } : {}),
      ...(held.markdown ? { markdown: true } : {}),
      targetIdentity: physicalPath(held.target), parts: held.parts, blocks: held.blocks, inputDigests: recorded.digests,
      undigested: recorded.undigested };
    const output: AccessNeed = { target: held.target, access: 'readwrite', label: accessNeedLabel(held.target) };
    const reads = recorded.digests.map((digest): AccessNeed => ({ target: digest.physical, access: 'read', label: accessNeedLabel(digest.physical) }));
    const stopped = held.stoppedSource ? reads.find((need) => samePath(need.target, held.stoppedSource!))
      ?? { target: held.stoppedSource, access: 'read' as const, label: accessNeedLabel(held.stoppedSource) } : reads[0];
    const requiredReads = stopped && !reads.some(need => samePath(need.target, stopped.target)) ? [...reads, stopped] : reads;
    if (held.refusedFor === 'source-limit' && stopped) return { ref, needs: [stopped], requires: [output, ...requiredReads], limit: stopped };
    return { ref, needs: held.refusedFor === 'source-access' && stopped ? [stopped] : [output], requires: [output, ...requiredReads] };
  }

  /** v0.9.101 (H2b): whether `target`, as the agent resolved it, is a required output of the contract or inside one. */
  private isRequiredOutputOf(contract: EffectiveTaskContract, agentId: string, target: string): boolean {
    const base = this.pathBasesFor(agentId).pathBases;
    return (contract.outputs ?? []).some((output) => {
      if (!output.required) return false;
      const resolved = path.isAbsolute(output.path) ? path.resolve(output.path) : path.resolve(base?.changes ?? base?.contract ?? '', output.path);
      return output.kind === 'directory' ? isPathInsideOrEqual(resolved, target) : samePath(resolved, target);
    });
  }

  /**
   * v0.9.101 (H2b): whether the resumed task takes over the kept draft, decided before its card is sent; admission makes
   * it so. All of these must hold: the admitted teammate is the draft's owner; it was not stopped or retired; the draft is
   * still held under its key and was not saved; every recorded source digest matches the source as it is now, under the
   * owner's live authority, with a digest recorded for each required file input; and the destination is still where it
   * was. Otherwise the card says why the draft is not used, and the work is redone from the kept contract, except where
   * a grant could still let it be used (the task waits again) or a limit stops it (the work ends).
   */
  private async planDraftAdoption(resume: ResumeBinding, targetId: string, contract: EffectiveTaskContract): Promise<
    { kind: 'card'; text: string } | { kind: 'wait'; needs: AccessNeed[] } | { kind: 'limit'; need: AccessNeed; text: string }
    | { kind: 'unreadable'; need: AccessNeed } | undefined> {
    const draft = resume.reservation.draft;
    if (!draft) return undefined;
    const ref = draft.ref;
    const name = JSON.stringify(ref.draftName);
    const redo = (why: string) => ({ kind: 'card' as const, text: `\n\n[UnodeAi] The earlier draft ${name} of this task was not used: ${why} `
      + 'Prepare the document again from this task\'s contract and save it.' });
    if (targetId !== ref.agentId) return redo(`it belongs to ${ref.agentId}, and this task went to ${targetId}.`);
    const custodian = this.taskInputResolver?.draftCustodianOf(ref.attemptId);
    const standing = custodian?.agentId === ref.agentId ? custodian.standing(ref.attemptId, ref.draftName, ref.tool) : { state: 'retired' as const };
    if (standing.state === 'saved') {
      return { kind: 'card', text: `\n\n[UnodeAi] The earlier draft ${name} of this task was already saved, and nothing is to be written `
        + `again: ${standing.target}. Its receipt:\n${standing.receipt}\nCheck that file and report it; do not write it again.` };
    }
    if (standing.state === 'uncertain') {
      return { kind: 'card', text: `\n\n[UnodeAi] The earlier save of draft ${name} may have written ${standing.target}; its effect is not `
        + 'known, so the draft was not used. Read that file first and report what it holds; do not write it again without checking.' };
    }
    if (standing.state !== 'held' || !custodian) return redo('it is no longer held (its teammate was stopped or restarted, or it was discarded).');
    if (!samePath(physicalPath(ref.target), ref.targetIdentity) || !this.isRequiredOutputOf(contract, ref.agentId, ref.target)) {
      return redo('its destination is no longer where it was when the draft was prepared.');
    }
    if (ref.undigested.length) return redo('it could not be confirmed against its source, because no record of the source it was prepared from was kept.');
    const found = await draft.checkSource();
    if (found.state === 'changed') {
      await custodian.discard(ref.attemptId, ref.draftName, ref.tool);
      return redo('the contract\'s source changed since it was prepared, so the draft was discarded.');
    }
    const digest = found.state === 'unchanged' ? undefined : ref.inputDigests.find((entry) => entry.inputId === found.inputId);
    const source = (physical: string): AccessNeed => ({ target: physical, access: 'read', label: accessNeedLabel(physical) });
    if (found.state === 'grantable') return { kind: 'wait', needs: [source(found.physical || digest?.physical || '')] };
    if (found.state === 'limit') return { kind: 'limit', need: source(found.physical), text: found.text };
    // Within reach but not readable now: no change is known, no grant would help; the draft stays, and nothing starts.
    if (found.state === 'unreadable') return { kind: 'unreadable', need: source(found.physical || digest?.physical || '') };
    resume.adoption = { custodian, draft: ref, checkSource: draft.checkSource };
    return { kind: 'card', text: `\n\n[UnodeAi] The draft ${name} that ${ref.agentId} prepared for this task in its earlier attempt is yours `
      + `now, with every part (${documentDraftPartSummary(ref)}). Do not prepare it again: call ${ref.tool ?? 'write_document'} with draft ${name}, `
      + `final: true and ${ref.markdown ? 'document.markdown set to an empty string' : 'no new ' + (ref.tool === 'write_presentation' ? 'slides' : 'blocks')}, to ${ref.target}. The save checks the destination, your access and the source again when it saves.` };
  }

  /** v0.9.101 (H2a): the required outside inputs this teammate may read once the person grants Read for them. */
  private grantNeededInputs(contract: EffectiveTaskContract, candidate: TeamRosterEntry): AccessNeed[] {
    const facts = this.outsideInputFacts(candidate, contract).outsideInputs ?? {};
    const seen = new Set<string>();
    return contract.inputs.flatMap((input) => {
      if (input.kind !== 'workspacePath' || !input.required || facts[input.inputId]?.status !== 'grant-needed'
        || seen.has(input.path)) return [];
      seen.add(input.path);
      return [{ target: path.resolve(input.path), access: 'read' as const, label: accessNeedLabel(input.path) }];
    });
  }

  /**
   * v0.9.101 (the Owner, 2026-11-07): the required outside outputs this teammate may write once the person grants Read +
   * Write for them, by the host's fact for its live authority. One it can write already, or that only a limit blocks,
   * is not a need.
   */
  private grantNeededOutputs(contract: EffectiveTaskContract, candidate: TeamRosterEntry): AccessNeed[] {
    const seen = new Set<string>();
    return (contract.outputs ?? []).flatMap((output) => {
      if (!output.required || !isOutsideContractPath(output.path) || seen.has(output.path)) return [];
      if (this.view.contractOutputAccess?.(candidate.id, output.path, this.selfId).status !== 'grant-needed') return [];
      seen.add(output.path);
      return [{ target: path.resolve(output.path), access: 'readwrite' as const, label: accessNeedLabel(output.path) }];
    });
  }

  /**
   * `recovery` is for the coordinator only: it is added to what the call returns and is not part of the refusal
   * the host records, which stays the bare fact.
   */
  private noExecutor(ref: string, reason: string, recovery?: string, contract?: EffectiveTaskContract): string {
    const text = `Error: task state no-executor for "${ref}". Unmet conditions: ${reason}. `
      + 'No agent failure was recorded and Solo was not used as a fallback.'
      + unsentReviewNote(contract);
    this.recordRefusedDispatch(ref, text, 'no-executor', { refusalReason: 'capability' });
    return recovery ? `${text}\n${recovery}` : text;
  }

  private releaseDispatchClaim(handle: string): void {
    const claimId = this.contractClaimByHandle.get(handle) ?? handle;
    this.claims?.release(claimId);
    for (const [mappedHandle, mappedClaim] of this.contractClaimByHandle) {
      if (mappedClaim === claimId) this.contractClaimByHandle.delete(mappedHandle);
    }
  }

  private assignWithValidatedScope(ref: string, instruction: string, rawScope: unknown, rawPlan: unknown): Promise<string> {
    const parsed = parseDelegationTaskScope(rawScope);
    if (parsed.error) {
      const error = `Error: invalid task scope. ${parsed.error}`;
      this.recordRefusedDispatch(ref, error);
      return Promise.resolve(error);
    }
    const plan = parseVerificationPlan(rawPlan);
    if (plan.error) {
      const error = `Error: invalid verification plan. ${plan.error}`;
      this.recordRefusedDispatch(ref, error);
      return Promise.resolve(error);
    }
    return this.assignAndAwait(
      ref, instruction, parsed.scope, plan.plan,
      legacyTaskContract(instruction, this.selfId, { writeScope: parsed.scope, verificationPlan: plan.plan }),
    );
  }

  private assignAsyncWithValidatedScope(ref: string, instruction: string, files: string[] | undefined, rawScope: unknown, rawPlan: unknown): string {
    const parsed = parseDelegationTaskScope(rawScope);
    if (parsed.error) {
      const error = `Error: invalid task scope. ${parsed.error}`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    const plan = parseVerificationPlan(rawPlan);
    if (plan.error) {
      const error = `Error: invalid verification plan. ${plan.error}`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    return this.assignAsync(
      ref, instruction, files, parsed.scope, plan.plan,
      legacyTaskContract(instruction, this.selfId, { readFiles: files, writeScope: parsed.scope, verificationPlan: plan.plan }),
    );
  }

  /** The teammates this coordinator can delegate to: everyone except itself AND the standalone Solo
   *  agent. Solo is a no-delegate generalist the USER talks to directly for quick one-offs — it is not
   *  part of crew orchestration, so it never appears in list_agents or resolves as a delegation target. */
  private delegatableRoster() {
    return this.view.list().filter((a) => isDispatchCandidate(a, this.selfId));
  }

  /**
   * What a dispatch that named nobody is told, so that guessing again is not its only way on: the current
   * references, bounded, and the tool that shows the live roster. It names targets and chooses none. The next
   * dispatch goes through the same admission as any other, so this text grants nothing.
   *
   * A coordinator may run on instructions of its own that say to list the team only once, so the lookup is named
   * as the exception to them. `roster` is the one the target was looked up in, and it is never empty here.
   */
  private unmatchedTargetRecovery(roster: readonly TeamRosterEntry[]): string {
    const shown = roster.slice(0, MAX_REFUSAL_REFERENCES)
      .map((entry) => `- ${entry.id} — ${entry.name} (role: ${entry.role})`);
    const more = roster.length - shown.length;
    return [
      `Current teammates (${more > 0 ? `first ${shown.length} of ${roster.length}` : `all ${roster.length}`}), each with its exact id:`,
      ...shown,
      'Nobody was substituted for the target you named. Dispatch again with one exact id copied whole from this list, '
        + 'or call list_agents to read the live roster first. '
        + NO_MATCH_LOOKUP_EXCEPTION,
    ].join('\n');
  }

  /** A compact "here's who you can delegate to" line for error recovery (e.g. when a model calls a
   *  delegation tool with an empty/unknown target — list the real roles so it can retry correctly). */
  private rosterHint(): string {
    const roster = this.delegatableRoster();
    if (roster.length === 0) { return 'You have no teammates to delegate to — make the change yourself.'; }
    const roles = [...new Set(roster.map((a) => a.role))].join(', ');
    return `Specify which teammate by role (one of: ${roles}) or id, then call dispatch_task again.`;
  }

  private listAgents(): string {
    const roster = this.delegatableRoster();
    if (roster.length === 0) {
      return 'You have no teammates yet. Ask the user to add agents to the team.';
    }
    // Intentionally DO NOT surface a "stopped"/"idle" status per agent: coordinators read that as
    // "unavailable" and refuse to delegate (they loop list_agents instead). Every teammate is
    // assignable — a stopped one starts automatically when you assign to it. Status is the runtime's
    // job, not the PM's.
    // The name is rendered because `resolveTarget` accepts one — its comment said "the PM sees both in
     // list_agents", and for a long time that was simply untrue: this line emitted the id and the role and
     // nothing else. A resolver that matches on a fact the model was never shown is a resolver nobody can use.
    const lines = roster.map((a) => `- ${a.id} — ${a.name} (role: ${a.role}`
      + `${a.specialty ? `; specialty: ${a.specialty}` : ''}`
      + `${describeSkills(a.skills)}${capabilityFacts(a)})`).join('\n');
    const inFlight = this.liveAsyncTaskDescriptions();
    const retained = inFlight.length > 0
      ? `\n\nStill in flight — do NOT re-dispatch this work yet:\n${inFlight.map((item) => `- ${item}`).join('\n')}\n` +
        'End this turn; a settled result opens a later PM turn automatically. collect_ready_tasks can inspect only results that are already ready.'
      : '';
    return `Your teammates — dispatch work to any of them with dispatch_task. You do NOT ` +
      `need to wait, "check the team", or have them "running" first: a teammate starts automatically when ` +
      `you dispatch a task to it. **Match the work to the specialty, not to whoever is first in the list** — ` +
      `several teammates share role "custom" and are told apart only by their name and specialty. Target by ` +
      `id or by name, then end your turn.\n${lines}${retained}`;
  }

  /** Pending entries include settled results retained for delivery; only the others are still using capacity. */
  private liveAsyncTaskCount(): number {
    let count = [...this.awaiting.keys()].filter(handle => !this.pmFollowUpClosed(handle)).length;
    for (const handle of this.pending.keys()) {
      if (!this.readyAsync.has(handle) && !this.pmFollowUpClosed(handle)) {
        count++;
      }
    }
    return count;
  }

  /** The coordinator needs an explicit view of retained late work before deciding to split or re-dispatch. */
  private liveAsyncTaskDescriptions(): string[] {
    const entries: string[] = [];
    for (const [handle, task] of this.pending) {
      if (!this.readyAsync.has(handle)) {
        entries.push(`${task.ref} (handle ${handle})`);
      }
    }
    for (const [handle, task] of this.awaiting) {
      entries.push(`${task.ref} (handle ${handle}; await_tasks is collecting it)`);
    }
    return entries;
  }

  /**
   * Resolve a delegation target from an id OR a role. Exact id always wins — explicit targeting is
   * never reinterpreted. For a ROLE that matches several teammates, SPREAD the work instead of always
   * picking the first match (the bug where a PM with two "senior-dev"s delegated both tasks to one):
   *   - prefer a teammate this coordinator isn't already running a task on, and that looks idle
   *     (catches parallel assign_task_async fan-out), then
   *   - among equals, prefer the least-recently-assigned / never-assigned one
   *     (round-robins sequential assign_task calls across same-role teammates).
   * Falls back to the extension's own resolver for names/aliases the roster lookup didn't catch.
   */
  private resolveTarget(ref: string): { id: string; reason: string } | undefined {
    const needle = ref.trim();
    if (!needle) { return undefined; }
    const roster = this.delegatableRoster();
    const byId = roster.find((a) => a.id === needle);
    if (byId) { return { id: byId.id, reason: 'pinned by exact id' }; }
    // Match by role OR display name (case-insensitive) — the PM sees both in list_agents and may use
    // either. Whichever matches several teammates, spread the work across them.
    const lc = needle.toLowerCase();
    const candidates = roster.filter((a) => a.role.toLowerCase() === lc || a.name.toLowerCase() === lc);
    if (candidates.length > 0) {
      // Router — hard filter: only an ERRORED teammate is "don't route here". A 'stopped' teammate is NOT
      // unavailable — it just hasn't started and auto-starts when assigned, so it's a FREE target. (If ALL
      // matches are errored, fall back to them so the task still resolves and the audit notes it.)
      const usable = candidates.filter((a) => !isUnavailableStatus(a.status));
      const pool = usable.length > 0 ? usable : candidates;
      // Rank: FREE (idle or stopped — not running a task and not loaded by this PM) before BUSY (running),
      // then least-recently-assigned (round-robin). So a busy agent is skipped for a free one; if every
      // candidate is busy, the least-loaded/least-recent gets it and the task simply queues (delay expected).
      const ranked = pool
        .map((a) => ({
          id: a.id,
          busy: (this.busyCount.get(a.id) ?? 0) > 0 || isBusyStatus(a.status),
          last: this.lastAssigned.get(a.id) ?? -1,
        }))
        .sort((x, y) => Number(x.busy) - Number(y.busy) || x.last - y.last);
      const pick = ranked[0];
      // Auditable "why this teammate" string (Router explainability).
      const reason = candidates.length === 1
        ? `only '${needle}' on the team`
        : `'${needle}': ${pick.busy ? 'least-busy (all candidates busy — will queue)' : 'free'}, ` +
          `least-recently-assigned (1 of ${pool.length}${usable.length === 0 ? ', all currently errored' : ''})`;
      return { id: pick.id, reason };
    }
    const resolved = this.view.resolve(needle);
    if (!resolved) { return undefined; }
    // The standalone Solo agent is never a delegation target — even if a coordinator names it by exact
    // id/alias, it is the user's direct quick-task option, not part of crew orchestration.
    if (this.view.list().some((a) => a.id === resolved.id && a.role === 'solo')) { return undefined; }
    return { id: resolved.id, reason: 'resolved by name/alias' };
  }

  /** Capabilities come only from the versioned declaration; task prose is never interpreted here. */
  private delegationCapabilityMismatch(agentId: string, contract: EffectiveTaskContract): string | undefined {
    const target = this.delegatableRoster().find((entry) => entry.id === agentId);
    const capabilities = target?.capabilities;
    const required = contract.requiredCapabilities.capabilities;
    if (required.length === 0) return undefined; // Explicit compatibility declaration, never an inference.
    if (!target || !capabilities) return `host has no capability facts for required set: ${required.join(', ')}`;
    const missing = required.filter((capability) => !capabilities[capability]);
    if (missing.length === 0) {
      return undefined;
    }
    const families = capabilities.toolFamilies.length > 0 ? capabilities.toolFamilies.join(', ') : 'none';
    const capabilityLabels: Record<string, string> = {
      read: 'Read files',
      search: 'Search files',
      write: 'Write files',
      shell: 'Run commands',
      execute: 'Run commands',
      delegate: 'Delegate tasks',
      message: 'Send messages',
      network: 'Use network access',
    };
    const grants = missing.map((capability) => capabilityLabels[capability] ?? `Grant ${capability}`);
    return `${target.name} lacks declared capability ${missing.join(', ')} (tool families: ${families}). `
      + `Open ${target.name} in Agent Builder and select a Skill whose resulting permissions include ${grants.join(' and ')}.`;
  }

  /** A declared verification plan is a precondition for dispatch, not a wish we discover is impossible
   * after a worker has spent a turn. The roster supplies host-derived sensor reachability for production
   * agents; older standalone TeamTools hosts without those facts keep their legacy behaviour. */
  private delegationVerificationPlanMismatch(agentId: string, plan: VerificationPlan | undefined): string | undefined {
    if (!plan || plan.sensors.length === 0) {
      return undefined;
    }
    const target = this.delegatableRoster().find((entry) => entry.id === agentId);
    const capabilities = target?.capabilities;
    if (!target || !capabilities) {
      return undefined;
    }
    const reachable = new Set(capabilities.verificationSensors ?? []);
    const unavailable = plan.sensors.filter((sensor) => !reachable.has(sensor));
    if (unavailable.length === 0) {
      return undefined;
    }
    const available = capabilities.verificationSensors?.length
      ? capabilities.verificationSensors.join(', ')
      : 'none';
    return `${target.name} cannot satisfy verification sensor${unavailable.length === 1 ? '' : 's'} ` +
      `${unavailable.map((sensor) => `"${sensor}"`).join(', ')} on this connection ` +
      `(available through this target: ${available}).`;
  }

  /** A scope is a host-enforced ceiling, not advice. Reject before task.assign rather than asking a
   * native CLI to pretend it can shrink a fixed session boundary. */
  private delegationScopeMismatch(agentId: string, scope: DelegationTaskScope | undefined): string | undefined {
    if (!scope) return undefined;
    const target = this.delegatableRoster().find((entry) => entry.id === agentId);
    if (target?.capabilities?.taskScope === 'per-turn') return undefined;
    const compatible = this.delegatableRoster()
      .filter((entry) => entry.capabilities?.taskScope === 'per-turn')
      .map(({ id, name }) => ({ id, name }));
    const targetName = target?.name ?? agentId;
    const capability = target?.capabilities?.taskScope ?? 'unavailable';
    return 'task-scoped dispatch refused before assignment. ' +
      `Reason: ${targetName} has taskScope=${capability}, not per-turn. ` +
      `Compatible candidates: ${JSON.stringify(compatible)}. ` +
      'Assignment not started: contract.effects.write_scope cannot be enforced per turn. If a per-turn boundary is not required, remove only contract.effects.write_scope and dispatch again. If required, select a member with task scope: per-turn. Existing permissions and Folder Access still apply. ' +
      'The named teammate was not substituted and the requested scope was not dropped.';
  }

  /**
   * v0.9.106: the coordinator's decisions on named findings, checked against the ledger. A reference the host cannot
   * resolve, an action that does not fit this decision, or a missing reason refuses the whole call, with what to fix.
   */
  private findingDecisions(handle: string, disposition: CoordinatorDisposition, interrupted: boolean, raw: unknown):
    { ok: true; findings: FindingDispositionsV1 } | { ok: false; reason: string } {
    if (interrupted) return { ok: false, reason: 'interrupted work has no result, so it takes no finding decisions.' };
    if (!Array.isArray(raw) || raw.length > MAX_FINDING_DISPOSITIONS) {
      return { ok: false, reason: `findings must be an array of at most ${MAX_FINDING_DISPOSITIONS} entries.` };
    }
    if (!this.resolveFindingRefs) return { ok: false, reason: 'finding references are not available in this session.' };
    const texts: string[] = [];
    const parsed: Array<{ action: FindingAction; reason?: string }> = [];
    for (const [index, entry] of raw.entries()) {
      const at = `findings entry ${index + 1}`;
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : undefined;
      if (!record || typeof record.finding !== 'string' || !parseFindingRefText(record.finding)) {
        return { ok: false, reason: `${at}: finding must be written as "<reviewHandle>#F<n>", as the review's result numbers it.` };
      }
      const action = record.action as FindingAction;
      if (!(FINDING_ACTIONS as readonly unknown[]).includes(action)) {
        return { ok: false, reason: `${at}: action must be one of ${FINDING_ACTIONS.join(', ')}.` };
      }
      const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
      if (FINDING_REASON_REQUIRED.has(action) && !reason) return { ok: false, reason: `${at}: ${action} needs a reason.` };
      if ([...reason].length > FINDING_REASON_MAX_CHARACTERS) {
        return { ok: false, reason: `${at}: the reason is over ${FINDING_REASON_MAX_CHARACTERS} characters.` };
      }
      if (action === 'fix-requested' && disposition !== 'needs-rework') {
        return { ok: false, reason: `${at}: fix-requested is recorded with needs-rework on the task that will make the fix.` };
      }
      if (texts.includes(record.finding.trim())) return { ok: false, reason: `${at}: ${record.finding.trim()} is named twice.` };
      texts.push(record.finding.trim());
      parsed.push({ action, ...(reason ? { reason } : {}) });
    }
    const resolved = this.resolveFindingRefs(handle, texts);
    if (!resolved.ok) return resolved;
    const entries = resolved.refs.map((resolvedRef, index) => ({ ref: resolvedRef.ref, ...parsed[index] }));
    for (const [index, resolvedRef] of resolved.refs.entries()) {
      if (parsed[index].action === 'fixing-myself' && (resolvedRef.reviewHandle !== handle || !resolvedRef.hasTarget)) {
        return { ok: false, reason: `findings entry ${index + 1}: fixing-myself is recorded on the review's own handle `
          + `(${resolvedRef.reviewHandle}), for a review of a workspace file.` };
      }
    }
    return { ok: true, findings: { schemaVersion: 1, entries } };
  }

  /**
   * v0.9.106: resolve `review.recheck` and `fixes` against the ledger, within one request, and return the compiled
   * contract with the host's answer on it (`recheckOf`, `fixesOf`), or the refusal reason.
   */
  private resolveContractFindings(contract: EffectiveTaskContract): { contract: EffectiveTaskContract } | { error: string } {
    const recheck = contract.review?.recheck ?? [];
    const fixes = contract.fixes ?? [];
    if (!recheck.length && !fixes.length) return { contract };
    if (!this.resolveFindingRefs) return { error: 'Finding references are not available in this session.' };
    const texts = [...recheck, ...fixes];
    const anchor = parseFindingRefText(texts[0])!.handle;
    const resolved = this.resolveFindingRefs(anchor, texts);
    if (!resolved.ok) return { error: resolved.reason };
    const recheckOf = resolved.refs.slice(0, recheck.length).map((entry) => entry.ref);
    const fixesOf = resolved.refs.slice(recheck.length).map((entry) => entry.ref);
    return { contract: Object.freeze({
      ...contract,
      ...(contract.review && recheckOf.length ? { review: { ...contract.review, recheckOf } } : {}),
      ...(fixesOf.length ? { fixesOf } : {}),
    }) };
  }

  /** v0.9.106: the numbered findings of the admitted review this attempt settles, read while it is live. */
  private reviewReportAtSettlement(attempt: TaskAttemptCard | undefined, record: DelegationEvidenceRecord): ReviewReportCapture | undefined {
    const capture = attempt ? this.taskInputResolver?.reviewReportForAttempt(attempt.attemptId) : undefined;
    if (!capture) return undefined;
    if (record.reviewTargetChange) {
      capture.review.targetChangedAtSettlement = { changedByTeammate: record.reviewTargetChange.changedByTeammate };
    }
    return capture;
  }

  /** v0.9.106: the findings that travel with this handle's retained result, taken once. */
  private takeReviewReport(handle: string): { reviewReport?: ReviewReportCapture } {
    const reviewReport = this.reviewReportsByHandle.get(handle);
    this.reviewReportsByHandle.delete(handle);
    return reviewReport ? { reviewReport } : {};
  }

  /** Record that a task is now running on a teammate (for role-spread). */
  private markBusy(agentId: string): void {
    this.lastAssigned.set(agentId, this.dispatchSeq++);
    this.busyCount.set(agentId, (this.busyCount.get(agentId) ?? 0) + 1);
  }

  /** Record that a task on a teammate finished (for role-spread). */
  private markFree(agentId: string): void {
    const left = (this.busyCount.get(agentId) ?? 1) - 1;
    if (left <= 0) { this.busyCount.delete(agentId); } else { this.busyCount.set(agentId, left); }
  }

  /**
   * Layer 2 — verification gate. Runs the user-configured verify command over the whole project.
   * This is the only reliable detector of cross-file semantic breakage (the compiler/tests), so
   * the PM runs it after implementation and feeds failures back as fix tasks.
   */
  private async runChecks(): Promise<string> {
    if (this.runVerification) {
      const check = await this.runVerification();
      if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
      if (check.kind === 'passed') {
        this.noteCoordinatorVerificationPassed();
        return `[checks passed] \`${check.command}\` exited 0.\n${check.output}`.trimEnd();
      }
      if (check.kind === 'not-run') {
        return this.toolRefusal(`Completion checks not run (${check.reason}): ${check.detail} No implementation fix was requested.`,
          check.reason === 'approval-required' ? 'consent' : 'capability');
      }
      if (check.kind === 'outcome-unknown') {
        this.markToolFailed('mixed-external', 'outcome_unknown');
        return `[checks outcome unknown] \`${check.command}\`: no observable completion. Do not report passed or failed, or start another check while stopping is unconfirmed.\n${check.output}`;
      }
      this.markToolFailed('mixed-external');
      return `[checks FAILED] \`${check.command}\` (${check.reason}).\n${check.output}`;
    }
    if (!this.verifyCommand.trim()) {
      return this.toolFailure('No verification command configured. Ask the user to set "unode.verifyCommand" to the project\'s own check script (for example "npm test" or "npm run build").');
    }
    if (!this.cwd) {
      return this.toolFailure('Open a workspace folder before running checks; no process was started.');
    }
    // Prepare the declared direct shell FIRST: it is the identity the gate and any approval see, and the same
    // preparation runs the command. It is never resolved again after approval.
    const prepared = this.prepareCommand();
    if (!prepared.ok) {
      return this.toolRefusal(`Verification command not run: ${prepared.message}`, 'shell-compatibility');
    }
    const gate = await gateShellCommand({
      command: this.verifyCommand,
      roots: this.cwd,
      cwd: this.cwd,
      source: 'config',
      shell: prepared.shell,
      environment: prepared.environment,
      commandPolicy: this.commandPolicy,
      requestApproval: this.requestApproval,
      onConfigOutsideRoot: this.onConfigOutsideRoot,
      onCommandDisabled: this.onCommandBlocked,
    });
    if (!gate.ok) {
      if (gate.kind === 'approval') {
        return this.toolRefusal(`${gate.message} Ask them how to proceed, or delegate the checks to a teammate.`, 'consent', gate.userNote);
      }
      if (gate.kind === 'safety') return this.toolRefusal(`Verification command not run: ${gate.message}`, 'safety-limit');
      // Surface to the user too — otherwise the block is silent (only the LLM sees this string). B2.
      if (!this.commandPolicy || this.commandPolicy.approvalMode !== 'none') this.onCommandBlocked?.(gate.reason ?? 'command execution is disabled');
      return this.toolRefusal(
        `Verification command blocked by unode.commandApproval: ${gate.reason ?? gate.message}`,
        gate.kind === 'outside-unattended'
          ? 'scope'
          : gate.kind === 'shell-compatibility' ? 'shell-compatibility' : 'capability',
      );
    }
    if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
    const result = await prepared.execute(this.verifyCommand, { cwd: this.cwd, timeoutMs: RUN_CHECKS_TIMEOUT_MS,
      maxOutputChars: RUN_CHECKS_MAX_OUTPUT, beforeEffect: gate.revalidate });
    if (result.status === 'not-started') {
      if (result.reason === 'effect-changed' || result.reason === 'policy-changed') return this.toolRefusal(
        `Verification command not run: ${result.output}`,
        result.reason === 'effect-changed' ? 'safety-limit' : 'capability');
      return result.reason === 'environment-changed'
        ? this.toolRefusal(`Verification command not run: ${result.output} Run the checks again.`, 'shell-compatibility')
        : this.toolFailure(`Verification command not run: ${result.output}`);
    }
    if (result.status === 'outcome-unknown') {
      // Never verification evidence: the checks' outcome is not known.
      this.markToolFailed('mixed-external', 'outcome_unknown');
      return `[checks outcome unknown] \`${this.verifyCommand}\`: ${result.note ?? 'no exit code was observed.'} This is not a verification result; do not report the checks as passed or failed.\n\n${result.capture?.renderWithin(RUN_CHECKS_MAX_OUTPUT) ?? result.output}`.trimEnd();
    }
    if (result.status === 'timed-out') {
      this.markToolFailed('mixed-external');
      return `[checks FAILED] \`${this.verifyCommand}\` timed out after ${RUN_CHECKS_TIMEOUT_MS / 1000}s and its process tree was stopped. Ensure the command exits (not a watch mode) and doesn't wait for input.\n\n${result.output}`.trimEnd();
    }
    const { code, output } = result;
    const tail = output;
    const diagnostic = posixCommandDiagnostic(process.platform, code, output);
    if (diagnostic) {
      this.markToolFailed('mixed-external', diagnostic.kind);
      return `[checks MISCONFIGURED] \`${this.verifyCommand}\`: ${diagnostic.message} This is not a code defect. Do NOT delegate a fix. Report to the user that ` +
        `\`unode.verifyCommand\` needs to point at this project's real runnable test/build script (or be cleared).\n\n${tail}`;
    }
    if (code !== 0 && isMisconfiguredCheckOutput(output)) {
      // The command couldn't even run (wrong tool for this project / not installed / missing script) — this
      // is NOT a code failure. Tell the PM to stop, not to delegate a phantom fix.
      this.markToolFailed('mixed-external');
      return `[checks MISCONFIGURED] \`${this.verifyCommand}\` could not run in this project — this is a wrong or ` +
        `missing verify command, NOT a code defect. Do NOT delegate a fix. Report to the user that ` +
        `\`unode.verifyCommand\` needs to point at this project's real test/build script (or be cleared).\n\n${tail}`;
    }
    if (code === 0) {
      this.noteCoordinatorVerificationPassed();
      return `[checks passed] \`${this.verifyCommand}\` exited 0.\n${tail}`.trimEnd();
    }
    this.markToolFailed('mixed-external');
    // Only the sentence shows the code as a person reads it; every decision above was made on the raw code.
    const shownCode = code === null ? code : displayProcessExitCode(code, process.platform);
    return `[checks FAILED] \`${this.verifyCommand}\` exited ${shownCode}. These errors often mean one teammate's change broke a file another teammate depends on — assign a fix to the right teammate, then run_checks again.\n\n${tail}`;
  }

  /**
   * Blocking delegation: dispatch and wait for the one result, with agent-robustness enforcement when
   * a teammate hands back nothing usable (empty / "no output" — the classic weak-model refusal):
   *   L2 — force one firm retry on the same model.
   *   L3 — if still nothing, escalate the teammate to its fallback model and try once more.
   *   If there's no fallback (or the fallback also returns nothing), return a clear "this teammate's
   *   model is refusing; it needs a new/working model" message — which flows back to the PM (the agent
   *   talking to the user) as the assign_task result, so the user gets told.
   * Conservative: only truly-empty output triggers any of this, so a reviewer's legitimate short
   * verdict (or an explicit error) is never second-guessed.
   */
  private async assignAndAwait(
    ref: string,
    instruction: string,
    scope: DelegationTaskScope | undefined,
    verificationPlan: VerificationPlan | undefined,
    contract: EffectiveTaskContract,
  ): Promise<string> {
    this.noteDispatchAttempt();
    // Resolve once (role → concrete teammate) so we can audit the choice, then dispatch by the exact
    // id (retries inside enforceCompliance stay on that same teammate).
    const target = this.resolveTarget(ref);
    if (!target) {
      const error = `Error: no teammate "${ref}". ${this.rosterHint()}`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    if (target.id === this.selfId) {
      const error = 'Error: you cannot assign a task to yourself.';
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    // The one in-turn wait: this call holds its result for the coordinator, so it arms the wait timer (G5).
    const first = this.dispatch(target.id, instruction, undefined, scope, verificationPlan, undefined, contract,
      undefined, undefined, undefined, undefined, true);
    if (!first.ok) {
      this.recordRefusedDispatch(ref, first.error);
      return first.error;
    }
    this.onRoute?.(`Routed "${ref}" → ${target.id} (${target.reason})`); // only after the dispatch is real
    const fields = similarTaskFieldsOf(undefined, undefined, scope);
    const similar = this.similarTaskNotice(first.handle, target.id, instruction, fields);
    this.rememberSimilarTaskCandidate(first.handle, target.id, instruction, fields);
    const firstResult = await first.promise;
    const result = this.mcpCallEnded() ? firstResult
      : await this.enforceCompliance(ref, target.id, instruction, firstResult, scope, verificationPlan, undefined, contract, first.handle);
    // This runs inside the assign_task invocation, so the settlement recorded in a callback marks this call.
    this.markDelegationOutcome(aggregateDelegationFacts([this.takeDelegationFact(first.handle)]));
    // A blocking timeout delivers the wait outcome, not the worker's still-pending result. Marking the
    // result delivered here would hide the pending late result inspect_task_status must expose.
    if (this.liveDispatchStateByHandle.get(first.handle)?.waitState === 'settled-on-time') {
      this.onAsyncResultRetained?.({ handle: first.handle, ref: target.id, text: result, ...this.takeReviewReport(first.handle) });
      const revision = this.resultRevisionFor?.(first.handle);
      if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
      await this.prepareAsyncResultDelivery?.(first.handle, typeof revision === 'number' ? revision : undefined);
      if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
      if (this.claimAsyncResult?.(first.handle, 'blocking-tool', revision) === false) return 'This result is no longer available for collection.';
      this.updateLiveDispatch(first.handle, { resultState: 'delivered' });
      if (this.claimAsyncResult) this.onAsyncResultDelivered?.(first.handle, 'blocking-tool', revision, true);
      else this.onAsyncResultDelivered?.(first.handle, 'blocking-tool', revision);
    }
    return `${result}${similar}`;
  }

  /**
   * Shared agent-robustness ladder for a delegated result, used by BOTH the blocking (assign_task)
   * and async (assign_task_async/await_tasks) paths: a teammate whose reply was empty gets
   *   L2 — one firm retry on the same model, then
   *   L3 — escalation to its fallback model and one more try,
   * else a factual "its model returned empty replies; change its model" message. Each retry is an ordinary
   * dispatch, so it passes compaction, permission, scope, claim, input-grant and spend checks again. `firstResult`
   * is the awaited result of the initial dispatch; `targetId` is the resolved teammate id (for escalation).
   */
  private async enforceCompliance(
    ref: string,
    targetId: string,
    instruction: string,
    firstResult: string,
    scope?: DelegationTaskScope,
    verificationPlan?: VerificationPlan,
    files?: string[],
    contract: EffectiveTaskContract = legacyTaskContract(instruction, this.selfId),
    originHandle = '',
  ): Promise<string> {
    const firstEmpty = this.settledEmpty(originHandle, firstResult);
    if (!firstEmpty) { return firstResult; }
    // Retry the SAME teammate (by exact id), never re-resolve the role — under role-spread a role ref
    // would round-robin the retry onto a different teammate.
    const retry = this.dispatch(
      targetId, this.firmRetry(instruction), undefined, scope, verificationPlan, files, contract,
      undefined, undefined, undefined, retryLinkTo(originHandle, 'firm-retry'), true,
    );
    if (!retry.ok) {
      // The retry never started: say why, and keep the first reply's evidence for the coordinator.
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      return `[BLOCKED: ${ref} returned an empty reply (no text and no tool call), and the host retry was not dispatched: `
        + `${retry.error}${emptyReplyFacts(firstEmpty)}]\n\n${firstResult}`;
    }
    return this.escalateIfStillEmpty(ref, targetId, instruction, retry, scope, verificationPlan, files, contract, originHandle);
  }

  /** Shared firm-retry instruction wrapper used by L2/L3: the observed fact, then the task. */
  private firmRetry(instruction: string): string {
    return (
      `[host retry] Your previous reply to this task was empty: no text and no tool call reached the host. ` +
      `Carry out the task now with your tools and return the result.\n\nTask: ${instruction}`
    );
  }

  /**
   * v0.9.90 §7: whether a settled dispatch ended as an empty reply. The worker's typed outcome decides, so a tool-only
   * turn, an error, a stop, a refusal or an approval is never retried as empty; only a record from before typed
   * outcomes falls back to reading its text.
   */
  private settledEmpty(handle: string, result: string): EmptyDelivery | undefined {
    const typed = this.dispatchResponseOutcomes.get(handle);
    this.dispatchResponseOutcomes.delete(handle);
    if (typed) return typed.kind === 'empty-reply' ? { attempts: typed.attempts } : undefined;
    return returnedNothing(result) ? {} : undefined;
  }

  /** Remember a settling dispatch's typed outcome until its empty-reply check reads it. */
  private noteDispatchOutcome(handle: string, metadata: unknown): void {
    const outcome = responseOutcomeOf(metadata);
    if (outcome) this.dispatchResponseOutcomes.set(handle, outcome);
  }

  /** L3: after a firm retry, if the teammate's reply is STILL empty, escalate to its fallback model and
   *  try once more; otherwise report the empty replies and that a working model is needed. */
  private async escalateIfStillEmpty(
    ref: string,
    targetId: string,
    instruction: string,
    retry: { promise: Promise<string>; handle: string },
    scope?: DelegationTaskScope,
    verificationPlan?: VerificationPlan,
    files?: string[],
    contract: EffectiveTaskContract = legacyTaskContract(instruction, this.selfId),
    originHandle = '',
  ): Promise<string> {
    const second = await retry.promise;
    if (this.mcpCallEnded() || this.enforcementHeld) return second;
    const secondEmpty = this.settledEmpty(retry.handle, second);
    this.carryDelegationFact(retry.handle, originHandle);
    if (!secondEmpty) { return second; }

    const esc = this.escalate?.(targetId);
    if (esc?.switched) {
      const third = this.dispatch(
        targetId, this.firmRetry(instruction), undefined, scope, verificationPlan, files, contract,
        undefined, undefined, undefined, retryLinkTo(retry.handle, 'fallback-model'), true,
      );
      if (!third.ok) {
        // The model was switched but no request went out: the fallback model never replied at all.
        this.noteDelegationFact(originHandle, delegationFailed('error'));
        this.recordEmptyDelegationOutcome(ref, targetId, instruction, contract, originHandle);
        return `[BLOCKED: ${ref} returned an empty reply (no text and no tool call) again after a firm retry. It was ` +
          `switched to its fallback model ${esc.to}, but that attempt was not dispatched: ${third.error}` +
          `${emptyReplyFacts(secondEmpty)}]`;
      }
      const out = await third.promise;
      const thirdEmpty = this.settledEmpty(third.handle, out);
      this.carryDelegationFact(third.handle, originHandle);
      if (!thirdEmpty) {
        return `[Note: ${ref} returned empty replies on ${esc.from}; switched it to its fallback model ${esc.to} and retried.]\n\n${out}`;
      }
      this.noteDelegationFact(originHandle, delegationFailed('error'));
      this.recordEmptyDelegationOutcome(ref, targetId, instruction, contract, originHandle);
      return `[BLOCKED: ${ref} returned an empty reply (no text and no tool call) even after switching to its fallback ` +
        `model (${esc.to}). Tell the user that ${ref}'s models returned empty replies to this task — Edit the agent ` +
        `and change its model — then retry.${emptyReplyFacts(thirdEmpty)}]`;
    }

    const why = esc?.reason === 'already-on-fallback'
      ? 'and it is already on its fallback model'
      : 'and no fallback model is configured for it';
    this.noteDelegationFact(originHandle, delegationFailed('error'));
    this.recordEmptyDelegationOutcome(ref, targetId, instruction, contract, originHandle);
    return `[BLOCKED: ${ref} returned an empty reply (no text and no tool call) again after a firm retry, ${why}. ` +
      `Tell the user that ${ref}'s model returned empty replies to this task — Edit the agent to change its model ` +
      `(and optionally set a fallback model) — then retry.${emptyReplyFacts(secondEmpty)}]`;
  }

  /**
   * Keep the original dispatch recipe solely on the host. A visible card receives only this opaque id
   * plus one bounded action kind; it cannot select a teammate, invent a command, or reconstruct a task.
   */
  private recordEmptyDelegationOutcome(
    requestedRef: string,
    agentId: string,
    instruction: string,
    contract: EffectiveTaskContract,
    correlationId: string,
  ): void {
    const outcomeId = `delegate-empty-${uuidv4()}`;
    this.emptyDelegationOutcomes.set(outcomeId, { outcomeId, agentId, requestedRef, instruction, contract });
    this.onDelegationEmptyOutcome?.({
      outcomeId,
      agentId,
      sessionId: this.selfId,
      correlationId,
      retry: () => this.retryEmptyDelegationOutcome(outcomeId),
    });
  }

  /**
   * A repair retry is a fresh contract admission, never a revival of a settled delivery. The cached
   * promise is the per-outcome idempotence guard for duplicate/concurrent webview clicks.
   */
  private retryEmptyDelegationOutcome(outcomeId: string): Promise<boolean> {
    const recipe = this.emptyDelegationOutcomes.get(outcomeId);
    if (!recipe) return Promise.resolve(false);
    if (recipe.retry) return recipe.retry;
    recipe.retry = (async () => {
      // The outcome belongs to this coordinator session. A card that survived roster/session teardown may
      // describe history, but it must not start new worker work with no coordinator able to receive it.
      const coordinator = this.view.list().find((entry) => entry.id === this.selfId);
      if (!coordinator || coordinator.status === 'stopped' || coordinator.status === 'error') return false;
      const started = await this.startContractAttempt(
        recipe.agentId,
        recipe.requestedRef,
        recipe.instruction,
        recipe.contract,
      );
      if (!started.ok) return false;
      const compliant = started.promise.then((result) =>
        this.enforceContractCompliance(recipe.requestedRef, recipe.agentId, recipe.instruction, result, recipe.contract, started.handle))
        .then((text) => appendScopeFallbackNote(text, recipe.agentId, started.requestedScopeNotEnforced));
      const task: PendingAsyncTask = { ref: recipe.agentId, promise: compliant };
      this.pending.set(started.handle, task);
      void compliant.then(
        (text) => this.noteAsyncResultUnlessInterrupted(started.handle, task, text),
        (reason) => {
          this.noteDelegationFact(started.handle, delegationFailed('error'));
          this.noteAsyncResultUnlessInterrupted(started.handle, task, `Error: ${String(reason)}`);
        },
      );
      this.onRoute?.(`Retried empty delegation ${outcomeId} for ${recipe.agentId} through fresh contract admission.`);
      return true;
    })();
    return recipe.retry;
  }

  /**
   * Non-blocking delegation (Option B): dispatch and return a handle immediately. The teammate runs
   * concurrently; collect its result later with await_tasks. Independent, non-overlapping work only —
   * cross-file collisions are still caught by the FileCoordinator (re-read & retry) and run_checks.
   */
  private assignAsync(
    ref: string,
    instruction: string,
    files: string[] | undefined,
    scope: DelegationTaskScope | undefined,
    verificationPlan: VerificationPlan | undefined,
    contract: EffectiveTaskContract,
  ): string {
    this.noteDispatchAttempt();
    // A settled result stays in `pending` until the coordinator collects or receives it, but it is no
    // longer running work. Counting it against the dispatch cap stranded stopped/failed delegates in a
    // slot until a model happened to call await_tasks. Only live promises consume the cap.
    const inFlight = this.liveAsyncTaskCount();
    if (inFlight >= this.maxParallel) {
      const error = `Error: too many parallel tasks in flight (${inFlight}/${this.maxParallel}). End this turn; dispatch again after a result settles. collect_ready_tasks never waits.`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    const target = this.resolveTarget(ref);
    if (!target) {
      const error = `Error: no teammate "${ref}". ${this.rosterHint()}`;
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    if (target.id === this.selfId) {
      const error = 'Error: you cannot assign a task to yourself.';
      this.recordRefusedDispatch(ref, error);
      return error;
    }
    // Option B step 2: claim the declared files BEFORE dispatching so two parallel tasks never own
    // overlapping files. The handle doubles as the claim id (released when the task is collected).
    const handle = uuidv4();
    if (this.claims && files && files.length > 0) {
      const verdict = this.claims.claim(handle, target.id, files, instruction);
      if (!verdict.ok) {
        const error = `Error: file conflict — this dispatch was not sent. ${(verdict.conflicts ?? []).join('; ')}. ` +
          'Re-partition ownership with the architect, or await the named in-flight task before re-dispatching.';
        this.recordRefusedDispatch(ref, error);
        return error;
      }
    }
    // Dispatch to the exact resolved id (not the role ref) so the file claim above and the actual
    // target can't diverge under role-spread, and so each parallel fan-out keeps its own teammate.
    const d = this.dispatch(target.id, instruction, handle, scope, verificationPlan, files, contract,
      undefined, undefined, undefined, undefined, true);
    if (!d.ok) {
      this.releaseDispatchClaim(handle);
      this.recordRefusedDispatch(ref, d.error);
      return d.error;
    }
    // Audit only once the task is actually dispatched (after the file-claim gate), so a conflict-rejected
    // delegation never produces a false "Routed …" line — auditability is the whole point of Router v1.
    this.onRoute?.(`Routed "${ref}" → ${target.id} (${target.reason}) [async]`);
    const fields = similarTaskFieldsOf(undefined, files, scope);
    const similar = this.similarTaskNotice(d.handle, d.ref, instruction, fields);
    this.rememberSimilarTaskCandidate(d.handle, d.ref, instruction, fields);
    // Wrap with the same empty-retry + fallback-escalation ladder as the blocking path, so an async
    // teammate that returns nothing is retried/escalated too — not silently collected empty by
    // await_tasks. The file claim is released by awaitTasks AFTER this wrapped promise settles, so
    // retries hold their claim until the final result (no leak).
    const compliant = d.promise.then((r) => this.enforceCompliance(ref, d.ref, instruction, r, scope, verificationPlan, files, contract, d.handle));
    const task: PendingAsyncTask = { ref: d.ref, promise: compliant };
    this.pending.set(d.handle, task);
    // Observe settlement without consuming it. await_tasks atomically moves an entry to `awaiting`
    // before waiting, so its result can never also reach the host auto-wake path.
    void compliant.then(
      (text) => this.noteAsyncResultUnlessInterrupted(d.handle, task, text),
      (reason) => {
        this.noteDelegationFact(d.handle, delegationFailed('error'));
        this.noteAsyncResultUnlessInterrupted(d.handle, task, `Error: ${String(reason)}`);
      },
    );
    const base = `Dispatched to ${d.ref}. Handle: ${d.handle}. End this turn; UnodeAi opens a later PM turn when the result settles. collect_ready_tasks only inspects results that are already ready.`;
    // Conflict protection is opt-in: with no declared files this task isn't claim-guarded against
    // overlapping parallel work. Nudge the PM so it either declares files or serializes.
    const warn = !files || files.length === 0
      ? ' WARNING: no files declared — this task is NOT protected against file conflicts with other parallel tasks. Pass `files`, or dispatch dependent work only after its prerequisite has settled.'
      : '';
    return base + warn + similar;
  }

  /**
   * Return only results already settled at the moment this tool runs.  It atomically consumes those
   * entries, so the normal auto-wake cannot later deliver the same result.  Crucially, it never awaits
   * a worker promise: a coordinator remains reachable while every requested handle is still pending.
   */
  private inspectTaskStatus(handles?: string[]): string {
    this.retireIneligibleReadyResults();
    if (!this.inspectTaskStatusQuery) {
      return this.toolFailure('Error: durable task-status inspection is not configured for this coordinator.');
    }
    const durableRows = [...this.inspectTaskStatusQuery(handles)];
    const orderedHandles = handles?.length
      ? handles
      : [...new Set([...durableRows.map((row) => row.handle), ...this.liveDispatchStateByHandle.keys(), ...this.queuedDispatches.keys()])];
    const durableByHandle = new Map(durableRows.map((row) => [row.handle, row]));
    const rows = orderedHandles.map((handle) => this.projectLiveTaskStatus(
      durableByHandle.get(handle) ?? { handle, lifecycle: 'unknown' },
    ));
    if (rows.length === 0) {
      return 'No durable delegation records were observed for this coordinator.';
    }
    return rows.map((row) => {
      const queued = (row.lifecycle !== 'unknown' && row.pmPending !== 'queued') || this.liveDispatchStateByHandle.has(row.handle)
        ? undefined
        : this.queuedDispatches.get(row.handle);
      if (queued && (row.lifecycle === 'unknown' || row.lifecycle === 'not-started')) {
        return this.queuedTaskStatusLines(row.handle, queued).join('\n');
      }
      const closure = row.pmClosure?.state !== 'failed' ? row.pmClosure : undefined;
      const liveStateUnavailable = !closure && row.waitState === 'live-state-unavailable';
      const interrupted = row.lifecycle === 'interrupted';
      const neverStarted = row.interruption?.notStarted === true || (row.lifecycle === 'cancelled' && row.pmPending === 'queued');
      // v0.9.103 (field smoke of d71485c5, item 8): a dispatch its teammate has not taken up yet (waiting behind the
      // teammate's other work) is recorded at its admission; until then the ledger's unknown row must not hide it.
      const unadmitted = row.lifecycle === 'unknown' ? this.liveDispatchStateByHandle.get(row.handle) : undefined;
      const lines = [
        row.lifecycle === 'unknown' && !unadmitted
          ? `handle ${row.handle} · state: unknown`
          : `handle ${row.handle} · ${row.requestedAgent || row.agentId || 'agent'}`,
        (closure && row.lifecycle !== 'settled'
          ? closure.state === 'requested' ? 'state: cancellation requested by the user' : 'state: cancelled by the user'
          : unadmitted
          ? unadmittedStateLine(unadmitted, row.execution, row.agentId ?? unadmitted.agentId)
          : interrupted
          ? `state: interrupted${neverStarted ? ' before it started' : ''} (${row.interruption?.reason ?? 'worker continuity lost'})`
          : liveStateUnavailable
          ? `state: interrupted (durable lifecycle: ${row.lifecycle}; no live assignment in this host)`
          : row.lifecycle === 'not-started' && row.pmPending
          ? row.pmPending === 'access' ? 'state: waiting for access (no worker started)' : 'state: queued (no worker started)'
          : `state: ${row.lifecycle}`) + (row.delivery
          ? ` · delivery: ${row.delivery.state}${row.delivery.via ? ` via ${row.delivery.via}` : ''}${row.delivery.observedAt ? ` at ${row.delivery.observedAt}` : ''}`
          : ''),
        // v0.9.97: this handle's own execution, then the teammate's agent-wide activity, worded apart. The
        // teammate's status used to be shown as this handle's "worker state", so an old handle read as running
        // while the same teammate ran a later turn.
        `execution state: ${neverStarted ? 'never started'
          : interrupted && row.execution?.state !== 'stop-unconfirmed' && row.execution?.state !== 'stopped'
            ? row.interruption?.work?.execution === 'observed-end' ? 'ended without a result' : 'unconfirmed'
            : describeExecution(row.execution)}`,
        `teammate activity: ${describeTeammateActivity(row)}`,
        `wait state: ${row.waitState ?? 'not-started'}`,
        `result state: ${row.resultState ?? 'none'}`,
        `read receipt state: ${row.readReceiptState ?? 'not-applicable'}`,
      ];
      if (row.nativeSubagent) lines.push(describeNativeSubagent(row.nativeSubagent, Date.now()));
      for (const check of row.toolChecks ?? []) lines.push(`Tool check ${check.correlation}\n${formatClaudeToolCheck(check)}`);
      if (row.pmClosure?.followUpClosed) lines.push('PM follow-up closed by the user.');
      if (closure?.state === 'unconfirmed' || closure?.stopReceipt?.outcome === 'unconfirmed'
        || closure?.followUpClosed && closure.stop === 'unconfirmed') lines.push('Stop is unverified.');
      if (row.timedOutAt) lines.push(`timed out at: ${row.timedOutAt}`);
      if (row.interruption && !closure) {
        if (!neverStarted) lines.push(`last observed activity: ${row.interruption.lastObservedAt}`);
        lines.push(`interruption detected: ${row.interruption.detectedAt}`);
        if (!neverStarted) lines.push(...describeInterruptedWork(row.interruption.work));
      }
      if (row.runId) lines.push(`run: ${row.runId}`);
      if (row.result) {
        lines.push(`result revision: ${row.result.ref?.revision ?? 'unknown'}; standing result: ${row.result.state}; next: ${row.result.nextAction}`);
        if (row.result.recovery) lines.push(`result recovery: ${row.result.recovery}`);
        if (row.result.conflict) lines.push('result conflict: its stored copies conflict');
        if (row.result.state === 'unknown' && (row.result.conflict || row.result.recovery === 'decision-scope-unknown')) {
          // v0.9.102 (design §4.1): only the two decisions that end it are named.
          lines.push('UnodeAi cannot tell which result or decision applies to this task, and it stays open until it is settled. '
            + 'It cannot be accepted, deferred or sent for rework. Redo it (dispatch_task, then record_task_disposition superseded '
            + 'with the new handle as replacement_handle) or, if it is not needed, record rejected with your reason; either closes it.');
        } else if (row.result.recovery === 'body-unavailable' && row.result.nextAction === 'inspect') {
          // v0.9.102 (design §4): the decisions a settled result takes; abandoned is for interrupted work only.
          lines.push('This finished result has no body in this window, and the task stays open until it is settled. It cannot be collected. '
            + 'If the work is still needed, redo it (dispatch_task, then record_task_disposition superseded with the new handle as '
            + 'replacement_handle, or needs-rework for the same teammate); if it is not, record rejected or deferred with your reason.');
        }
      }
      if (row.lifecycle === 'policy-refused') {
        if (row.policyId) lines.push(`policy: ${row.policyId}`);
        if (row.policyReason) lines.push(`reason: ${row.policyReason}`);
      }
      if (row.lifecycle === 'not-started' && row.refusalReason) lines.push(`reason: ${row.refusalReason}`);
      if (row.progress) lines.push(`last observed: ${row.progress.activity} at ${row.progress.observedAt}`);
      if (row.evidenceOutcome) lines.push(`evidence: ${row.evidenceOutcome}`);
      if (typeof row.requiredInputCount === 'number' && typeof row.requiredInputReadNotObservedCount === 'number') {
        lines.push(`required inputs: ${row.requiredInputCount} declared · ${row.requiredInputReadNotObservedCount} read receipt(s) not observed`);
      }
      if (row.reviewDocumentCoverage) lines.push(row.reviewDocumentCoverage);
      if (row.documentReads) lines.push(...formatTaskDocumentEvidence(row.documentReads, true));
      for (const input of row.inputReceipts ?? []) {
        if (row.documentReads?.inputs.some(document => document.inputId === input.inputId)) continue;
        lines.push(`input ${input.inputId}: supplied ${input.supplied ? 'yes' : 'no'} · reachable ${input.reachable ? 'yes' : 'no'} · read receipt ${input.readReceipt}`);
      }
      lines.push((row.contextGaps?.length ?? 0) > 0
        ? `context gap: ${row.contextGaps!.map((gap) => `${gap.inputId} (${gap.reason})`).join(', ')}`
        : 'context gap: none');
      lines.push(...this.savedBatchesLines(row.handle, this.liveDispatchStateByHandle.get(row.handle), row.agentId));
      lines.push(row.disposition
        ? `disposition: ${describeTaskDisposition(row.disposition)}`
        : 'disposition: not recorded');
      if (closure) {
        lines.push('next action: none for the PM');
      } else if (row.resultState === 'ready') {
        lines.push(`next action: call collect_ready_tasks with handle "${row.handle}"`);
      } else if (interrupted || liveStateUnavailable) {
        const terminalDisposition = terminalTaskDisposition(row.disposition);
        lines.push(terminalDisposition
          ? `next action: none; terminal disposition already recorded: ${describeTaskDisposition(terminalDisposition)}`
          : 'next action: do not wait for this handle; dispatch a replacement task with replaces_handle for an atomic replacement, or record it abandoned');
      } else if (row.resultState === 'pending') {
        lines.push('next action: end this turn; the host will wake the coordinator when a result arrives');
      }
      return lines.join('\n');
    }).join('\n\n');
  }

  /** v0.9.99: the status of a dispatch queued behind overlapping work: queued, being started, or cancelled before it ran. */
  private queuedTaskStatusLines(handle: string, queued: QueuedDispatch): string[] {
    const head = `handle ${handle} · ${queued.ref}`;
    if (queued.state === 'cancelled') {
      return [
        head,
        `state: cancelled before it started (it was queued behind overlapping work${queued.cancelledAt ? `; cancelled at ${queued.cancelledAt}` : ''})`,
        'execution state: never started',
        'result state: none',
        'next action: none; nothing is queued or running under this handle',
      ];
    }
    if (queued.state === 'interrupted') {
      return [
        head,
        `state: interrupted before it started (host-stopped: its coordinator's session was stopped by UnodeAi${queued.interruptedAt ? ` at ${queued.interruptedAt}` : ''})`,
        'execution state: never started',
        'result state: none',
        'next action: do not wait for this handle; dispatch a replacement task with replaces_handle for an atomic replacement, or record it abandoned',
      ];
    }
    return [
      head,
      queued.state === 'starting'
        ? 'state: queued, starting now (the overlapping work settled)'
        : `state: queued (contract ${queued.contractId}; its files overlap work in flight, and it starts automatically when that work settles)`,
      'execution state: not started',
      'result state: pending',
      `next action: end this turn; the host will wake the coordinator when a result arrives. To drop it, use cancel_task with handle ${handle}`,
    ];
  }

  /**
   * v0.9.97: a coordinator reads, or explicitly turns into a task input, the saved batches of its own handle. The
   * resolver decides: only the dispatching coordinator, never a stopped task's draft, and an artifact only with the
   * producing attempt's whole provenance. A handle of another coordinator reads as unknown.
   */
  private async readSavedBatches(args: Record<string, unknown>): Promise<string> {
    const handle = typeof args.handle === 'string' ? args.handle.trim() : '';
    if (!handle) return this.toolFailure('Error: read_saved_batches requires a handle.');
    if (!this.taskInputResolver) return this.toolFailure('Error: saved batches are not available on this coordinator.');
    if (args.as_task_input === true) {
      const published = await this.taskInputResolver.publishSavedBatchesArtifact(handle, this.selfId);
      if (!published.artifact) return this.toolFailure(`Error: ${published.error ?? 'the saved batches were not published'}.`);
      const partial = published.artifact.partialWork!;
      return `Published partial-work artifact ${published.artifact.artifactId} from the saved batches of handle ${handle}. `
        + `Final check: ${partial.finalCheck}. `
        + 'To use it, declare it as an upstreamArtifact input (and dependency) of a new contract; that task\'s card marks '
        + `it ${partial.completeness === 'incomplete' ? 'incomplete ' : ''}partial work, and it grants nothing else.`;
    }
    const sections = Array.isArray(args.sections) ? args.sections.map(String) : undefined;
    // v0.9.99: a read continues a section longer than one read at the offset (and revision) the earlier read named.
    const offset = args.offset === undefined || args.offset === null ? undefined : Number(args.offset);
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
      return this.toolFailure('Error: offset must be a whole number of characters, 0 or more. Use the offset an earlier read named.');
    }
    const revision = args.revision === undefined || args.revision === null ? undefined : Number(args.revision);
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      return this.toolFailure('Error: revision must be a section revision number, as an earlier read named it.');
    }
    const found = this.taskInputResolver.savedBatchesForCoordinator(handle, this.selfId, sections);
    if ('error' in found) return this.toolFailure(`Error: ${found.error}.`);
    if (found.batches.length === 0) return `${describeSavedBatches(found.summary, handle)}.`;
    return formatSavedBatches(handle, found.summary, found.batches, SAVED_BATCHES_READ_MAX,
      offset !== undefined ? { offset, ...(revision !== undefined ? { revision } : {}) } : undefined);
  }

  /**
   * v0.9.97: what a coordinator is told about a task that delivers in batches: its saved batches, and while it
   * runs, how far it is from its last one. Empty for every other task.
   */
  private savedBatchesLines(
    handle: string,
    live: LiveDispatchState | undefined,
    agentId: string | undefined,
    stoppedNow = false,
  ): string[] {
    const resolver = this.taskInputResolver;
    if (!resolver) return [];
    const summary = resolver.checkpointSummaryForHandle(handle)
      ?? (live?.attemptId ? resolver.checkpointSummary(live.attemptId) : undefined);
    const plan = summary?.plan ?? (live?.attemptId ? resolver.deliveryPlanOf(live.attemptId) : undefined);
    if (!plan) return [];
    const stopped = stoppedNow || summary?.state === 'cancelled' || this.cancelledDelegations.has(handle);
    const lines = [describeSavedBatches(summary, handle, stopped)];
    const progress = agentId ? this.view.workProgress?.(agentId, handle) : undefined;
    if (progress) lines.push(`work product: ${describeCheckpointProgress(progress)}`);
    return lines;
  }

  /** v0.9.97: what a delegated result, timeout or stop adds about the task's saved batches. Empty for other tasks. */
  private savedBatchesNote(handle: string, taskAttempt: TaskAttemptCard | undefined, stopped = false): string {
    if (!taskAttempt?.contract?.delivery || !this.taskInputResolver) return '';
    const summary = this.taskInputResolver.checkpointSummary(taskAttempt.attemptId);
    return `\n\n[${describeSavedBatches(summary, handle, stopped)}]`;
  }

  private projectLiveTaskStatus(row: CoordinatorTaskStatus): CoordinatorTaskStatus {
    const live = this.liveDispatchStateByHandle.get(row.handle);
    // The Run Ledger can correctly retain an active (no terminal receipt) lifecycle across activation,
    // but the worker promise and its correlation live only in the TeamTools instance that dispatched it.
    // Never turn that durable historical fact into a present-tense promise that this host will wake later.
    // A dispatch made by this instance has `live`, even while its worker is stopped/queued, so it remains
    // distinguishable from an interrupted assignment after restore.
    const liveStateUnavailable = row.lifecycle === 'active' && !live;
    const agentId = live?.agentId ?? row.agentId;
    const rosterStatus = this.view.list().find((entry) => entry.id === agentId)?.status;
    const workerState = isSessionStatus(rosterStatus) ? rosterStatus : 'unknown';
    const execution = this.projectExecution(row, live, agentId);
    const resultState: DelegationResultState = live?.resultState
      ?? (row.delivery?.state === 'delivered' ? 'delivered'
        : row.delivery?.state === 'pending' ? 'ready'
          : row.lifecycle === 'active' && !liveStateUnavailable ? 'pending' : 'none');
    const waitState: DelegationWaitState = live?.waitState
      ?? (liveStateUnavailable ? 'live-state-unavailable'
        : row.lifecycle === 'active' ? 'within-deadline'
        : row.lifecycle === 'interrupted' ? 'interrupted'
        : row.lifecycle === 'timed-out'
          ? resultState === 'ready' || resultState === 'delivered' ? 'timed-out-result-arrived' : 'timed-out-no-result'
          : row.lifecycle === 'settled' ? 'settled-on-time'
            : row.lifecycle === 'cancelled' ? 'cancelled-before-timeout' : 'not-started');
    const currentSummary = live?.attemptId && this.taskInputResolver?.isAttemptLive(live.attemptId, live.agentId)
      ? this.taskInputResolver.requiredInputReadSummary(live.attemptId)
      : undefined;
    const currentInputReceipts = live?.attemptId && this.taskInputResolver?.isAttemptLive(live.attemptId, live.agentId)
      ? this.taskInputResolver.grantsForAttempt(live.attemptId).map((grant) => ({
          inputId: grant.inputId,
          supplied: true,
          reachable: typeof grant.reachableAt === 'string',
          readReceipt: typeof grant.readAt === 'string' ? 'observed' as const : 'not-observed' as const,
        }))
      : undefined;
    const requiredInputCount = currentSummary?.requiredInputCount ?? row.requiredInputCount;
    const requiredInputReadNotObservedCount = currentSummary?.requiredInputReadNotObservedCount
      ?? row.requiredInputReadNotObservedCount;
    const readReceiptState = readReceiptStateFor(requiredInputCount, requiredInputReadNotObservedCount);
    const documentReads = live?.attemptId && this.taskInputResolver?.isAttemptLive(live.attemptId, live.agentId)
      ? this.taskInputResolver.taskDocumentEvidence(live.attemptId, '') : row.documentReads;
    // Do not trust a snapshot carried by a durable row. Read the exact live assignment afresh.
    const { nativeSubagent: _stale, ...durable } = row;
    let nativeSubagent: NativeSubagentSnapshot | undefined;
    if (live && !live.executionEnded && agentId && row.agentId === agentId && execution.state === 'running') {
      try { nativeSubagent = nativeSubagentForTask({ ...row, execution }, this.liveAttemptActivity?.(row.handle, agentId)); }
      catch { /* Unavailable live observation. */ }
    }
    return {
      ...durable,
      ...(nativeSubagent ? { nativeSubagent } : {}),
      ...(live?.agentId && !row.agentId ? { agentId: live.agentId } : {}),
      workerState,
      execution,
      waitState,
      resultState,
      readReceiptState,
      ...(live?.timedOutAt ? { timedOutAt: live.timedOutAt } : {}),
      ...(typeof requiredInputCount === 'number' ? { requiredInputCount } : {}),
      ...(typeof requiredInputReadNotObservedCount === 'number' ? { requiredInputReadNotObservedCount } : {}),
      ...(currentInputReceipts ? { inputReceipts: currentInputReceipts } : {}),
      ...(documentReads ? { documentReads } : {}),
    };
  }

  /**
   * v0.9.97: one handle's execution. What the host observes of it comes first. When the host has no instance of it,
   * or no view at all, only an observed end counts: a result, an error or an interruption, seen here or recorded.
   * A cancellation is not an observed end of the process, so without the host's view it stays unknown.
   */
  private projectExecution(
    row: CoordinatorTaskStatus,
    live: LiveDispatchState | undefined,
    agentId: string | undefined,
  ): NonNullable<CoordinatorTaskStatus['execution']> {
    if (row.pmPending && !this.activeDispatches.has(row.handle)) return { state: 'not-running' };
    const observed = agentId ? this.observedExecution(agentId, row.handle) : undefined;
    if (observed && observed.state !== 'not-running') return { ...observed };
    const ended = live?.executionEnded === true || row.recordedState === 'settled' || row.recordedState === 'interrupted'
      || (row.recordedState === undefined && (row.lifecycle === 'settled' || row.lifecycle === 'interrupted'));
    if (ended) return { state: 'ended' };
    return { state: observed ? 'not-running' : 'unknown' };
  }

  private updateLiveDispatch(handle: string, patch: Partial<LiveDispatchState>): void {
    const existing = this.liveDispatchStateByHandle.get(handle);
    if (!existing && typeof patch.agentId !== 'string') return;
    this.liveDispatchStateByHandle.set(handle, {
      ...(existing ?? { agentId: patch.agentId!, resultState: 'none' as const }),
      ...patch,
    });
  }

  private retireIneligibleReadyResults(): void {
    if (this.enforcementHeld) return;
    for (const [handle, entry] of this.readyAsync) if (!this.pmFollowUpBlocked(handle)
      && this.isAsyncResultEligible?.(handle, entry.resultRevision) === false) {
      this.readyAsync.delete(handle);
      if (this.pending.get(handle) === entry.task) this.pending.delete(handle);
      this.updateLiveDispatch(handle, { resultState: 'none' });
      this.releaseDispatchClaim(handle);
    }
  }

  private async collectReadyTasks(handles?: string[]): Promise<string> {
    this.retireIneligibleReadyResults();
    const requested = handles && handles.length > 0 ? new Set(handles) : undefined;
    let ready = [...this.readyAsync.values()].filter((entry) =>
      !this.pmFollowUpBlocked(entry.handle) && (!requested || requested.has(entry.handle)) && this.pending.get(entry.handle) === entry.task
    );
    if (this.prepareAsyncResultDelivery) {
      await Promise.all(ready.map(entry => this.prepareAsyncResultDelivery!(entry.handle, entry.resultRevision)));
      // Stop, a wake or another collector may have won while recovery intent was being saved.
      if (this.mcpCallEnded()) return this.toolFailure(ENDED_ATTEMPT_REFUSAL);
      ready = ready.filter(entry => this.readyAsync.get(entry.handle) === entry && this.pending.get(entry.handle) === entry.task
        && !this.pmFollowUpBlocked(entry.handle) && this.isAsyncResultEligible?.(entry.handle, entry.resultRevision) !== false);
    }
    if (this.claimAsyncResult) ready = ready.filter(entry => this.claimAsyncResult!(entry.handle, 'collect-ready', entry.resultRevision));
    const pending = [...this.pending.entries()]
      .filter(([handle]) => !this.pmFollowUpBlocked(handle) && (!requested || requested.has(handle)) && !this.readyAsync.has(handle))
      .map(([handle, task]) => `${task.ref} (${handle})`);
    if (ready.length === 0) {
      return pending.length > 0
        ? `No requested task result is ready yet. Still pending: ${pending.join(', ')}. End this turn; UnodeAi starts the result turn when work settles.`
        : 'No delegated result is ready for collection. This does not describe historical task status; use inspect_task_status to inspect a handle.';
    }

    const facts: Array<ToolResultFact | undefined> = [];
    const sections = ready.map((entry) => {
      const text = entry.text;
      // The delegation's typed settlement says whether it failed; its wording is never read for that.
      facts.push(this.takeDelegationFact(entry.handle));
      const body = text.length > AWAIT_RESULT_MAX ? text.slice(-AWAIT_RESULT_MAX) : text;
      this.readyAsync.delete(entry.handle);
      this.pending.delete(entry.handle);
      this.updateLiveDispatch(entry.handle, { resultState: 'delivered' });
      this.releaseDispatchClaim(entry.handle);
      this.onAsyncResultConsumed?.(entry.handle);
      if (this.claimAsyncResult) this.onAsyncResultDelivered?.(entry.handle, 'collect-ready', entry.resultRevision, true);
      else this.onAsyncResultDelivered?.(entry.handle, 'collect-ready', entry.resultRevision);
      return `=== ${entry.ref} (${entry.handle}) ===\n${restoredResultNote(entry.restoredProvenance)}${body}`;
    });
    const header = this.delegationOutcomeHeader(facts);
    const waiting = pending.length > 0 ? `\n\nStill pending: ${pending.join(', ')}.` : '';
    return header + sections.join('\n\n') + waiting;
  }

  /** Legacy owner-only synchronous probe. It is intentionally absent from specs(), so a PM cannot select it. */
  private async awaitTasks(handles?: string[]): Promise<string> {
    const wanted = (handles && handles.length > 0
      ? handles.filter((h) => this.pending.has(h))
      : [...this.pending.keys()]).filter(handle => !this.pmFollowUpBlocked(handle));
    if (wanted.length === 0) {
      return handles && handles.length > 0
        ? 'No matching pending tasks for those handles (already collected or never dispatched).'
        : 'No pending tasks to await.';
    }

    const entries = wanted.map((h) => ({ handle: h, ...this.pending.get(h)! }));
    // Claim synchronously, before the first await. A result that settles after this point belongs
    // exclusively to this await_tasks call; it must never be auto-fed back into the PM.
    for (const entry of entries) {
      this.pending.delete(entry.handle);
      this.awaiting.set(entry.handle, entry);
      this.readyAsync.delete(entry.handle);
    }
    const settled = await Promise.allSettled(entries.map((e) => e.promise));
    const endedWithoutResult = (handle: string) => {
      const state = this.liveDispatchStateByHandle.get(handle)?.waitState;
      return state === 'interrupted' || state === 'cancelled-before-timeout' || state === 'timed-out-cancelled';
    };
    const revisions = new Map<string, number>();
    for (let i = 0; i < entries.length; i++) {
      const value = settled[i]; const entry = entries[i];
      if (this.pmFollowUpBlocked(entry.handle) || endedWithoutResult(entry.handle)) continue;
      const text = value.status === 'fulfilled' ? value.value : `Error: ${String(value.reason)}`;
      this.onAsyncResultRetained?.({ handle: entry.handle, ref: entry.ref, text, ...this.takeReviewReport(entry.handle) });
      const revision = this.resultRevisionFor?.(entry.handle);
      if (typeof revision === 'number') revisions.set(entry.handle, revision);
      await this.prepareAsyncResultDelivery?.(entry.handle, revisions.get(entry.handle));
    }
    // Remove collected tasks and release their file claims so the paths free up for the next dispatch.
    const unavailable = new Set<string>();
    for (const h of wanted) {
      this.awaiting.delete(h);
      if (this.pmFollowUpBlocked(h)) continue;
      if (endedWithoutResult(h)) { this.releaseDispatchClaim(h); continue; }
      if (this.claimAsyncResult?.(h, 'blocking-tool', revisions.get(h)) === false) {
        unavailable.add(h);
        this.delegationFacts.delete(h);
        this.releaseDispatchClaim(h);
        continue;
      }
      this.updateLiveDispatch(h, { resultState: 'delivered' });
      this.releaseDispatchClaim(h);
      this.onAsyncResultConsumed?.(h);
      if (this.claimAsyncResult) this.onAsyncResultDelivered?.(h, 'blocking-tool', revisions.get(h), true);
      else this.onAsyncResultDelivered?.(h, 'blocking-tool', revisions.get(h));
    }

    const facts: Array<ToolResultFact | undefined> = [];
    const sections = entries.flatMap((e, i) => {
      if (this.pmFollowUpBlocked(e.handle) || unavailable.has(e.handle)) return [];
      const r = settled[i];
      const text = r.status === 'fulfilled' ? r.value : `Error: ${String((r as PromiseRejectedResult).reason)}`;
      // A teammate that stayed empty through retry+escalation settles as failed, like any other failed subtask,
      // so the whole step is flagged. The typed settlement decides; the wording never does.
      const outcome = this.takeDelegationFact(e.handle);
      facts.push(r.status === 'rejected' ? delegationFailed('error') : outcome);
      const body = text.length > AWAIT_RESULT_MAX ? text.slice(-AWAIT_RESULT_MAX) : text;
      return `=== ${e.ref} (${e.handle}) ===\n${body}`;
    });

    const header = this.delegationOutcomeHeader(facts);
    if (sections.length) return header + sections.join('\n\n');
    return unavailable.size ? 'No awaited result is available for collection.' : 'The user closed this task’s PM follow-up.';
  }

  /**
   * Called by the host only after it has atomically started an idle coordinator turn containing this
   * result. Returning false means await_tasks/cancel won the race, so the host must not treat it as
   * delivered. This deliberately is not a model-facing tool.
   */
  consumeAsyncResult(handle: string, revision?: number, claimed?: boolean): boolean {
    if (!claimed && this.pmFollowUpBlocked(handle)) return false;
    const ready = this.readyAsync.get(handle);
    if (!ready || revision !== undefined && ready.resultRevision !== revision || this.pending.get(handle) !== ready.task
      || !claimed && this.isAsyncResultEligible?.(handle, ready.resultRevision) === false) {
      return false;
    }
    this.readyAsync.delete(handle);
    this.pending.delete(handle);
    this.reworkResultHandles.delete(handle);
    this.delegationFacts.delete(handle);
    this.updateLiveDispatch(handle, { resultState: 'delivered' });
    this.releaseDispatchClaim(handle);
    this.onAsyncResultConsumed?.(handle);
    if (claimed) this.onAsyncResultDelivered?.(handle, 'auto-wake', ready.resultRevision, true);
    else this.onAsyncResultDelivered?.(handle, 'auto-wake', ready.resultRevision);
    return true;
  }

  /** True only while this settled result is still eligible for host auto-delivery. */
  isAsyncResultReady(handle: string, revision?: number): boolean {
    if (this.pmFollowUpBlocked(handle)) return false;
    const ready = this.readyAsync.get(handle);
    return !!ready && (revision === undefined || ready.resultRevision === revision)
      && this.pending.get(handle) === ready.task && this.isAsyncResultEligible?.(handle, ready.resultRevision) !== false;
  }

  /** Record a settled result, then batch every same-turn completion into one host wake opportunity. */
  private noteAsyncResultReady(handle: string, task: PendingAsyncTask, text: string): void {
    // cancelPending or await_tasks may have claimed this handle before its promise settled.
    if (this.pending.get(handle) !== task) {
      // Cancelled results are not delivered, so nothing would take their settlement. An await_tasks call takes it.
      if (!this.awaiting.has(handle)) this.delegationFacts.delete(handle);
      return;
    }
    const outcome = this.delegationFacts.get(handle);
    this.touchSimilarTaskCandidate(handle);
    // v0.9.101 (G3): the access this task lacked was granted while it ran, and it settled without its work. Its one
    // resume_ref rides on this result, which wakes the coordinator anyway.
    let resumeLine: string | undefined;
    // v0.9.101 (H2b): a task that settled without its work, for access a grant can open, waits in its request for it,
    // with any draft it prepared kept: its save, or its retry, resumes the same request when the access is there.
    if (!this.pmFollowUpBlocked(handle)) {
      try { resumeLine = this.settledAccessWait(handle, task.ref); } catch { resumeLine = undefined; }
    }
    if (!resumeLine && !this.pmFollowUpBlocked(handle)) {
      try { resumeLine = this.taskResume?.atSettlement(this.selfId, handle); } catch { resumeLine = undefined; }
    }
    if (resumeLine) text = `${text}\n\n[UnodeAi] ${resumeLine}`;
    this.onAsyncResultRetained?.({ handle, ref: task.ref, text, ...(outcome ? { outcome } : {}), ...this.takeReviewReport(handle) });
    const revision = this.resultRevisionFor?.(handle);
    const result = { handle, ref: task.ref, text, task, ...(typeof revision === 'number' ? { resultRevision: revision } : {}), ...(outcome ? { outcome } : {}) };
    this.readyAsync.set(handle, result);
    if (this.pmFollowUpClosed(handle)) this.releaseDispatchClaim(handle);
    const live = this.liveDispatchStateByHandle.get(handle);
    this.updateLiveDispatch(handle, {
      agentId: task.ref,
      resultState: 'ready',
      ...(live?.waitState === 'timed-out-result-pending' ? { waitState: 'timed-out-result-arrived' as const } : {}),
    });
    if (this.asyncWakeFlushQueued) {
      return;
    }
    this.asyncWakeFlushQueued = true;
    queueMicrotask(() => this.flushAsyncResultReady());
  }

  private noteAsyncResultUnlessInterrupted(handle: string, task: PendingAsyncTask, text: string): void {
    if (this.interruptedHandles.delete(handle)) {
      this.pending.delete(handle);
      this.awaiting.delete(handle);
      this.readyAsync.delete(handle);
      this.reworkResultHandles.delete(handle);
      // An interruption reaches the person as a notice and is decided by the coordinator later; this result is
      // not delivered, so its settlement is not kept either.
      this.delegationFacts.delete(handle);
      return;
    }
    this.noteAsyncResultReady(handle, task, text);
  }

  private flushAsyncResultReady(): void {
    this.asyncWakeFlushQueued = false;
    if (this.enforcementHeld || !this.onAsyncResultReady) {
      return;
    }
    // Keep ownership in `pending` while notifying the host. It removes a result only after it has
    // actually started a PM turn; a busy PM therefore leaves every result for await_tasks.
    for (const result of this.readyAsync.values()) {
      if (this.pending.get(result.handle) === result.task) {
        const wakeId = `result:${result.handle}#${result.resultRevision ?? 1}`;
        const owner = this.pmTaskClosure;
        owner?.ledger.registerPmTaskWake(this.selfId, result.handle, wakeId);
        if (this.pmFollowUpBlocked(result.handle) || (owner && result.wakeQueued)) continue;
        // A persisted claim describes an earlier offer. Only the local queue can hold this result now.
        owner?.ledger.claimPmTaskWake(this.selfId, result.handle, wakeId);
        const queued = this.onAsyncResultReady({
          handle: result.handle,
          ref: result.ref,
          text: result.text,
          ...(result.restoredProvenance ? { restoredProvenance: result.restoredProvenance } : {}),
          ...(result.resultRevision ? { resultRevision: result.resultRevision } : {}),
          reason: this.reworkResultHandles.has(result.handle) ? 'rework-reply' : 'delegation-result',
          ...(result.outcome ? { outcome: result.outcome } : {}),
        });
        if (!this.isAsyncWakeQueued) result.wakeQueued = queued === true;
        if (queued !== true) owner?.ledger.releasePmTaskWake(this.selfId, result.handle, wakeId);
        // Normal rework delivery uses the same durable async-result wake. Only a host that cannot queue
        // that wake (for example because Stop removed the PM backend) gets a static notice instead.
        if (queued === false && this.reworkResultHandles.delete(result.handle)) {
          this.onDelegationReworkReply?.({
            handle: result.handle,
            agentId: result.ref,
            repliedAt: new Date().toISOString(),
          });
        }
      }
    }
  }

  /**
   * Core dispatch shared by the blocking and async paths. Returns a handle (correlationId) and a
   * promise that resolves to the teammate's final output (or an error/timeout string — never rejects).
   */
  private dispatch(
    ref: string,
    instruction: string,
    handle: string = uuidv4(),
    scope?: DelegationTaskScope,
    verificationPlan?: VerificationPlan,
    files?: string[],
    contract: EffectiveTaskContract = legacyTaskContract(instruction, this.selfId),
    taskAttempt?: TaskAttemptCard,
    requestedRef: string = ref,
    replacement?: DispatchReplacement,
    retry?: RetryLink,
    /**
     * v0.9.103 (G5, the Owner's decision of 2026-11-12): only the legacy tools arm the wait timer: assign_task, whose call
     * waits for its result in the coordinator's turn, and assign_task_async, kept as it was. A dispatch_task attempt has no
     * wait to end: the coordinator ended its turn at the dispatch, and the result wakes it however long the work takes.
     * Slow work is never recorded or shown as timed out.
     */
    waitTimer = false,
  ): { ok: true; handle: string; ref: string; promise: Promise<string>; admission: Promise<boolean> } | { ok: false; error: string; taskState?: 'policy-refused' } {
    if (this.mcpCallEnded() || this.view.isDispatchOwner?.(this.selfId) === false) return { ok: false, error: ENDED_ATTEMPT_REFUSAL };
    const queued = handle ? this.queuedDispatches.get(handle) : undefined;
    const sources = this.dispatchContentSources(queued);
    const dispatchTurn = queued?.turn ?? this.turnSequence;
    const target = this.resolveTarget(ref);
    if (!target) {
      return { ok: false, error: `Error: no teammate "${ref}". ${this.rosterHint()}` };
    }
    if (target.id === this.selfId) {
      return { ok: false, error: 'Error: you cannot assign a task to yourself.' };
    }
    const fixedFallback = taskAttempt?.requestedScopeNotEnforced === true;
    if (fixedFallback && (scope || !requestedScopeNotEnforced(contract, this.delegatableRoster().find((entry) => entry.id === target.id)?.capabilities?.taskScope, 'dispatch-task'))) {
      return { ok: false, error: 'The selected member task scope capability changed before assignment.' };
    }
    const scopeMismatch = this.delegationScopeMismatch(target.id, scope);
    if (scopeMismatch) {
      this.onRoute?.(`Declined delegation "${ref}" -> ${target.id}: ${scopeMismatch}`);
      return { ok: false, error: `Error: ${scopeMismatch}` };
    }
    const capabilityMismatch = this.delegationCapabilityMismatch(target.id, contract);
    if (capabilityMismatch) {
      this.onRoute?.(`Declined delegation "${ref}" → ${target.id}: ${capabilityMismatch}`);
      return {
        ok: false,
        error: `Error: delegation capability mismatch. ${capabilityMismatch} Choose a teammate with the required capability.`,
      };
    }
    const verificationPlanMismatch = this.delegationVerificationPlanMismatch(target.id, verificationPlan);
    if (verificationPlanMismatch) {
      this.onRoute?.(`Declined delegation "${ref}" → ${target.id}: ${verificationPlanMismatch}`);
      return {
        ok: false,
        error: `Error: verification plan mismatch. ${verificationPlanMismatch} Choose a target that can reach every declared sensor.`,
      };
    }

    // The handle is the correlation id stamped on the assign so even a synchronous completion is
    // matched — SessionManager echoes it back on the teammate's task.complete.
    const pendingId = handle;
    this.dispatchTurnByHandle.set(pendingId, dispatchTurn);
    // v0.9.97: saved batches are found by the handle the coordinator holds.
    if (taskAttempt) {
      this.taskInputResolver?.bindAttemptHandle(taskAttempt.attemptId, pendingId);
      this.attemptByHandle.set(pendingId, taskAttempt);
      while (this.attemptByHandle.size > DISPATCH_ORIGINS_RETAINED) {
        this.attemptByHandle.delete(this.attemptByHandle.keys().next().value!);
      }
      // v0.9.103 (field smoke of d71485c5): what each required output's place held now, so one a command makes is seen.
      if (taskAttempt.contract.outputs?.length && !this.outputMarks.has(taskAttempt.attemptId)) {
        this.outputMarks.set(taskAttempt.attemptId,
          markRequiredOutputs(taskAttempt.contract.outputs, this.pathBasesFor(target.id).pathBases, this.mayLookAtOutput(target.id), this.statOutputPlace));
        while (this.outputMarks.size > DISPATCH_ORIGINS_RETAINED) this.outputMarks.delete(this.outputMarks.keys().next().value!);
      }
    }
    // Read now, while the call runs in the coordinator's turn. The receipt below is published at admission.
    const dispatchOrigin = queued && !queued.origin ? undefined : this.rememberDispatchOrigin(pendingId, queued?.origin);
    this.markBusy(target.id);

    let resolvePromise!: (text: string) => void;
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    // v0.9.97: the attempt's own end (a result, an error or an interruption), apart from the wait's. A wait that timed
    // out keeps the attempt owned here, and its late result deliverable, until its end or a cancellation is observed.
    let executionEnded = false;
    let userWaitClosed = false;
    let lateTask: PendingAsyncTask | undefined;
    let resolveLateResult: ((text: string) => void) | undefined;
    let offComplete: () => void = () => undefined;
    let offPartial: () => void = () => undefined;
    let offError: () => void = () => undefined;
    let offStatus: () => void = () => undefined;
    let offAdmitted: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dispatchReceiptPublished = false;
    let deferredInterruption: DelegationInterruptionEvent | undefined;
    // v0.9.103 (G4): this dispatch counts as pending in its turn's receipt until its teammate takes it up.
    let pendingInReceipt = false;
    // The dispatch returned its handle: a settlement after this is not the synchronous refusal its caller records.
    let returnedHandle = false;
    const withdrawPending = () => {
      if (!pendingInReceipt) return;
      pendingInReceipt = false;
      this.noteWithdrawnDispatch(dispatchTurn);
    };
    // The cap is absolute, not a counter reset by a status event: even a looping worker that keeps
    // touching files cannot make a blocking delegation wait forever.
    const blockingDeadline = Date.now() + this.timeoutMs * MAX_BLOCKING_WAIT_WINDOWS;

    const promise = new Promise<string>((resolve) => {
      resolvePromise = resolve;
    });
    // Default 'no-evidence': an error, an empty reply, or a host with evidence disabled mean "we have no
    // framework proof this task is done" — which is exactly when the coordinator SHOULD still be nudged
    // to keep going. A timeout is deliberately distinct: the worker may still be alive, but the dispatch
    // wait ended without a result.
    let backgroundReplyBound = false;
    const bindBackground = (metadata: unknown) => {
      if ((metadata as { backgroundReplyPending?: unknown } | undefined)?.backgroundReplyPending !== true) return;
      backgroundReplyBound = this.bindBackgroundReply?.(target.id, pendingId, () =>
        this.beginPendingRework(pendingId, target.id, `[background reply] ${target.id} continued this task after its command finished.`)) === true;
    };
    const finish = (
      text: string,
      outcome: DelegationOutcome = 'no-evidence',
      evidence?: DelegationEvidenceRecord,
      completionState: DelegationCompletionState = 'not-observed',
      fact: ToolResultFact = DELEGATION_SUCCEEDED,
    ) => {
      if (settled || cancelled) { return; }
      this.noteDelegationFact(pendingId, fact);
      settled = true;
      executionEnded = true;
      if (returnedHandle) withdrawPending();
      offComplete();
      offPartial();
      offError();
      offStatus();
      offAdmitted();
      if (timer) { clearTimeout(timer); }
      this.activeDispatches.delete(pendingId);
      this.updateLiveDispatch(pendingId, { waitState: 'settled-on-time', resultState: 'pending', executionEnded: true });
      if (taskAttempt && !backgroundReplyBound) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'settled');
      this.markFree(target.id);
      const settledEvidence = evidence ?? this.settlementEvidence(outcome, noEvidenceRecord(outcome, completionState), taskAttempt, false, 'terminal');
      this.rememberSettledDelegation(pendingId, target.id, settledEvidence.outcome, settledEvidence, true);
      this.settledOutcomes.push(settledEvidence.outcome);
      // v0.9.97: a task that delivers in batches names its saved batches and their final check beside its reply.
      resolvePromise(`${text}${this.savedBatchesNote(pendingId, taskAttempt)}`);
    };

    /**
     * A cancellation has no worker result and must never enter the evidence/disposition result path.
     * It is intentionally separate from `finish`: the latter is a completed (possibly failed) result.
     */
    let requestedCancellation: DelegationCancellationEvent | undefined;
    const finishCancelled = (reason: string, confirmedUserStop = false, provenance?: CoordinatorCancellationProvenance) => {
      // P1 preserves a late result listener while the user's stop is being reconciled.
      if (!confirmedUserStop && this.pmFollowUpBlocked(pendingId)) { closeUserWait(); return; }
      if (cancelled || executionEnded || (settled && !timedOut)) { return; }
      cancelled = true;
      settled = true;
      if (returnedHandle) withdrawPending();
      offComplete();
      offPartial();
      offError();
      offStatus();
      offAdmitted();
      if (timer) { clearTimeout(timer); }
      this.activeDispatches.delete(pendingId);
      this.updateLiveDispatch(pendingId, {
        waitState: timedOut ? 'timed-out-cancelled' : 'cancelled-before-timeout',
        resultState: 'none',
        ...(confirmedUserStop ? { executionEnded: true } : {}),
      });
      if (taskAttempt) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'cancelled');
      if (!timedOut) {
        this.markFree(target.id);
      }
      this.pending.delete(pendingId);
      if (confirmedUserStop) this.awaiting.delete(pendingId);
      this.readyAsync.delete(pendingId);
      this.releaseDispatchClaim(pendingId);
      this.onAsyncResultConsumed?.(pendingId);
      const event: DelegationCancellationEvent = requestedCancellation ?? {
        coordinatorId: this.selfId,
        handle: pendingId,
        agentId: target.id,
        reason,
        cancelledAt: new Date().toISOString(),
        ...(provenance ? { provenance } : {}),
      };
      this.cancelledDelegations.set(pendingId, event);
      if (!confirmedUserStop) {
        this.pmTaskClosure?.ledger.endPmPendingTask(this.selfId, pendingId, event.reason, event.cancelledAt, event.provenance);
        this.onDelegationCancelled?.(event);
      }
      this.noteDelegationFact(pendingId, delegationFailed('cancelled'));
      // v0.9.97: a stopped task's saved batches are its draft, the person's to recover; the coordinator is told so.
      const text = confirmedUserStop ? 'The user closed this task’s PM follow-up.'
        : `Error: ${reason}.${this.savedBatchesNote(pendingId, taskAttempt, true)}`;
      if (timedOut) {
        lateTask = undefined;
        resolveLateResult?.(text);
      } else {
        resolvePromise(text);
      }
    };

    const finishInterrupted = (
      reason: DelegationInterruptionReason,
      lastObservedAt?: string,
      detectedAt?: string,
      work?: InterruptedWork,
      exchangeNote = '',
      receipt?: Message<'system.error'>,
    ) => {
      if (this.pmFollowUpBlocked(pendingId)) { closeUserWait(); return; }
      // v0.9.97: also after a timeout. The wait ended then, the attempt did not; its loss is still its end.
      if (cancelled || executionEnded || (settled && !timedOut)) { return; }
      const toolOwnsInterruption = receipt && this.awaiting.has(pendingId);
      if (toolOwnsInterruption) markInterruptionDeliveredInTool(receipt);
      settled = true;
      executionEnded = true;
      if (returnedHandle) withdrawPending();
      offComplete();
      offPartial();
      offError();
      offStatus();
      offAdmitted();
      if (timer) { clearTimeout(timer); }
      this.activeDispatches.delete(pendingId);
      this.updateLiveDispatch(pendingId, { waitState: 'interrupted', resultState: 'none', executionEnded: true });
      if (taskAttempt) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'interrupted');
      if (!timedOut) this.markFree(target.id);
      this.pending.delete(pendingId);
      this.awaiting.delete(pendingId);
      this.readyAsync.delete(pendingId);
      this.releaseDispatchClaim(pendingId);
      this.onAsyncResultConsumed?.(pendingId);
      const interruptedAt = detectedAt ?? new Date().toISOString();
      const event: DelegationInterruptionEvent = {
        coordinatorId: this.selfId,
        handle: pendingId,
        agentId: target.id,
        ...(taskAttempt ? { attemptId: taskAttempt.attemptId } : {}),
        reason,
        lastObservedAt: lastObservedAt ?? interruptedAt,
        detectedAt: interruptedAt,
        ...(work ? { work } : {}),
      };
      if (dispatchReceiptPublished) this.onDelegationInterrupted?.(event);
      // A host stop or the loss of a dispatch still waiting for admission ends any pending row under its existing handle.
      else if (reason === 'host-stopped' || this.waitForTaskAdmission) {
        this.onDelegationInterrupted?.({
          ...event,
          notStarted: {
            requestedAgent: dispatchEvent.requestedAgent,
            instruction: dispatchEvent.instruction,
            contract: dispatchEvent.contract,
            queuedAt: dispatchEvent.dispatchedAt ?? interruptedAt,
            ...(dispatchEvent.originCorrelationId ? { originCorrelationId: dispatchEvent.originCorrelationId } : {}),
            ...(dispatchEvent.originTurnId ? { originTurnId: dispatchEvent.originTurnId } : {}),
          },
        });
      } else deferredInterruption = event;
      // The worker may have acted before it was lost: whether the task took effect is unknown.
      this.noteDelegationFact(pendingId, delegationFailed(work?.execution === 'observed-end' ? 'error' : 'outcome_unknown'));
      const description = work ? `[INTERRUPTED] Handle: ${pendingId}. ${describeInterruptedWork(work).join('\n')}${exchangeNote}`
        : reason === 'host-stopped'
        ? `[INTERRUPTED] ${target.id}'s task was interrupted: its coordinator's session was stopped by UnodeAi before a terminal result was observed.`
        : `[INTERRUPTED] ${target.id} lost its live worker before a terminal result was observed.`;
      const text = toolOwnsInterruption
        ? `${description}\n${boundedTaskEndReason(receipt.payload.instruction ?? '')}\n${CHECK_INTERRUPTED_TASK_EFFECTS}` : description;
      // Only a promise that is still to settle carries the interruption; it must not become a ready result.
      if (!timedOut) {
        this.interruptedHandles.add(pendingId);
        resolvePromise(text);
      } else if (lateTask) {
        this.interruptedHandles.add(pendingId);
        lateTask = undefined;
        resolveLateResult?.(text);
      }
    };

    /** A terminal message after the wait timed out: the attempt ended, and its reply reaches the coordinator, however
     * late. `await_tasks` may already own the late promise, so it must always settle. */
    const closeLate = (
      text: string,
      outcome: DelegationOutcome = 'timed-out',
      evidence?: DelegationEvidenceRecord,
      completionState: DelegationCompletionState = 'not-observed',
      receiptSnapshotKind?: 'terminal',
      fact: ToolResultFact = DELEGATION_SUCCEEDED,
    ) => {
      const task = lateTask;
      if (!task) { return; }
      this.noteDelegationFact(pendingId, fact);
      lateTask = undefined;
      executionEnded = true;
      offComplete();
      offPartial();
      offError();
      offStatus();
      offAdmitted();
      this.activeDispatches.delete(pendingId);
      this.updateLiveDispatch(pendingId, {
        waitState: 'timed-out-result-arrived',
        resultState: 'pending',
        executionEnded: true,
      });
      // The timeout remains a wait fact; a terminal result after it settles this attempt normally.
      if (taskAttempt && !backgroundReplyBound) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'settled');
      const settledEvidence = evidence ?? this.settlementEvidence(
        outcome,
        noEvidenceRecord(outcome, completionState),
        taskAttempt,
        true,
        receiptSnapshotKind,
      );
      this.rememberSettledDelegation(pendingId, target.id, outcome, settledEvidence, true);
      this.settledOutcomes.push(outcome);
      resolveLateResult?.(`${text}${this.savedBatchesNote(pendingId, taskAttempt)}`);
    };

    const frameLateResult = (text: string) => userWaitClosed ? text :
      `[late blocking result] The earlier assign_task timed out; the teammate later replied. ` +
      `Resume the plan from this result rather than treating the timed-out turn as complete.\n\n${text}`;

    // v0.9.90 §7: a typed empty reply says so, with its observed facts, instead of "returned no output".
    const shownReply = (reply: string, metadata?: unknown) => {
      const outcome = responseOutcomeOf(metadata);
      if (outcome?.kind === 'empty-reply') return `[empty reply] ${describeEmptyReply(outcome.attempts)}${reply.trim() ? `\n\n${reply}` : ''}`;
      return returnedNothing(reply) ? '(teammate returned no output)' : reply;
    };

    const settleLateCompletion = (
      reply: string,
      metadata: unknown,
      completionState: Extract<DelegationCompletionState, 'complete' | 'partial'>,
      backgroundNote: string,
    ) => {
      if (!lateTask) { return; }
      const classified = classifyDelegationEvidence(reply, delegationEvidenceFromMetadata(metadata), verificationPlan, completionState, responseOutcomeOf(metadata));
      const record = this.evidenceEnabled
        ? this.settlementEvidence(classified.outcome, classified, taskAttempt, false, 'terminal', reply)
        : undefined;
      // A completion is a result: its wording never turns it into a failure.
      if (!record) {
        closeLate(frameLateResult(shownReply(reply, metadata) + backgroundNote), 'no-evidence', undefined, completionState, 'terminal');
        return;
      }
      closeLate(frameLateResult(this.withDispositionPrompt(formatDelegationEvidence(shownReply(reply, metadata), record) + backgroundNote, pendingId)), record.outcome, record);
    };

    const timeOutBlockingWait = () => {
      if (settled) { return; }
      // A timeout releases only the coordinator's blocking turn. The teammate remains live, so keep
      // its correlation listener and expose a normal async-ready handle for a late result.
      settled = true;
      timedOut = true;
      if (timer) { clearTimeout(timer); }
      this.markFree(target.id);
      // Record the timeout now. A later reply is retained and shown to the coordinator, but it cannot
      // rewrite the fact that this dispatch exhausted its wait window into "no evidence" or a completed
      // task. This is the same distinction the UI and run ledger need to make.
      const timeoutEvidence = this.settlementEvidence('timed-out', noEvidenceRecord('timed-out'), taskAttempt, true, 'timeout');
      // v0.9.97: the wait's end, not the attempt's. The run record keeps the attempt active.
      this.rememberSettledDelegation(pendingId, target.id, 'timed-out', timeoutEvidence, false);
      this.settledOutcomes.push('timed-out');
      this.timedOutBlockingDispatches++;
      const latePromise = new Promise<string>((resolve) => { resolveLateResult = resolve; });
      const task: PendingAsyncTask = { ref: target.id, promise: latePromise };
      lateTask = task;
      this.pending.set(pendingId, task);
      const timedOutAt = new Date().toISOString();
      this.updateLiveDispatch(pendingId, {
        waitState: 'timed-out-result-pending',
        resultState: 'pending',
        timedOutAt,
      });
      void latePromise.then((text) => this.noteAsyncResultUnlessInterrupted(pendingId, task, text));
      // The wait ended without a result while the teammate may still act: the outcome is unknown, not a success.
      this.noteDelegationFact(pendingId, delegationFailed('outcome_unknown'));
      // v0.9.97: say what ended (the wait) and what the host knows of the attempt, never that it finished.
      const execution = this.observedExecution(target.id, pendingId);
      const attemptNow = execution?.state === 'running' ? 'is still running'
        : execution?.state === 'queued' ? 'is still queued'
          : 'goes on; its execution state is unknown';
      resolvePromise(
        `Error: timed out after ${Math.round(this.timeoutMs / 1000)}s waiting for ${ref}. ` +
        `This ended only the wait: the attempt was not stopped and ${attemptNow}. ` +
        'End this turn with a progress report to the user: what is delivered, what is still running and what blocks it. ' +
        'It is not the end of the request. The host wakes the coordinator with this result when it arrives, however long ' +
        'it takes. cancel_task with this handle stops it.',
      );
    };

    const armBlockingTimeout = () => {
      if (settled || !waitTimer) { return; }
      if (timer) { clearTimeout(timer); }
      // An observed action earns one more normal window, but never past the non-negotiable ceiling.
      const delay = Math.max(0, Math.min(this.timeoutMs, blockingDeadline - Date.now()));
      timer = setTimeout(timeOutBlockingWait, delay);
    };

    const settleCompletion = (
      reply: string,
      metadata: unknown,
      completionState: Extract<DelegationCompletionState, 'complete' | 'partial'>,
    ) => {
      bindBackground(metadata);
      const backgroundNote = backgroundCommandNote(metadata);
      if (timedOut) {
        settleLateCompletion(reply, metadata, completionState, backgroundNote);
        return;
      }
      // Before `finish` resolves the dispatch, so the empty-reply ladder reads this attempt's typed outcome.
      this.noteDispatchOutcome(pendingId, metadata);
      const stopped = (metadata as { stopped?: unknown; stopReason?: unknown } | undefined)?.stopped === true;
      const continuationPrompt = stopped
        ? `\n\n[coordinator continuation] This task stopped at a host safety boundary; it was not completed and the worker did not fail. `
          + `Call continue_task with handle ${pendingId} to resume this same worker conversation, optionally narrowing the remaining focus. `
          + 'Do not reject, blame, or dispatch it from scratch. Report the stop reason to the user if continuation is not appropriate.'
        : '';
      // v0.9.103 slice 2: the exchanges of this attempt that closed without their answer reaching the teammate.
      const exchangesNote = undeliveredExchangesNote(metadata);
      // A completion is a result: its wording never turns it into a failure.
      if (!this.evidenceEnabled) {
        finish(`${shownReply(reply, metadata)}${backgroundNote}${continuationPrompt}${exchangesNote}`, 'no-evidence', undefined, completionState);
        return;
      }
      const evidence = delegationEvidenceFromMetadata(metadata);
      const classified = classifyDelegationEvidence(reply, evidence, verificationPlan, completionState, responseOutcomeOf(metadata));
      const record = this.settlementEvidence(classified.outcome, classified, taskAttempt, false, 'terminal', reply);
      const reviewReport = this.reviewReportAtSettlement(taskAttempt, record);
      if (reviewReport) {
        this.reviewReportsByHandle.set(pendingId, reviewReport);
        if (this.reviewReportsByHandle.size > DISPATCH_ORIGINS_RETAINED) {
          this.reviewReportsByHandle.delete(this.reviewReportsByHandle.keys().next().value!);
        }
      }
      const framed = formatDelegationEvidence(shownReply(reply, metadata), record,
        reviewReport ? { handle: pendingId, capture: reviewReport } : undefined);
      finish(stopped ? `${framed}${continuationPrompt}${exchangesNote}` : `${this.withDispositionPrompt(framed + backgroundNote, pendingId)}${exchangesNote}`, record.outcome, record);
    };

    let workerTurnId: string | undefined;
    const matchesWorkerTurn = (metadata: Record<string, unknown> | undefined) =>
      !!workerTurnId && metadata?.turnId === workerTurnId && !!taskAttempt && metadata.delegationAttemptId === taskAttempt.attemptId;
    const acceptsWorkerResult = (message: Message) => message.correlationId === pendingId
      && message.from === target.id && message.to === this.selfId
      && (!workerTurnId || matchesWorkerTurn(message.payload.metadata));
    offComplete = this.bus.onType('task.complete', (m) => {
      if (!acceptsWorkerResult(m)) return;
      // Keep the raw reply for evidence. Replacing an empty result with display prose here used to let
      // the placeholder satisfy T4's non-empty-delivery check and incorrectly turn tool activity green.
      settleCompletion(typeof m.payload.instruction === 'string' ? m.payload.instruction : '', m.payload.metadata, 'complete');
    });
    offPartial = this.bus.onType('task.partial', (m) => {
      if (!acceptsWorkerResult(m)) return;
      const stopped = m.payload.metadata as {
        stopped?: unknown;
        stopReason?: unknown;
      } | undefined;
      if (stopped?.stopped === true
        && (stopped.stopReason === 'step-safety-limit' || stopped.stopReason === 'anti-spin' || stopped.stopReason === 'budget')) {
        this.stoppedDelegations.set(pendingId, {
          agentId: target.id,
          requestedRef,
          instruction,
          contract,
          reason: stopped.stopReason,
        });
      }
      settleCompletion(m.payload.instruction, m.payload.metadata, 'partial');
    });
    offError = this.bus.onType('system.error', (m) => {
      if (m.correlationId === pendingId && m.from === target.id && m.to === this.selfId) {
        const policyMetadata = m.payload.metadata as {
          policyRefused?: unknown;
          policyId?: unknown;
          interrupted?: unknown;
          interruptionReason?: unknown;
          lastObservedAt?: unknown;
          detectedAt?: unknown;
          turnId?: unknown;
          delegationAttemptId?: unknown;
          interruptedWork?: unknown;
        } | undefined;
        if (policyMetadata?.interruptedWork !== undefined && !matchesWorkerTurn(m.payload.metadata)) return;
        if (policyMetadata?.interrupted === true) {
          finishInterrupted(
            delegationInterruptionReasonOf(policyMetadata.interruptionReason),
            typeof policyMetadata.lastObservedAt === 'string' ? policyMetadata.lastObservedAt : undefined,
            typeof policyMetadata.detectedAt === 'string' ? policyMetadata.detectedAt : m.timestamp,
            parseInterruptedWork(policyMetadata.interruptedWork),
            undeliveredExchangesNote(m.payload.metadata),
            m,
          );
          return;
        }
        if (policyMetadata?.policyRefused === true) {
          // v0.9.102 (Codex's audit of dc03880f, F2): also after the wait timed out. The refusal is the attempt's end,
          // so its listeners, owner and grants go, and the late promise an await_tasks may hold settles.
          if (cancelled || executionEnded || (settled && !timedOut)) return;
          settled = true;
          executionEnded = true;
          offComplete();
          offPartial();
          offError();
          offStatus();
          offAdmitted();
          if (timer) clearTimeout(timer);
          this.activeDispatches.delete(pendingId);
          this.updateLiveDispatch(pendingId, timedOut ? { executionEnded: true } : { waitState: 'not-started', resultState: 'none' });
          if (taskAttempt) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'cancelled');
          if (!timedOut) this.markFree(target.id);
          // An async dispatch keeps its pending entry: the refusal is its result, delivered to the coordinator like
          // any other, and its typed fact goes with it.
          this.releaseDispatchClaim(pendingId);
          // Admission never happened, so this handle must not remain eligible as a
          // replacement/retry receipt for a dispatch that the host never started.
          this.dispatchReceipts.delete(pendingId);
          const reason = String(m.payload.instruction ?? 'Team policy refused this attempt.');
          this.pmTaskClosure?.ledger.endPmPendingTask(this.selfId, pendingId, reason);
          this.recordRefusedDispatch(requestedRef, reason, 'policy-refused', {
            handle: pendingId,
            ...(typeof policyMetadata.policyId === 'string' ? { policyId: policyMetadata.policyId } : {}),
            refusalReason: 'capability',
          });
          // Recorded here as well: this callback runs outside the invocation, so only the handle carries the refusal.
          this.noteDelegationFact(pendingId, { status: 'refused', observedBy: 'host', reason: 'capability' });
          const refused = `Error: task state policy-refused. ${reason}${!admitted ? unsentReviewNote(contract) : ''}`;
          if (returnedHandle && !dispatchReceiptPublished) this.onDelegationNotStarted?.(pendingId, target.id, refused);
          // After a timeout the refusal is the late result, delivered as the refusal of an async dispatch is.
          if (timedOut) { lateTask = undefined; resolveLateResult?.(refused); } else resolvePromise(refused);
          return;
        }
        if ((m.payload.metadata as { cancelled?: unknown } | undefined)?.cancelled === true) {
          const provenance = (m.payload.metadata as { cancellationProvenance?: CoordinatorCancellationProvenance }).cancellationProvenance;
          finishCancelled(String(m.payload.instruction ?? DEFAULT_CANCEL_REASON), false,
            provenance?.kind === 'coordinator-tool' && provenance.actorId === this.selfId ? provenance : undefined);
          return;
        }
        // v0.9.106 (retest R3): the teammate's start was refused, so it never took this task. Where the dispatch was
        // already recorded (tools that do not wait for admission), it is still a settled result the coordinator is
        // given, as before; it is only marked so that it does not owe a decision once given.
        const notTaken = (m.payload.metadata as { startRefused?: unknown } | undefined)?.startRefused === true;
        // v0.9.106 (Codex's audit of 4cc9cfd9, C-1): where the host waits for admission, a refused start comes before
        // it: the teammate never took the task, so no delegation was recorded and no result of it can be delivered.
        // Settled as a result, it owed the coordinator a decision it was never given. It ends as the policy refusal
        // above does, as a dispatch that was not taken up: a refused dispatch with its reason, which the coordinator's
        // next turn lists under its previous turn, and the person's receipt counts. No settled result, so no decision.
        if (notTaken && !dispatchReceiptPublished) {
          if (cancelled || executionEnded || (settled && !timedOut)) return;
          settled = true;
          executionEnded = true;
          pendingInReceipt = false;
          offComplete();
          offPartial();
          offError();
          offStatus();
          offAdmitted();
          if (timer) clearTimeout(timer);
          this.activeDispatches.delete(pendingId);
          this.updateLiveDispatch(pendingId, { waitState: 'not-started', resultState: 'none', executionEnded: true });
          if (taskAttempt) this.taskInputResolver?.endAttempt(taskAttempt.attemptId, 'cancelled');
          if (!timedOut) this.markFree(target.id);
          this.releaseDispatchClaim(pendingId);
          this.dispatchReceipts.delete(pendingId);
          const reason = `It did not start, so it never took this task. ${String(m.payload.instruction ?? '')}`.trim();
          this.pmTaskClosure?.ledger.endPmPendingTask(this.selfId, pendingId, reason);
          this.recordRefusedDispatch(requestedRef, reason, 'not-started', { handle: pendingId });
          this.noteDelegationFact(pendingId, delegationFailed('error'));
          const refused = `Error from ${ref}: ${reason}${unsentReviewNote(contract)}`;
          if (returnedHandle) this.onDelegationNotStarted?.(pendingId, target.id, refused);
          if (timedOut) { lateTask = undefined; resolveLateResult?.(refused); } else resolvePromise(refused);
          return;
        }
        if (timedOut) {
          closeLate(frameLateResult(`Error from ${ref}: ${m.payload.instruction || 'task failed'}`), 'timed-out', undefined, 'not-observed', 'terminal', delegationFailed('error'));
          if (notTaken) this.markNotTaken(pendingId);
          return;
        }
        finish(`Error from ${ref}: ${m.payload.instruction || 'task failed'}${undeliveredExchangesNote(m.payload.metadata)}`, 'no-evidence', undefined, 'not-observed', delegationFailed('error'));
        if (notTaken) this.markNotTaken(pendingId);
      }
    });
    offStatus = this.bus.onType('task.status', (m) => {
      const metadata = m.payload.metadata;
      if (m.correlationId === pendingId && m.from === target.id && m.to === this.selfId && workerTurnId
        && metadata?.admittedContinuation === true && metadata.delegationAttemptId === taskAttempt?.attemptId
        && typeof metadata.turnId === 'string') workerTurnId = metadata.turnId;
      if (m.correlationId !== pendingId || timedOut || settled) {
        return;
      }
      // `task.status` by itself is only a claim. The SessionManager adds this field exclusively when
      // it observed a worker tool action; terminal mid-plan status and timer heartbeats cannot renew.
      if (isObservedDelegationProgress(m.payload.metadata)) {
        armBlockingTimeout();
      }
    });
    armBlockingTimeout();
    const closeUserWait = (confirmedStop = false) => {
      if (confirmedStop) {
        finishCancelled(DEFAULT_CANCEL_REASON, true);
        return;
      }
      if (userWaitClosed || executionEnded || cancelled) return;
      userWaitClosed = true;
      if (timer) clearTimeout(timer);
      if (timedOut) return; // Its late-result listener and promise already exist.
      this.markFree(target.id);
      settled = true; timedOut = true;
      const latePromise = new Promise<string>(resolve => { resolveLateResult = resolve; });
      const task: PendingAsyncTask = { ref: target.id, promise: latePromise };
      lateTask = task; this.pending.set(pendingId, task);
      void latePromise.then(text => this.noteAsyncResultUnlessInterrupted(pendingId, task, text));
      resolvePromise('The user closed this task’s PM follow-up.');
    };
    let acceptedQueue = !!queued;
    this.activeDispatches.set(pendingId, {
      admittedOrQueued: () => admitted || acceptedQueue,
      acceptQueue: () => { acceptedQueue = true; },
      closeUserWait,
      agentId: target.id,
      cancel: (reason = DEFAULT_CANCEL_REASON, provenance) => {
        if (cancelled || executionEnded || (settled && !timedOut)) { return false; }
        const event: DelegationCancellationEvent = {
          coordinatorId: this.selfId,
          handle: pendingId,
          agentId: target.id,
          reason,
          cancelledAt: new Date().toISOString(),
          ...(provenance ? { provenance } : {}),
        };
        // Capture before the synchronous host receipt, not from its reason.
        requestedCancellation = event;
        // The host interruption publishes the same correlation-scoped cancellation back on the bus.
        // If the worker has not yet started, it still removes that exact queued assignment. Either way,
        // do not let a local PM wait cancellation masquerade as a worker result.
        const reached = this.cancelDelegatedWorker?.(event);
        if (!reached && !cancelled) requestedCancellation = undefined;
        finishCancelled(reason);
        return reached;
      },
      // v0.9.103 (F1): the reverse order of `cancel`. The dispatch is settled as interrupted first; only the returned step
      // stops the attempt, so its teammate's receipt finds it settled.
      interrupt: () => {
        if (cancelled || executionEnded || (settled && !timedOut)) { return undefined; }
        const work = taskAttempt && workerTurnId
          ? this.view.interruptedWork?.(target.id, pendingId, taskAttempt.attemptId, workerTurnId) : undefined;
        finishInterrupted('host-stopped', undefined, undefined, work?.changedFiles.length ? work : undefined);
        const event: DelegationCancellationEvent = {
          coordinatorId: this.selfId,
          handle: pendingId,
          agentId: target.id,
          reason: HOST_STOPPED_DELEGATION_REASON,
          cancelledAt: new Date().toISOString(),
          interruption: true,
        };
        return () => { this.cancelDelegatedWorker?.(event); };
      },
    });
    this.liveDispatchStateByHandle.set(pendingId, {
      agentId: target.id,
      waitState: 'within-deadline',
      resultState: 'pending',
      ...(taskAttempt ? { attemptId: taskAttempt.attemptId } : {}),
    });

    const dispatchedAt = new Date().toISOString();
    const requiredCapabilities = [...contract.requiredCapabilities.capabilities];
    const routing: DelegationRoutingReceipt = {
      taskClassification: requiredCapabilities.includes('write') || requiredCapabilities.includes('shell')
        ? 'implementation'
        : requiredCapabilities.includes('read') ? 'research-or-review' : 'general',
      requiredCapabilities,
      compatibilityFilters: [
        'target-resolved',
        'declared-capabilities-checked',
        'input-grants-preflighted',
        'file-claims-checked',
        ...(verificationPlan ? ['verification-sensors-checked'] : []),
        scope ? 'task-scope-per-turn-checked' : 'fixed-session-permissions-used',
        ...(fixedFallback ? ['requested-task-scope-not-enforced'] : []),
      ],
      selectionReason: target.reason,
    };
    const grantedAssetIds = new Set(taskAttempt?.grants.flatMap((grant) => grant.resolvedContentAssetId ? [grant.resolvedContentAssetId] : []) ?? []);
    const handedSources = (taskAttempt
      ? sources.filter((source) => grantedAssetIds.has(source.assetId))
      : sources).map(({ wordReviewViews: _personChoice, ...source }) => source);
    this.dispatchedAtByHandle.set(pendingId, dispatchedAt);
    if (retry) this.retryLinks.set(pendingId, retry);
    const dispatchEvent: DelegationDispatchEvent = {
      resultCompletion: { attemptId: taskAttempt?.attemptId ?? uuidv4(), settledEventId: uuidv4() },
      coordinatorId: this.selfId,
      handle: pendingId,
      requestedAgent: requestedRef,
      agentId: target.id,
      instruction: this.normalizeSharedPaths(instruction),
      contract,
      ...(taskAttempt ? { attemptId: taskAttempt.attemptId } : {}),
      ...(verificationPlan ? { verificationPlan } : {}),
      ...(scope ? { scope } : {}),
      scopeMode: scope ? 'per-turn-requested' : 'fixed-session-permissions',
      ...(fixedFallback ? { requestedScopeNotEnforced: true as const } : {}),
      routing,
      dispatchedAt,
      ...(replacement?.handle ? { replacesHandle: replacement.handle, replacementReason: replacement.reason } : {}),
      ...(replacement?.resume && replacement.handle ? { replacementBasis: 'resume-ref' as const } : {}),
      ...(replacement?.continuation ? { replacementBasis: 'continuation' as const } : {}),
      ...this.pathBasesFor(target.id),
      ...(retry ? { retryOfHandle: retry.retryOfHandle, retryStage: retry.retryStage } : {}),
      ...originFields(dispatchOrigin),
    };
    let resolveAdmission!: (admitted: boolean) => void;
    const admission = new Promise<boolean>(resolve => { resolveAdmission = resolve; });
    void promise.then(() => resolveAdmission(false), () => resolveAdmission(false));
    const publishDispatchReceipt = () => {
      if (dispatchReceiptPublished) return;
      dispatchReceiptPublished = true;
      // v0.9.101 (G3): admission spends the resume_ref and records the replacement in this one step. A ref voided
      // meanwhile by Stop is not spent, and this dispatch then replaces nothing.
      if (replacement?.resume) {
        if (replacement.resume.reservation.spend(pendingId)) {
          this.noteResumedReplacement(replacement.handle, pendingId, replacement.reason);
          replacement.resume.onAdmitted?.(pendingId);
          if (!replacement.handle && replacement.resume.reservation.preparationHandle) {
            dispatchEvent.resumesPreparationHandle = replacement.resume.reservation.preparationHandle;
          }
          // v0.9.101 (H2b): in the same step, the kept draft becomes the new attempt's, in its owner's file tools.
          const adoption = replacement.resume.adoption;
          if (adoption && taskAttempt && adoption.custodian.adopt(adoption.draft.attemptId, adoption.draft.draftName, taskAttempt.attemptId,
            { digests: adoption.draft.inputDigests.map((digest) => ({ ...digest })), check: adoption.checkSource }, adoption.draft.tool)) {
            this.taskInputResolver?.carryInputReads(adoption.draft.attemptId, taskAttempt.attemptId);
          }
        } else {
          delete dispatchEvent.replacesHandle;
          delete dispatchEvent.replacementReason;
          delete dispatchEvent.replacementBasis;
        }
      }
      this.onDelegationDispatched?.(dispatchEvent);
      resolveAdmission(true);
      if (deferredInterruption) {
        this.onDelegationInterrupted?.(deferredInterruption);
        deferredInterruption = undefined;
      }
    };
    let admitted = !this.waitForTaskAdmission;
    if (this.waitForTaskAdmission) {
      this.notePendingDispatch(dispatchTurn);
      pendingInReceipt = true;
      offAdmitted = this.bus.onType('task.admitted', (message) => {
        // v0.9.102 (Codex's audit of dc03880f, F1): a task queued behind its teammate's other work can start after the
        // coordinator's wait timed out. Its admission still records the delegation and reserves its result, or its
        // finished result would have no identity to be delivered under.
        if (message.from !== target.id || message.to !== this.selfId || message.correlationId !== pendingId || admitted || cancelled || executionEnded || (settled && !timedOut)) return;
        const metadata = message.payload.metadata;
        if (taskAttempt && metadata?.delegationAttemptId === taskAttempt.attemptId && typeof metadata.turnId === 'string')
          workerTurnId = metadata.turnId;
        admitted = true;
        pendingInReceipt = false;
        offAdmitted();
        this.noteAcceptedDispatch(dispatchTurn);
        dispatchEvent.started = true;
        publishDispatchReceipt();
      });
    }
    this.dispatchReceipts.set(pendingId, { agentId: target.id, requestedAgent: ref });
    this.mcpCall.getStore()?.dispatched(pendingId);
    if (replacement?.resume) {
      const resume = replacement.resume;
      resume.bound = true;
      // An attempt that ends without being admitted leaves the ref unused.
      void promise.then(() => { if (!dispatchReceiptPublished) resume.reservation.release(); });
    }
    this.bus.send(
      this.selfId,
      target.id,
      'task.assign',
      {
        instruction: this.normalizeSharedPaths(instruction),
        // A declared file remains a task pointer/ownership fact, never a filesystem grant. The receiving
        // SessionManager already carries this through to TurnAttachments for both backend prompt builders.
        ...(files !== undefined ? { files: [...files] } : {}),
        ...(scope ? { taskScope: scope } : {}),
        ...(fixedFallback ? { requestedScopeNotEnforced: true as const } : {}),
        ...(verificationPlan ? { verificationPlan } : {}),
        ...(taskAttempt ? { taskAttempt } : {}),
        // An explicit empty list is meaningful: it tells a current-version delegate that no user source
        // was supplied, so a task that depends on one must report that gap rather than web-searching.
        delegationContentSources: handedSources,
      },
      'high',
      pendingId,
    );
    if (!this.waitForTaskAdmission) {
      this.noteAcceptedDispatch(dispatchTurn);
      publishDispatchReceipt();
    }

    if (settled && !admitted) {
      return { ok: false, error: 'the worker was not started by team policy', taskState: 'policy-refused' };
    }

    returnedHandle = true;
    return { ok: true, handle: pendingId, ref: target.id, promise, admission };
  }

  /** v0.9.101 (G3, audit R5): see `DelegationDispatchEvent.pathBases`. */
  private pathBasesFor(agentId: string): Pick<DelegationDispatchEvent, 'pathBases'> {
    const contract = this.cwd ? path.resolve(this.cwd) : undefined;
    const own = this.delegatableRoster().find((entry) => entry.id === agentId)?.workspaceRoot;
    const changes = own ? path.resolve(own) : contract;
    return contract || changes ? { pathBases: { ...(contract ? { contract } : {}), ...(changes ? { changes } : {}) } } : {};
  }

  /** Convert only root-contained absolute paths to workspace-relative form before a worktree handoff. */
  private normalizeSharedPaths(instruction: string): string {
    return normalizeWorkspacePathsInInstruction(instruction, this.cwd);
  }
}

/** This attempt was refused before admission. Only a declared review relation supports this notice. */
function unsentReviewNote(contract?: EffectiveTaskContract): string {
  return contract?.review ? '\nReview not sent for this assignment.' : '';
}

/**
 * True only when a delegated teammate handed back nothing usable — an empty/whitespace turn or the
 * "(teammate returned no output)" placeholder dispatch() substitutes for a blank result. Deliberately
 * narrow: a non-empty answer (including a reviewer's short verdict or an explicit error) is NOT treated
 * as "nothing", so the firm retry only fires on the unambiguous refusal case. Exported for testing.
 */
/** Render host-derived facts compactly enough that a coordinator sees them before selecting a teammate. */
/**
 * Render a teammate's skills, bounded.
 *
 * A roster is read on every coordinator turn, so an unbounded list is a running token cost paid to say the
 * same thing forever. Six names identify a specialist; the rest are a count, and a coordinator that needs
 * the detail is choosing on something the first six did not already settle.
 */
const MAX_LISTED_SKILLS = 6;

function describeSkills(skills: readonly string[] | undefined): string {
  if (!skills || skills.length === 0) {
    return '';
  }
  const shown = skills.slice(0, MAX_LISTED_SKILLS).join(', ');
  const extra = skills.length - MAX_LISTED_SKILLS;
  return `; skills: ${shown}${extra > 0 ? ` (+${extra} more)` : ''}`;
}

/** How many teammates a no-match refusal names. A larger roster is one `list_agents` call away. */
const MAX_REFUSAL_REFERENCES = 8;

/**
 * Said wherever the host sends a coordinator back to `list_agents`. A coordinator's own instructions may tell it
 * to list the team once and never again, and a prompt its user wrote is not the host's to change; without this
 * sentence the two would contradict each other and the model would pick one.
 */
const NO_MATCH_LOOKUP_EXCEPTION = 'That lookup is the exception to any instruction to list the team only once.';

/** v0.9.99: the targets, write folders, effect and sensors a task declared, for the similar-task comparison. */
function similarTaskFieldsOf(contract?: EffectiveTaskContract, files?: readonly string[], scope?: DelegationTaskScope): SimilarTaskFields {
  const writeScope = contract?.effects.writeScope ?? scope;
  const writeFolders = (writeScope?.folderAccess ?? [])
    .filter((grant) => grant.permission === 'readwrite')
    .map((grant) => grant.path);
  if (!contract) return { targets: [...(files ?? [])], writeFolders };
  const targets = [
    ...contract.inputs.map((input) => input.kind === 'workspacePath' ? input.path
      : input.kind === 'upstreamArtifact' ? `artifact:${input.artifactId}` : `asset:${input.assetId}`),
    ...contract.effects.readFiles,
  ];
  return {
    targets,
    writeFolders,
    effect: contract.effects.expectedFileEffect,
    sensors: [...(contract.verificationPlan?.sensors ?? [])],
  };
}

/** The first line of a candidate snapshot; a turn's context holds it at most once. */
export const CANDIDATE_SNAPSHOT_HEADER = '[Team candidates for this request, supplied by UnodeAi]';

/**
 * The compact candidate set a coordinator receives with a top-level request (v0.9.93). It names every teammate
 * `list_agents` would, with the facts a dispatch is chosen on, so the first provider request can already pick one
 * and no model round is spent rediscovering the roster. It is guidance: the team tools still decide every
 * dispatch. Undefined when there is nobody to delegate to.
 *
 * It is the fast path and never a dead end. A row carries the id, the name and the role, and only the id is one
 * teammate's identity: several teammates may share a role or a name, and the host then chooses among them. When
 * a dispatch matches nobody, or the rows cannot tell two teammates apart, the coordinator is told to read the
 * live roster with `list_agents` rather than guess.
 */
export function candidateSnapshot(entries: readonly TeamRosterEntry[], coordinatorId: string): string | undefined {
  const candidates = entries.filter((entry) => isDispatchCandidate(entry, coordinatorId));
  if (candidates.length === 0) return undefined;
  return [
    CANDIDATE_SNAPSHOT_HEADER,
    'These are the teammates you can dispatch to, as the roster stands for this request. Dispatch straight from',
    'this list; you do not need list_agents first. A teammate starts automatically when you dispatch to it.',
    'To name one particular teammate, give its exact id, copied whole from its row. A name or a role is accepted',
    'too, but more than one teammate may share either, and the host then chooses among them.',
    'If dispatch_task answers that no teammate matches, or two rows share a role or a name and you cannot tell',
    'which one you need, call list_agents and dispatch again with the exact id it shows.',
    NO_MATCH_LOOKUP_EXCEPTION,
    taskScopeGuidance(candidates),
    ...candidates.map(candidateLine),
  ].join('\n');
}

function scopeFallbackNote(member: string, fallback?: true): string {
  return fallback ? `Note: ${member} — ${REQUESTED_SCOPE_NOT_ENFORCED}. Their existing Folder Access applies. ` : '';
}

function appendScopeFallbackNote(text: string, member: string, fallback?: true): string {
  const note = scopeFallbackNote(member, fallback).trim();
  return note && !text.includes(note) ? `${text}\n\n${note}` : text;
}

function candidateLine(entry: TeamRosterEntry): string {
  const capabilities = entry.capabilities;
  const can = capabilities
    ? `; can: ${[capabilities.read && 'read', capabilities.write && 'write', capabilities.shell && 'shell']
        .filter(Boolean).join(', ') || 'nothing'}`
      + `${capabilities.taskScope ? `; task scope: ${capabilities.taskScope}` : ''}`
      + `${capabilities.verificationSensors?.length ? `; sensors: ${capabilities.verificationSensors.join(', ')}` : ''}`
    : '';
  return `- ${entry.id} — ${entry.name} (role: ${entry.role}`
    + `${entry.specialty ? `; specialty: ${entry.specialty}` : ''}${describeSkills(entry.skills)}${can})`;
}

function capabilityFacts(entry: TeamRosterEntry): string {
  const capabilities = entry.capabilities;
  if (!capabilities) {
    return '; task scope: unavailable (a per-assignment folder scope CANNOT be enforced; capability not confirmed). ' + TASK_SCOPE_GUIDANCE;
  }
  const families = capabilities.toolFamilies.length > 0 ? capabilities.toolFamilies.join(', ') : 'none';
  // These are the CONNECTION's tool families, not the agent's effective Folder Access. Extra families
  // (e.g. write yes) are NOT a mismatch for a task that needs less: a read-only audit only requires
  // read/search, so an agent that also has write remains assignable to it. list_agents does not report
  // a Folder Access grant or effective filesystem restriction — do not infer one from these facts.
  // Do not confuse accepting scope intent with enforcing a per-turn boundary.
  const scope = `; task scope: ${capabilities.taskScope ?? 'unavailable'}${capabilities.taskScope === 'per-turn'
        ? ' (a per-assignment folder scope CAN be enforced)'
        : ` (a per-assignment folder scope CANNOT be enforced. ${TASK_SCOPE_GUIDANCE})`}`;
  const backend = capabilities.backend ? `; backend: ${capabilities.backend}` : '';
  const sensors = capabilities.verificationSensors
    ? `; verification sensors: ${capabilities.verificationSensors.length > 0 ? capabilities.verificationSensors.join(', ') : 'none'}`
    : '';
  const commands = capabilities.commandAvailability ? `; ${commandCapabilityText(capabilities.commandAvailability)}` : '';
  return `${backend}${scope}${sensors}${commands}; connection capabilities: shell ${capabilities.shell ? 'yes' : 'no'}, write ${capabilities.write ? 'yes' : 'no'}, ` +
    `read ${capabilities.read ? 'yes' : 'no'}, tool families: ${families} (these are connection tool ` +
    `families, NOT Folder Access — list_agents does not report an agent's Folder Access grant or ` +
    `effective filesystem restriction; an extra capability, e.g. write yes, is NOT a mismatch for a ` +
    `read-only task: with read/search available the agent IS assignable to a read-only audit)`;
}

/** Unicode code points, rather than JavaScript's UTF-16 code units, are the public partial-delivery unit. */
function unicodeCharacterCount(value: string): number {
  return [...value].length;
}

function unicodePrefix(value: string, count: number): string {
  return [...value].slice(0, count).join('');
}

/** Framing is model prose; receipt content is host-owned and always arrives after it unchanged. */
function frameReceiptContent(framing: string, content: string): string {
  return framing ? `${framing}\n\n${content}` : content;
}

/** The advertised proposal shape. Runtime compilation is stricter and rejects every unknown field. */
function taskContractParameter(scopeGuidance: string): Record<string, unknown> {
  const provenance = {
    type: 'object', additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: ['user-turn', 'workspace', 'upstream-artifact', 'coordinator-declared'] },
      source_refs: { type: 'array', items: { type: 'string' } },
    },
    required: ['kind', 'source_refs'],
  };
  return {
    type: 'object',
    additionalProperties: false,
    description: 'Untrusted task proposal compiled and enforced by the host. Context is declared as inputs; never paste conversation history. Optional fields are normally left out.',
    properties: {
      version: { type: 'integer', enum: [1, 2], description: 'Use 2 to declare outputs; 1 is the same contract without them.' },
      objective: { type: 'string' },
      expected_deliverable: { type: 'string' },
      effects: {
        type: 'object', additionalProperties: false,
        properties: {
          read_files: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative files the worker should read. Normally empty: name a file only if you already know it. This does not widen write authority.' },
          write_scope: {
            type: 'object',
            additionalProperties: false,
            description: 'Optional per-turn read/write ceiling. Leave it out for an ordinary task; the worker\'s own folder access then applies. Use it to confine a task or to keep parallel tasks apart: read for context-only roots, readwrite only for intended effects. ' + scopeGuidance + ' Mentioning paths in the objective grants nothing.',
            properties: {
              folder_access: {
                type: 'array', minItems: 1,
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    path: { type: 'string', description: 'A folder, or one existing file. A file grants exactly that file: nothing beside it and no new file. An enforced per-turn scope with no readwrite folder gives the worker no command tool.' },
                    permission: { type: 'string', enum: ['read', 'readwrite'] },
                  },
                  required: ['path', 'permission'],
                },
              },
            },
            required: ['folder_access'],
          },
          expected_file_effect: { type: 'string', enum: ['none', 'create', 'modify', 'delete', 'mixed'] },
        },
        required: ['read_files', 'expected_file_effect'],
      },
      inputs: {
        type: 'array',
        description: 'Normally empty. Declare an input only for an attachment, an upstream artifact, or a workspace file whose exact state the task depends on.',
        items: {
          type: 'object',
          description: 'Discriminated by kind. contentAsset needs asset_id (or result_ref, a result reference such as result-3 that you hold) + attempt-start; workspacePath needs path + current/dispatch-snapshot (a path outside the workspace is named by its absolute path; the teammate still needs read access to it); upstreamArtifact needs artifact_id + artifact-ready.',
          properties: {
            input_id: { type: 'string' },
            kind: { type: 'string', enum: ['contentAsset', 'workspacePath', 'upstreamArtifact'] },
            purpose: { type: 'string' },
            required: { type: 'boolean' },
            provenance,
            freshness: { type: 'string', enum: ['attempt-start', 'current', 'dispatch-snapshot', 'artifact-ready'] },
            asset_id: { type: 'string' },
            word_views: { type: 'array', items: { type: 'string', enum: ['accepted', 'original', 'markup'] },
              description: 'Optional on a contentAsset input. List only the Word views the person selected on this attachment.' },
            result_ref: { type: 'string', description: 'contentAsset only, instead of asset_id: a result reference you hold. The teammate gets that source.' },
            path: { type: 'string' },
            artifact_id: { type: 'string' },
          },
          required: ['input_id', 'kind', 'purpose', 'required', 'provenance', 'freshness'],
        },
      },
      outputs: {
        type: 'array',
        description: 'Version 2 only, optional. The files or folders the task is to leave, so the host can check them. A requirement, not a grant: it gives no write access. With a write_scope, each required output must be inside a readwrite entry, or the dispatch is refused as invalid-task-scope; without one, the teammate\'s own access applies. A path outside the workspace is named by its absolute path.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            output_id: { type: 'string' },
            path: { type: 'string' },
            kind: { type: 'string', enum: ['file', 'directory'] },
            required: { type: 'boolean' },
          },
          required: ['output_id', 'path', 'kind', 'required'],
        },
      },
      constraints: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: { text: { type: 'string' }, basis_refs: { type: 'array', items: { type: 'string' } } },
          required: ['text'],
        },
      },
      coordinator_brief: {
        type: 'object', additionalProperties: false,
        description: 'Optional bounded orientation for the delegate: established conclusions, inputs and the remaining action, not a request to rediscover them. It is a coordinator claim, not a host fact; it never replaces reading granted inputs or collecting evidence.',
        properties: {
          text: { type: 'string' },
          basis_refs: { type: 'array', items: { type: 'string' } },
        },
        required: ['text'],
      },
      dependencies: { type: 'array', items: { type: 'string' } },
      review: {
        type: 'object', additionalProperties: false,
        description: 'Optional explicit review relation. input_id must name one required upstreamArtifact input, or one required workspacePath input with freshness current. For a workspace file the host binds the file as it is at dispatch and closes the review only while it is unchanged; after a change, dispatch a new review. The reviewer ends the review with close_assignment and review_evidence, which numbers its findings for your decisions and rechecks: do not tell it to put its findings only in its reply. The host derives every other fact.',
        properties: {
          input_id: { type: 'string' },
          recheck: { type: 'array', items: { type: 'string' },
            description: 'Optional: findings of earlier reviews of this request this review checks again after a fix, each written "<reviewHandle>#F<n>" as that review\'s result numbers it. Only a new review like this one can close a fixed finding; sending the old review back for rework cannot.' },
        },
        required: ['input_id'],
      },
      fixes: { type: 'array', items: { type: 'string' },
        description: 'Optional: findings of earlier reviews of this request this task is dispatched to fix, each written "<reviewHandle>#F<n>".' },
      verification_plan: verificationPlanParameter(),
      required_capabilities: {
        type: 'object', additionalProperties: false,
        properties: {
          version: { type: 'integer', enum: [1] },
          capabilities: { type: 'array', items: { type: 'string', enum: ['read', 'write', 'shell'] } },
        },
        required: ['version', 'capabilities'],
      },
      execution_strategy: { type: 'string', enum: ['delegate-preferred', 'delegate-required', 'coordinator-only'], description: 'Defaults to delegate-preferred when omitted.' },
      delivery: deliveryParameter(),
    },
    required: ['version', 'objective', 'effects', 'inputs', 'required_capabilities'],
  };
}

/**
 * v0.9.97: how a long deliverable is delivered. The coordinator decides when it dispatches, from what it already
 * knows: no extra call decides whether a task is long.
 */
function deliveryParameter(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    description: 'Optional. Leave it out for an ordinary task: the worker returns one final reply. Set mode "incremental" '
      + 'before the work starts when the deliverable is long (more than about 3,000 words of output, or two minutes of '
      + 'writing), or when the user asked for it in batches: the worker then saves each completed section with '
      + 'save_task_checkpoint, and you read them with read_saved_batches. It grants no permission, budget or time.',
    properties: {
      mode: { type: 'string', enum: ['single', 'incremental'] },
      sections: {
        type: 'array',
        description: 'Required for incremental: the expected sections, in order. Articles: one complete section each (about 800-1,200 words); code or other work: one logical unit each.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            key: { type: 'string', description: 'Stable lowercase key, for example "intro" or "part-2".' },
            title: { type: 'string' },
          },
          required: ['key'],
        },
      },
      batch_target: { type: 'string', description: 'Optional per-batch target, for example "one complete section, about 1,000 words".' },
      final_acceptance: { type: 'string', description: 'Optional: what makes the whole deliverable acceptable.' },
      time_budget_minutes: { type: 'integer', description: 'Optional stated time budget, shown to the worker. The host neither enforces nor extends it.' },
    },
    required: ['mode'],
  };
}

function contractIncludesWordText(contract: EffectiveTaskContract): boolean {
  return contract.inputs.some(input => input.kind === 'contentAsset' && input.wordViews?.length);
}

/** Write claims derive from the same contract field that defines writable effects. Read files never imply writes. */
function contractWriteClaims(contract: EffectiveTaskContract): string[] {
  return contract.effects.writeScope?.folderAccess
    .filter((grant) => grant.permission === 'readwrite')
    .map((grant) => grant.path) ?? [];
}

/** A content-free task contract. The declaration selects sensors; it can never carry a command to run. */
function verificationPlanParameter(): Record<string, unknown> {
  return {
    type: 'object',
    description: 'Optional verification contract selected before the teammate starts. Choose only deterministic host-observed sensors. An empty sensors array is valid and explicitly reports no applicable sensor; it is never treated as a failed check.',
    properties: {
      sensors: {
        type: 'array',
        description: 'Ordered required sensors for this task. Each must be host-observed before the task receives a verified verdict.',
        items: { type: 'string', enum: ['command-exit-zero', 'editor-diagnostics-clean', 'recorded-file-effect', 'run-checks'] },
      },
      none_applies: {
        type: 'string',
        enum: ['report-no-applicable-sensor'],
        description: 'Required policy for a task with no applicable sensor.',
      },
    },
    required: ['sensors', 'none_applies'],
  };
}

/** Validate coordinator-supplied scope before it crosses the message bus. */
function parseDelegationTaskScope(value: unknown): { scope?: DelegationTaskScope; error?: string } {
  if (value === undefined) {
    return {};
  }
  const rawFolderAccess = value && typeof value === 'object'
    ? (value as Record<string, unknown>).folderAccess
    : undefined;
  if (!Array.isArray(rawFolderAccess)) {
    return { error: 'scope.folderAccess must be a non-empty array of { path, permission } entries.' };
  }
  const grants: unknown[] = rawFolderAccess;
  if (grants.length === 0) {
    return { error: 'scope.folderAccess must not be empty.' };
  }
  const folderAccess: DelegationTaskScope['folderAccess'] = [];
  for (const item of grants) {
    if (!item || typeof item !== 'object') {
      return { error: 'each scope folder must be an object.' };
    }
    const candidate = item as Record<string, unknown>;
    const path = typeof candidate.path === 'string' ? candidate.path.trim() : '';
    const permission = candidate.permission;
    if (!path || (permission !== 'read' && permission !== 'readwrite')) {
      return { error: 'each scope folder needs a non-empty path and permission "read" or "readwrite".' };
    }
    folderAccess.push({ path, permission });
  }
  return { scope: { folderAccess } };
}

export function returnedNothing(result: string): boolean {
  const t = (result ?? '').trim();
  return t === '' || t === '(teammate returned no output)';
}

/** A dispatch that delivered an empty reply: its typed attempts, or none for a record from before typed outcomes. */
interface EmptyDelivery {
  attempts?: readonly EmptyReplyAttempt[];
}

/** The observed facts of the last empty reply for a coordinator message; nothing for a record without them. */
/**
 * v0.9.93: the typed link of a host retry to the attempt it retries. Without the earlier attempt's handle there
 * is nothing to point at, and the retry is recorded as an attempt of its own rather than linked by a guess.
 */
function retryLinkTo(retryOfHandle: string, retryStage: RetryStage): RetryLink | undefined {
  return retryOfHandle ? { retryOfHandle, retryStage } : undefined;
}

function emptyReplyFacts(empty: EmptyDelivery): string {
  return empty.attempts?.length ? ` Last reply: ${describeEmptyReply(empty.attempts)}` : '';
}

/** The worker's typed delivery outcome from its terminal message metadata (v0.9.90 §7); absent on legacy records. */
function responseOutcomeOf(metadata: unknown): TurnResponseOutcome | undefined {
  return metadata && typeof metadata === 'object'
    ? parseResponseOutcome((metadata as { responseOutcome?: unknown }).responseOutcome)
    : undefined;
}

function noEvidenceRecord(
  outcome: DelegationOutcome,
  completionState: DelegationCompletionState = 'not-observed',
): DelegationEvidenceRecord {
  return {
    outcome,
    completionState,
    changedFiles: [],
    hadToolActions: false,
    verification: { ran: false, passed: false },
    unrecordedWrites: false,
  };
}

/** The host's evaluation of the checks a task declared, in the words the standing-work projection counts. */
function declaredCheckOf(evidence: DelegationEvidenceRecord | undefined): DeclaredCheckState | undefined {
  switch (evidence?.verificationPlanStatus) {
    case 'satisfied': return 'passed';
    case 'failed': return 'failed';
    case 'not-run': return 'not-run';
    case 'no-applicable-sensor': return 'not-applicable';
    default: return undefined;
  }
}

function isSessionStatus(value: unknown): value is SessionStatus {
  return value === 'stopped' || value === 'starting' || value === 'consent_required'
    || value === 'idle' || value === 'running' || value === 'error' || value === 'stopping';
}

function readReceiptStateFor(
  requiredInputCount: number | undefined,
  readNotObservedCount: number | undefined,
): DelegationReadReceiptState {
  if (!requiredInputCount) return 'not-applicable';
  if (readNotObservedCount === undefined || readNotObservedCount >= requiredInputCount) return 'none-observed';
  if (readNotObservedCount === 0) return 'all-observed';
  return 'partially-observed';
}

/**
 * Progress prose is not evidence. Only SessionManager's host-authored marker, emitted alongside an
 * observed worker tool action, can renew a blocking wait. This keeps a talkative/stuck model from
 * turning the deadline into an unbounded lease by repeatedly saying it is still working.
 */
function isObservedDelegationProgress(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') { return false; }
  const progress = (metadata as Record<string, unknown>).progress;
  if (!progress || typeof progress !== 'object') { return false; }
  const record = progress as Record<string, unknown>;
  return record.source === 'tool' && record.observed === true;
}

/**
 * Convert the backend-only evidence payload back into a narrow, defensive shape. Message metadata
 * can come from an older backend or an external client, so it is treated as untrusted input here.
 */
function delegationEvidenceFromMetadata(metadata: unknown): DelegationTurnEvidence | undefined {
  if (!metadata || typeof metadata !== 'object') { return undefined; }
  const candidate = (metadata as Record<string, unknown>).delegationEvidence;
  if (!candidate || typeof candidate !== 'object') { return undefined; }
  const value = candidate as Record<string, unknown>;
  const verification = value.verification && typeof value.verification === 'object'
    ? value.verification as Record<string, unknown>
    : undefined;
  const contextGaps = Array.isArray(value.contextGaps)
    ? value.contextGaps.flatMap((raw): TaskContextGap[] => {
        if (!raw || typeof raw !== 'object') return [];
        const gap = raw as Record<string, unknown>;
        const reason = gap.reason;
        if (typeof gap.attemptId !== 'string' || typeof gap.contractId !== 'string' || typeof gap.inputId !== 'string'
          || typeof gap.purpose !== 'string' || typeof gap.reportedAt !== 'string'
          || (reason !== 'missing' && reason !== 'expired' && reason !== 'outside-task-scope' && reason !== 'unreadable')) return [];
        return [{ attemptId: gap.attemptId, contractId: gap.contractId, inputId: gap.inputId, reason, purpose: gap.purpose.slice(0, 1_000), reportedAt: gap.reportedAt }];
      })
    : [];
  const taskArtifacts = Array.isArray(value.taskArtifacts)
    ? value.taskArtifacts.flatMap((raw): ReadyTaskArtifact[] => {
        if (!raw || typeof raw !== 'object') return [];
        const artifact = raw as ReadyTaskArtifact;
        if (typeof artifact.artifactId !== 'string' || typeof artifact.contentAssetId !== 'string'
          || typeof artifact.producerAttemptId !== 'string' || typeof artifact.producerAgentId !== 'string'
          || artifact.state !== 'artifact-ready') return [];
        return [{
          ...artifact,
          delegableByAgentIds: Array.isArray(artifact.delegableByAgentIds) ? artifact.delegableByAgentIds.filter((id): id is string => typeof id === 'string') : [],
          provenance: Array.isArray(artifact.provenance) ? artifact.provenance : [],
        }];
      })
    : [];
  const inputGrants = Array.isArray(value.inputGrants)
    ? value.inputGrants.flatMap((raw): InputGrant[] => {
        if (!raw || typeof raw !== 'object') return [];
        const grant = raw as Record<string, unknown>;
        if (typeof grant.attemptId !== 'string' || typeof grant.agentId !== 'string'
          || typeof grant.inputId !== 'string' || typeof grant.sourceRef !== 'string'
          || typeof grant.suppliedAt !== 'string'
          || (grant.kind !== 'contentAsset' && grant.kind !== 'workspacePath' && grant.kind !== 'upstreamArtifact')) return [];
        return [{
          attemptId: grant.attemptId,
          agentId: grant.agentId,
          inputId: grant.inputId,
          kind: grant.kind,
          sourceRef: grant.sourceRef,
          ...(typeof grant.resolvedContentAssetId === 'string' ? { resolvedContentAssetId: grant.resolvedContentAssetId } : {}),
          suppliedAt: grant.suppliedAt,
          ...(typeof grant.reachableAt === 'string' ? { reachableAt: grant.reachableAt } : {}),
          ...(typeof grant.readAt === 'string' ? { readAt: grant.readAt } : {}),
        }];
      })
    : [];
  return {
    hadToolActions: value.hadToolActions === true,
    changedFiles: Array.isArray(value.changedFiles)
      ? [...new Set(value.changedFiles.filter((path): path is string => typeof path === 'string' && path.trim().length > 0))]
      : [],
    unrecordedWrites: value.unrecordedWrites === true,
    ...(typeof value.refusedEffects === 'number' && Number.isSafeInteger(value.refusedEffects) && value.refusedEffects > 0
      ? { refusedEffects: value.refusedEffects }
      : {}),
    verification: verification
      ? {
          ran: verification.ran === true,
          passed: verification.passed === true,
          command: typeof verification.command === 'string' ? verification.command : undefined,
          source: verification.source === 'run-checks' || verification.source === 'command-exit-zero' || verification.source === 'completion-gate'
            ? verification.source : undefined,
        }
      : undefined,
    diagnostics: value.diagnostics && typeof value.diagnostics === 'object'
      ? {
          observed: (value.diagnostics as Record<string, unknown>).observed === true,
          clean: (value.diagnostics as Record<string, unknown>).clean === true,
        }
      : undefined,
    ...(contextGaps.length ? { contextGaps } : {}),
    ...(taskArtifacts.length ? { taskArtifacts } : {}),
    ...(inputGrants.length ? { inputGrants } : {}),
  };
}

/**
 * Decide a delegation outcome from framework records, not from the teammate's prose. Only a recorded
 * write with an observed successful check is verified. Read-only tool activity is explicitly not a
 * delivery verdict: the framework has no mechanical accept/reject surface for its substantive result.
 */
export function classifyDelegationEvidence(
  reply: string,
  evidence?: DelegationTurnEvidence,
  verificationPlan?: VerificationPlan,
  completionState: DelegationCompletionState = 'complete',
  responseOutcome?: TurnResponseOutcome,
): DelegationEvidenceRecord {
  const changedFiles = [...new Set(evidence?.changedFiles ?? [])];
  const verification = evidence?.verification ?? { ran: false, passed: false };
  const hadToolActions = evidence?.hadToolActions === true;
  const planEvaluation = evaluateVerificationPlan(verificationPlan, evidence);

  let outcome: DelegationOutcome;
  // Evidence proves that a mechanism ran, not that anything reached the coordinator. A non-empty reply
  // is the smallest mechanical delivery signal, but deliberately never becomes a quality or delivery
  // assertion here: parsing that question would replace a mechanical fact with an LLM-style judgment.
  // A typed empty reply is no delivery even when the host appended its own text to it (v0.9.90 §7).
  if (responseOutcome?.kind === 'empty-reply' || returnedNothing(reply)) {
    outcome = 'no-evidence';
  } else if (!hadToolActions) {
    outcome = 'no-evidence';
  } else if (verificationPlan) {
    outcome = planEvaluation.status === 'no-applicable-sensor'
      ? 'no-applicable-sensor'
      : planEvaluation.status === 'satisfied'
        ? 'verified'
        : planEvaluation.status === 'failed'
          ? 'verification-failed'
          : 'replied-not-verified';
  } else if (changedFiles.length > 0 || evidence?.unrecordedWrites) {
    // The observed exit status remains ledger evidence, but an undeclared task does not receive a green
    // verdict from a command name or from a command that happened to exit zero.
    outcome = 'replied-not-verified';
  } else if (changedFiles.length === 0 && !evidence?.unrecordedWrites) {
    // There is recorded activity, but no mechanical evidence surface can say whether the answer actually
    // delivered the requested research/review result. Keep this neutral instead of a green delivery claim.
    outcome = 'tool-activity-recorded';
  } else {
    // A future evidence source may supply a mutation state not covered above; remain conservative.
    outcome = 'replied-not-verified';
  }

  return {
    outcome, completionState, changedFiles, hadToolActions, verification,
    unrecordedWrites: evidence?.unrecordedWrites === true,
    ...(evidence?.refusedEffects ? { refusedEffects: evidence.refusedEffects } : {}),
    ...(verificationPlan ? {
      verificationPlan,
      verificationPlanStatus: planEvaluation.status === 'not-declared' ? undefined : planEvaluation.status,
      verificationSensors: planEvaluation.sensors,
    } : {}),
    ...(evidence?.contextGaps?.length ? { contextGaps: evidence.contextGaps.map((gap) => ({ ...gap })) } : {}),
    ...(evidence?.taskArtifacts?.length ? { taskArtifacts: evidence.taskArtifacts.map((artifact) => ({ ...artifact })) } : {}),
    ...(evidence?.inputGrants?.length ? { inputGrants: evidence.inputGrants.map((grant) => ({ ...grant })) } : {}),
    ...(responseOutcome && responseOutcome.kind !== 'reply' ? { responseOutcome } : {}),
  };
}

/**
 * The verification line of the evidence. The record keeps the last run the host observed. When that was a command
 * the teammate ran, it is named as a command, never as run_checks.
 */
function verificationEvidenceLine(verification: DelegationEvidenceRecord['verification']): string {
  const command = verification.command ? ` (${verification.command})` : '';
  if (verification.source === 'command-exit-zero') {
    return `the last recorded run was a command${command}, not run_checks; it ${verification.passed ? 'exited 0' : 'did not exit 0'} (framework recorded).`;
  }
  return verification.passed
    ? `run_checks${command} passed (framework recorded).`
    : verification.ran
      ? 'run_checks ran but did not pass (framework recorded).'
      : 'run_checks was NOT run (framework recorded).';
}

/** What the coordinator does with a review's result: the checks it ran are not run again for it. */
const REVIEW_RESULT_DECISION = 'Decide on its findings without running its checks again for it; only a change it '
  + 'made to the work it reviewed needs another reviewer.';

/**
 * v0.9.102 (R4; design 6, 6.1): a review whose file changed before it settled. It still delivers: nothing is held,
 * and the coordinator keeps every decision. The line says that the review does not cover the content there now, who
 * the host saw change it, and that only that file needs checking again.
 */
function reviewTargetChangeLine(change: ReviewTargetChangeAtSettlement): string {
  return `review target changed: ${change.detail} This review covers that file only as it was dispatched, so the version `
    + 'there now is not independently reviewed. '
    + (change.changedByTeammate
      ? 'The file changes recorded for this teammate include that file: its own review does not cover its change. '
      : 'No file change recorded for this teammate is that file: another teammate, a command or an edit outside UnodeAi changed it. ')
    + 'Check only that file again: dispatch a review of it as it is now to a teammate who did not change it, or deliver '
    + 'this result and say that the changed version is not independently reviewed.';
}

/**
 * v0.9.102 (field fix 4): the outcomes a missing required output turns into `verification-failed` for a completed
 * attempt. One that already says the work is not done (no evidence, an unread required input, a timeout) stays.
 */
const OUTPUT_GAP_FAILS = new Set<DelegationOutcome>(['verified', 'no-applicable-sensor', 'tool-activity-recorded', 'replied-not-verified']);

/**
 * v0.9.102 (field fix 4): the record with its required-output gap. When it fails the attempt, a declared
 * `recorded-file-effect` sensor that passed on some other file fails too: that sensor stands for the task's file effect,
 * and the contract names where it is.
 */
function withRequiredOutputGap(evidence: DelegationEvidenceRecord, gap: RequiredOutputGap, fails: boolean): DelegationEvidenceRecord {
  if (!fails) return { ...evidence, requiredOutputGap: gap };
  const sensors = evidence.verificationSensors?.map((sensor) =>
    sensor.kind === 'recorded-file-effect' && sensor.status === 'passed' ? { ...sensor, status: 'failed' as const } : sensor);
  return {
    ...evidence,
    outcome: 'verification-failed',
    requiredOutputGap: gap,
    ...(sensors ? { verificationSensors: sensors } : {}),
    ...(sensors?.some((sensor) => sensor.status === 'failed') ? { verificationPlanStatus: 'failed' as const } : {}),
  };
}

/** Frame a teammate's reply with the evidence record the PM must act on. */
export function formatDelegationEvidence(reply: string, evidence: DelegationEvidenceRecord,
  review?: { handle: string; capture: ReviewReportCapture }): string {
  const changed = evidence.changedFiles.length > 0
    ? evidence.changedFiles.join(', ')
    : '(none recorded)';
  const verification = verificationEvidenceLine(evidence.verification);
  const lines = [
    `[delegation: ${evidence.outcome}]`,
    `completion state (host observed): ${evidence.completionState}.`,
    `changed files (recorded): ${changed}`,
    `tool actions (recorded): ${evidence.hadToolActions ? 'yes' : 'no'}.`,
    `verification: ${verification}`,
  ];
  if (evidence.verificationPlan) {
    lines.push(`verification plan (declared before task): ${formatVerificationPlan(evidence.verificationPlan)}.`);
    lines.push(`verification plan result: ${evidence.verificationPlanStatus ?? 'not observed'}.`);
  }
  if (evidence.unrecordedWrites) {
    lines.push('evidence gap: a potentially mutating native tool ran without a CheckpointRecorder file record.');
  }
  // v0.9.103 (field smoke of d71485c5): an output a command made is there; who wrote it is not recorded.
  for (const output of evidence.outputsObservedOnDisk ?? []) {
    lines.push(`[required output observed on disk] "${output.outputId}" is at ${output.path}: it was created or changed there `
      + 'after this task was dispatched, not by a file tool (for example by a command), so who wrote it is not recorded.');
  }
  // v0.9.102 (field fix 4): said plainly, with both places, so the coordinator never tells the user the wrong folder.
  for (const output of evidence.requiredOutputGap?.missing ?? []) {
    const written = evidence.requiredOutputGap!.written;
    lines.push(`[task state: required-output-not-written] required output "${output.outputId}" not written at ${output.path}; `
      + (written.length ? `written instead: ${written.join(', ')}.` : 'no file change was recorded for this task.'));
  }
  if (typeof evidence.requiredInputCount === 'number' && typeof evidence.requiredInputReadNotObservedCount === 'number') {
    lines.push(`[required input receipts] declared ${evidence.requiredInputCount}; read receipt not observed ${evidence.requiredInputReadNotObservedCount}.`);
    if (evidence.requiredInputCount > 0 && evidence.requiredInputReadNotObservedCount === evidence.requiredInputCount) {
      lines.push('[task state: required-input-read-not-observed] No structured read receipt was observed for any declared required input. This is a sensor boundary, not a claim that bytes were not read.');
    }
  }
  const coverage = evidence.reviewEvidence?.state === 'citations-checked'
    ? reviewDocumentCoverageLine(evidence.reviewEvidence.receipt.reportedCoverage, evidence.reviewDocumentDelivery) : undefined;
  if (coverage) lines.push(coverage.summary);
  if (evidence.documentReads) lines.push(...formatTaskDocumentEvidence(evidence.documentReads, true));
  for (const gap of evidence.contextGaps ?? []) {
    lines.push(`[task state: context-gap] input ${gap.inputId}; reason ${gap.reason}; purpose: ${gap.purpose}. `
      + (gap.reason === 'unreadable' ? ' The host observed a read failure; supply, re-scope, or escalate this declared input.' : ' Supply, re-scope, or escalate this declared input.'));
  }
  for (const artifact of evidence.taskArtifacts ?? []) {
    lines.push(`[artifact-ready] ${artifact.artifactId}; declare it as an upstreamArtifact input and dependency before any downstream can read it.`);
  }
  for (const grant of evidence.inputGrants ?? []) {
    if (evidence.documentReads?.inputs.some(input => input.inputId === grant.inputId)) continue;
    lines.push(`[input receipt] ${grant.inputId}: supplied yes; reachable ${grant.reachableAt ? 'yes' : 'no'}; read receipt ${grant.readAt ? 'observed' : 'not-observed'}.`);
  }
  // v0.9.94: a review says whether its findings rest on citations the host checked, or on prose alone.
  if (evidence.reviewEvidence) {
    lines.push(describeReviewEvidenceState(evidence.reviewEvidence));
  }
  // v0.9.106: the findings themselves, numbered by the host, so the coordinator can name each in its decision.
  const findingsBlock = review ? renderReviewFindingsBlock(review.handle, review.capture) : '';
  if (findingsBlock) lines.push(findingsBlock);
  if (evidence.reviewTargetChange) {
    lines.push(reviewTargetChangeLine(evidence.reviewTargetChange));
  }
  if (evidence.responseOutcome?.kind === 'empty-reply') {
    const attempts = evidence.responseOutcome.attempts.length;
    lines.push(`response (backend observed): empty-reply — ${emptyReplyReason(evidence.responseOutcome.attempts)} after `
      + `${attempts} attempt${attempts === 1 ? '' : 's'}. It is a delivery failure, not completed work.`);
  }
  if (evidence.outcome === 'replied-not-verified') {
    // v0.9.102 (R4; design 1, 6): a review's report, reproduction or test and the checks it ran are its own work. The
    // coordinator decides on its findings; it does not run those checks again for the reviewer. Only an admitted review
    // is known to the host as one; for any other result the coordinator is told what to do if it is one.
    lines.push(evidence.reviewEvidence
      ? 'This is a review: the files it changed and the commands it ran are the reviewer\'s own work. ' + REVIEW_RESULT_DECISION
      : 'Do not mark this step done. Run_checks yourself or send it to the reviewer. If it is a review, the report, '
        + 'reproduction or test it wrote is the reviewer\'s own work. ' + REVIEW_RESULT_DECISION);
  } else if (evidence.outcome === 'verification-failed') {
    lines.push(evidence.requiredOutputGap
      ? 'A required output of the task contract is not where the contract names it. Do not mark this step done, and do '
        + 'not tell the user it was saved there.'
      : 'The declared verification plan ran and did not pass. Do not mark this step done.');
  } else if (evidence.outcome === 'no-applicable-sensor') {
    lines.push('This task declared no applicable mechanical sensor before it started. That is not a failed check and not a green acceptance.');
  } else if (evidence.outcome === 'tool-activity-recorded') {
    lines.push('Tool activity was recorded; delivery was not mechanically checked. Do not treat this as a green acceptance.');
  } else if (evidence.outcome === 'no-evidence') {
    lines.push('No framework-visible work evidence was recorded. Do not mark this step done.');
  } else if (evidence.outcome === 'required-input-read-not-observed') {
    lines.push('No required input was observed read. Do not treat this as an ordinary completed delivery.');
  } else if (evidence.outcome === 'timed-out') {
    lines.push('This dispatch timed out before a result arrived. The teammate may still produce a retained late result; do not mark this step done.');
  }
  return `${lines.join('\n')}\n\n${reply}`;
}

/** A roster status that means "already working a turn" — used to skip loaded-up same-role teammates
 *  when spreading a role delegation. Matches SessionManager's status vocabulary. */
function isBusyStatus(status: string): boolean {
  const s = (status ?? '').toLowerCase();
  return s === 'running' || s === 'starting' || s === 'consent_required';
}

/** A teammate we should not route new work to (truly broken). 'stopped' is NOT here — a stopped agent is
 *  just not-yet-started and auto-starts on assignment, so it's a valid free target, not "unavailable". */
function isUnavailableStatus(status: string): boolean {
  return (status ?? '').toLowerCase() === 'error';
}

/**
 * v0.9.103 slice 2 (§5.5): a terminal result names the questions of its attempt that closed without their answer
 * reaching the teammate, so the coordinator is told on the handle. Empty when there are none.
 */
function undeliveredExchangesNote(metadata: unknown): string {
  const undelivered = (metadata as { taskExchanges?: { undelivered?: unknown } } | undefined)?.taskExchanges?.undelivered;
  if (!Array.isArray(undelivered)) return '';
  const lines = undelivered.flatMap((entry: { exchangeId?: unknown; kind?: unknown; reason?: unknown }) =>
    typeof entry?.exchangeId === 'string' && typeof entry.reason === 'string'
      ? [undeliveredExchangeLine({ exchangeId: entry.exchangeId, kind: entry.kind, reason: entry.reason })]
      : []);
  return lines.length ? `\n\n[exchanges] ${lines.join(' ')}` : '';
}

/** Legacy aliases stay executable for old hosts, but all routes that can create or inspect a dispatch are coordinator-only. */
function isDispatchTool(name: string): boolean {
  return name === 'assign_task'
    || name === 'assign_task_async'
    || name === 'dispatch_task'
    || name === 'continue_task'
    || name === 'reply_to_task'
    || name === 'await_tasks'
    || name === 'collect_ready_tasks'
    || name === 'inspect_task_status'
    || name === 'read_saved_batches';
}

function spec(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[]
): ToolSpec {
  // The surrounding migration aliases stay executable for old hosts, but this exact schema is the sole
  // model-facing contract. Keep collection narrow: accepting an agent/instruction here would invite the PM
  // to dispatch or wait by accident rather than inspect a result that has already settled.
  if (name === 'collect_ready_tasks') {
    return {
      type: 'function',
      function: {
        name,
        description: 'Return only task results that are already settled, plus pending handles. Never waits and never holds the PM turn open.',
        parameters: {
          type: 'object',
          properties: {
            handles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional dispatch_task handles. Omit to inspect every task that is ready or still pending.',
            },
          },
          required: [],
        },
      },
    };
  }
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

/** Wall-clock cap for run_checks so a hung/watch-mode verify command can't block the PM indefinitely and
 *  orphan the process (audit #5). On a timeout the whole tree is stopped and observed (v0.9.96). */
const RUN_CHECKS_TIMEOUT_MS = 300_000;
/** The output run_checks shows, head and tail. */
const RUN_CHECKS_MAX_OUTPUT = 8_000;
import { formatClaudeToolCheck, type ClaudeToolCheck } from '../observability/ClaudeToolCheck';

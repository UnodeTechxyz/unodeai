import { legacyTaskDocumentEvidence, parseReviewDocumentDelivery, parseTaskDocumentEvidence } from '../backend/TaskDocumentRead';
import { executionFact, parseOutcomePresentation, type OutcomePresentationV1 } from './AttemptOutcomePresentation';
import { parseInterruptedWork, type InterruptedWork } from '../backend/InterruptedWork';
import { taskTiming } from './TaskTiming';
import { projectStandingWork } from './StandingWork';
import * as path from 'node:path';
import { ordinaryLogMessage } from '../state/PersistenceLane';
import { HostFileCommits, type HostFileCommitFact } from './HostFileCommits';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import {
  CoordinatorTaskStatus,
  DelegationEvidenceRecord,
  DelegationOutcome,
  DelegationDispositionEvent,
  DelegationCancellationEvent,
  CoordinatorCancellationProvenance,
  DelegationInterruptionEvent,
  type DelegationInterruptionReason,
  DelegationRoutingReceipt,
  type FindingRefResolution,
  type UndecidedReviewFinding,
} from '../backend/TeamTools';
import { projectReviewLoop } from './ReviewLoopProjection';
import { RunRequestIndex } from './RunRequestIndex';
import { presentDelegationEvidence, type DelegationEvidencePresentation } from './DelegationEvidencePresentation';
import { sanitizeVerificationPlan, type VerificationPlan } from '../backend/VerificationPlan';
import { parseResponseOutcome } from '../backend/emptyReplyOutcome';
import { parseReviewEvidenceState } from '../backend/ReviewEvidence';
import {
  boundSet, isReviewSetV1, MAX_REVIEW_SETS_PER_DELEGATION, parseFindingDispositions, parseFindingRefText, parseReviewReportCapture,
  parseStoredReviewSet, REVIEW_SET_SCHEMA_VERSION, REVIEW_SET_TEXT_RETAINED_PER_RUN, withoutText,
  type ReviewReportCapture, type ReviewSetV1, type StoredReviewSet,
  MAX_TARGET_EFFECTS_PER_DELEGATION, parseFindingRef, parseReviewTargetEffect, type ReviewFindingRefV1, type ReviewTargetEffectV1,
} from '../backend/ReviewFindings';
import {
  DelegationTaskScope,
  Message,
  type DelegationCompletionState,
  type RunCloseoutCompletionState,
} from '../types';
import { redactDiagnosticText as redactEvidenceText } from '../security/diagnosticRedaction';
import { isDeepStrictEqual } from 'node:util';
export { redactEvidenceText };
import { TurnContextManifest, TurnContextManifestEntry } from '../session/TurnContextManifest';
import { WorkerTaskProgressRecord } from '../session/WorkerTaskProgress';
import {
  MAX_TURN_OUTCOME_COUNT,
  parseTurnOutcomeReceipt,
  sameTurnOutcomeReceipt,
  type TurnOutcomeReceiptV1,
} from '../session/turnOutcomeReceipt';
import type { TurnTiming } from '../session/TurnTiming';
import {
  mergeRunTurnEntries,
  normalizeRunTurnEntries,
  parseRunTurnEntry,
  type RunTurnEnding,
  type RunTurnEntry,
  type RunTurnWork,
} from './RunTurnEntries';
import type { ConnectionKind, PrivacyDomain } from '../routes/RouteContracts';
import { sanitizeContentReceipt, type ContentReceiptObservation } from '../content/ContentReceipt';
import {
  restoreStoredTaskContract,
  isRetryLinkGap,
  parseRetryLink,
  type EffectiveTaskContract,
  type ArtifactReviewObservation,
  type InputGrant,
  type ReadyTaskArtifact,
  type RetryLinkGap,
  type RetryLinkParse,
  type RetryStage,
  type TaskContextGap,
} from '../backend/TaskContract';
import { deliveryPlanProposal } from '../backend/TaskCheckpoints';
import { rejectedRetryLinks } from './RetryTopology';
import { finishedRequiredWork, hasUnfinishedTask, terminalDisposition } from './RunRemaining';
import type { RequestRunObservation } from './RequestCloseout';
import { requestRunObservation } from './RequestRunFacts';
import { mergeStandingResults, parseStandingResult, projectDelegationResult, type StandingResult, type ResultRecovery, type ResultScopeEvent } from '../backend/DelegationResultProjection';
import type { ResultCompletionIdentity } from '../state/DelegationResultMailbox';
import { matchesPmTarget, pmAttempt, pmCancellationStatus, pmClosureOf, pmFingerprint, pmFollowUpBlocked, parsePmClosures, parsePmWakes,
  type PmTaskTarget, type PmTaskClosure, type PmTaskWake, type PmStopReceipt } from './PmTaskClosure';

export const RUN_ACTIVITY_RETAINED_LIMIT = 300;
const RUN_HISTORY_LIMIT = 100;
export const RUN_OWNER_LEASE_MS = 30_000;

export type RunStatus = 'open' | 'closed';
/** The one declared source for persisted run versions. Adding a version changes this union too. */
export const RUN_SCHEMA_VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;
export type RunSchemaVersion = typeof RUN_SCHEMA_VERSIONS[number];
export type RunPermissionKind = 'command-approval' | 'write-approval' | 'web-access-approval' | 'tool-approval' | 'folder-access' | 'mcp-grant' | 'outward-action' | 'security-setting';
/** `expired` is a fail-closed host outcome, never a late human denial. */
export type RunPermissionDecision = 'allowed' | 'denied' | 'expired';
export type RunOutcomeRepairCategory = 'consent-timeout' | 'delegate-empty';
export type RunOutcomeRepairState = 'offered' | 'invoked' | 'unavailable';
export type RunVerdict = 'accepted' | 'accepted-with-exceptions' | 'rejected';
const RUN_VERDICTS = new Set<RunVerdict>(['accepted', 'accepted-with-exceptions', 'rejected']);

/** A human judgement. It is deliberately not a coordinator disposition or a framework outcome. */
export interface RunVerdictEvent {
  verdict: RunVerdict;
  /** A real actor recorded at the time the person gave the verdict. */
  approverId: string;
  recordedAt: string;
  /** The surface showed the host-observed evidence before accepting the verdict. */
  evidenceReviewedAt: string;
  /** Bounded internal audit text; portable evidence exports only this array's length. */
  unresolvedItems: string[];
}

export type RunVerdictWithholdingReason = 'non-human-approver' | 'invalid-shape' | 'invalid-exceptions';

/** Content-free record that a persisted verdict was deliberately not restored as human judgement. */
export interface RunVerdictWithholding {
  reason: RunVerdictWithholdingReason;
  /** Number of accepted verdicts that preceded this rejected persisted value. */
  acceptedVerdictCount: number;
}

export type RunVerdictResolution =
  | { status: 'accepted'; verdict: RunVerdictEvent }
  | { status: 'absent' }
  | { status: 'withheld'; reason: RunVerdictWithholdingReason };

export interface RunActivityItem {
  timestamp: string;
  from: string;
  to: string;
  type: string;
  content: string;
}

/** Identifies one editor window and one extension-host lifetime inside that window. */
/** v0.9.102 (the PM strip): facts only the strip reads about one task; see RunLedger.pmStripFactsOf. */
export interface PmStripTaskFacts {
  /** The first line of the task's instruction, at most 80 characters. */
  label?: string;
  /** This host started the task's current attempt (its dispatch or its rework) in this activation. */
  startedHere: boolean;
  /** Still active and owned by another window whose lease is current. */
  liveElsewhere: boolean;
  /** The task's request (its run) is still open. */
  runOpen: boolean;
}

export interface RunHostIdentity {
  hostInstanceId: string;
  epoch: string;
}

/** A renewable lease prevents one editor window from adopting another window's live worker. */
export interface RunDelegationOwner extends RunHostIdentity {
  heartbeatAt: string;
}

export interface RunLedgerOptions {
  fileCommitFacts?: readonly unknown[];
  saveFileCommitFacts?: (facts: HostFileCommitFact[]) => Promise<readonly string[] | void>;
  host?: RunHostIdentity;
  ownerLeaseMs?: number;
  /**
   * v0.9.93: the turn an agent is running now, if any. Read only when the host itself closes a run, to name the
   * coordinator turn that was active at that moment. Without it such a run has no closing turn, and no outcome
   * card is placed for it.
   */
  activeTurnId?: (agentId: string) => string | undefined;
}

export type RunOwnershipReconciliationBranch =
  | 'owner-missing'
  | 'same-host-current-epoch'
  | 'same-host-older-epoch'
  | 'foreign-owner-lease-active'
  | 'foreign-owner-lease-expired';

export interface RunOwnershipReconciliationDecision {
  handle: string;
  branch: RunOwnershipReconciliationBranch;
  action: 'keep-active' | 'interrupt';
  owner?: RunDelegationOwner;
  heartbeatAgeMs?: number;
}

export interface RunDelegation {
  /** The session host acknowledged starting this dispatch. */
  started?: true;
  /** A placeholder for work that never reached admission. Promotion replaces it with the actual dispatch. */
  pmPending?: 'queued' | 'access';
  /** User closure and held wake parts, independent of result and process evidence. Internal only. */
  pmClosures?: PmTaskClosure[];
  pmWakes?: PmTaskWake[];
  /** Schema 11 internal result authority. No body, no result identities in portable exports. */
  resultHistory?: StandingResult[];
  currentResultRevision?: number;
  resultRecovery?: ResultRecovery;
  outcomePresentationV1?: OutcomePresentationV1;
  resultReservation?: ResultCompletionIdentity;
  handle: string;
  requestedAgent: string;
  agentId: string;
  instruction: string;
  /** Full internal contract. Portable evidence has a separate no-prose allowlist. */
  contract?: EffectiveTaskContract;
  /** Concrete execution identity; grants are bound here rather than to the agent or a TTL. */
  attemptId?: string;
  toolChecks?: ClaudeToolCheck[];
  /**
   * v0.9.101 (G3, audit R5): the absolute folders this task's relative paths are in, as the host knew them at dispatch:
   * its contract's outputs (`contract`) and the files its teammate reports changed (`changes`). Internal.
   */
  pathBases?: { contract?: string; changes?: string };
  /** Content-free verification contract chosen before this task started. */
  verificationPlan?: VerificationPlan;
  dispatchedAt: string;
  temporaryScope?: { readGrants: number; readwriteGrants: number; appliedAt?: string };
  /** Distinguishes host-enforced temporary scope from an ordinary fixed-session dispatch. */
  scopeMode?: 'per-turn-requested' | 'per-turn-enforced' | 'fixed-session-permissions';
  requestedScopeNotEnforced?: true;
  state: 'active' | 'settled' | 'cancelled' | 'interrupted';
  settledAt?: string;
  cancelledAt?: string;
  cancellationReason?: string;
  cancellationProvenance?: CoordinatorCancellationProvenance;
  /** Detection is not presented as the unknown moment work stopped. */
  interruption?: CoordinatorTaskStatus['interruption'];
  /** Process ownership is internal coordination data and is omitted from portable evidence. */
  owner?: RunDelegationOwner;
  /** Result delivery is independent from worker settlement and from mailbox cleanup. */
  delivery?: {
    state: 'pending' | 'delivered';
    observedAt: string;
    via?: 'auto-wake' | 'collect-ready' | 'blocking-tool';
  };
  /** Exact host-resolved destination. The internal pack keeps it; the portable builder classifies it. */
  route?: RunRouteReceipt;
  /** Host routing facts retained for internal audit; portable evidence owns its own allowlist. */
  routing?: DelegationRoutingReceipt;
  /** Content-free digest captured while before/after bytes still existed at the successful write boundary. */
  diffDigest?: RunDiffDigest;
  /** A bounded reason why a complete digest cannot truthfully be claimed for this delegation. */
  diffDigestUnavailable?: RunDiffDigestUnavailableReason;
  evidence?: DelegationEvidenceRecord;
  /** Phase A host-observed progress facts for this one dispatched worker task. */
  progress?: WorkerTaskProgressRecord;
  dispositions: DelegationDispositionEvent[];
  /**
   * v0.9.93: the typed retry link the host wrote when it dispatched this attempt again. Both fields or neither;
   * set once and never changed. Absent on every attempt written before v0.9.93: such attempts are independent,
   * and no chain is inferred for them.
   */
  retryOfHandle?: string;
  retryStage?: RetryStage;
  /** A link that broke a rule was not kept; this is why. The attempt stands alone and the gap stays visible. */
  retryLinkGap?: RetryLinkGap;
  /**
   * v0.9.106: the numbered findings of this delegation's admitted reviews, one set per successful close used, joined
   * to the standing result by host identities. A set written by a newer UnodeAi is kept as it is and not read.
   */
  reviewSets?: StoredReviewSet[];
  /** v0.9.106: a stored set could not be read and was dropped; its findings show as not linked. */
  reviewSetsRecovery?: 'partial';
  /** v0.9.106: the review findings this task was dispatched to fix, as the host resolved them at dispatch. */
  fixesFindings?: ReviewFindingRefV1[];
  /** v0.9.106: host-observed changes to the file this delegation's reviews were bound to, after each was recorded. */
  targetEffects?: ReviewTargetEffectV1[];
  targetEffectsRecovery?: 'partial';
  targetEffectsTruncated?: true;
  /** v0.9.106: when each result revision settled here, by revision. */
  resultSettledAt?: Record<string, string>;
}

export interface RunRefusedDispatch {
  handle?: string;
  requestedAgent: string;
  reason: string;
  recordedAt: string;
  /**
   * v0.9.101 (H2a): `needs-access`: not refused, but kept waiting for access the person had not granted yet.
   * v0.9.106 (retest 3): `not-started`: the teammate's start was refused (no CLI program was chosen, say), so it
   * never took the task.
   */
  taskState?: 'no-executor' | 'policy-refused' | 'not-started' | 'needs-access';
  policyId?: string;
}

/** v0.9.101 (H2a): one thing a request's waiting work needs. Display only: never read back as authority or a target. */
export interface RunAccessNeed {
  /** `File lease.docx`: what the person's item showed. */
  label: string;
  /** The full path as the item showed it, cut at 1024 characters. */
  path: string;
  access: 'read' | 'readwrite';
  /**
   * The step it was needed for: the dispatch, the save of a prepared draft, or (v0.9.101 H2b) the retry of a task that
   * stopped for lack of it.
   */
  step: 'dispatch' | 'save' | 'retry';
  /** The path was longer and was cut. */
  shortened?: true;
  /**
   * v0.9.101 (the access table): the row's state when the marker was last written. Absent in markers written before
   * it: read as not met. A wait that ended keeps the states it had then (R2 §2, `unmetAtClose`).
   */
  state?: 'met' | 'partial' | 'missing' | 'limit';
}

/** v0.9.101 (the access table): what is still missing: every need not recorded as met. */
export function unmetAccessNeeds<T extends { state?: string }>(needs: readonly T[]): T[] {
  return needs.filter((need) => need.state !== 'met');
}

/**
 * v0.9.101 (H2a): how a request's wait for access ended without the work. `hard-limit` (H2b): what it needed is outside a
 * limit no grant can change; nothing waited for a grant after that.
 */
export type RunAccessWaitEnd = 'stopped' | 'abandoned' | 'coordinator-gone' | 'hard-limit' | 'reload';

/**
 * v0.9.101 (H2a): the run's request is waiting for access. Stored, and read back at startup like continuationPending:
 * a reload ends the wait and the outcome names what it was waiting for. While it is open, the coordinator's reply does
 * not close the run. Kept once ended, so the closed run's outcome says how the wait ended.
 */
export interface RunAwaitingAccess {
  since: string;
  updatedAt: string;
  owner?: RunDelegationOwner;
  /** What the request's waiting work needs; at most RUN_ACCESS_NEEDS_LIMIT. Empty once nothing of it waits. */
  needs: RunAccessNeed[];
  /** Needs beyond the limit, not listed. */
  omittedNeeds?: number;
  /** Waiting tasks the coordinator abandoned while others still waited. */
  abandoned?: number;
  ended?: { at: string; reason: RunAccessWaitEnd };
}

export const RUN_ACCESS_NEEDS_LIMIT = 8;
const RUN_ACCESS_PATH_CHARS = 1024;

export interface RunPermissionEvent {
  kind: RunPermissionKind;
  agentId: string;
  decision: RunPermissionDecision;
  recordedAt: string;
  label?: string;
  /** Present only when this receipt records a contemporaneous human decision. */
  approverId?: string;
}

/**
 * A host-observed repair lifecycle entry. The internal record keeps the opaque outcome id so state is
 * correlated to the thing that actually got stuck; portable evidence deliberately omits that identity.
 */
export interface RunOutcomeRepairEvent {
  outcomeId: string;
  category: RunOutcomeRepairCategory;
  state: RunOutcomeRepairState;
  recordedAt: string;
}

export interface RunRouteReceipt {
  /** Registered connection id. May be a machine-local custom-gateway id. */
  routeId: string;
  connectionKind: ConnectionKind;
  /** Exact canonical endpoint. May contain a private gateway hostname. */
  executionDomain: string;
  /** Exact internal privacy-domain identity plus its bounded resolution state. */
  privacyDomain: Pick<PrivacyDomain, 'id' | 'status'>;
}

export interface RunDiffFileHash {
  path: string;
  /** null means the path did not exist at that side of the observed change. */
  beforeContentHash: string | null;
  /** null means the observed operation deleted the file. */
  afterContentHash: string | null;
}

export interface RunDiffDigest {
  algorithm: 'sha256';
  value: string;
  files: RunDiffFileHash[];
}

export type RunDiffDigestUnavailableReason =
  | 'directory-tree-content-not-observed'
  | 'file-content-not-observed'
  | 'unrecorded-write';

export interface RunContextReceipt {
  agentId: string;
  recordedAt: string;
  entries: TurnContextManifestEntry[];
}

/**
 * Durable, content-free record of a bounded consultation. Asset ids (when the class uses one) are host-
 * generated and remapped to document-local ordinals; URL, query, bytes, temp path, transcript text and
 * extracted text are deliberately absent from this type.
 */
export type RunContentReceipt = ContentReceiptObservation & {
  agentId: string;
  recordedAt: string;
};

/**
 * v0.9.91: one turn's outcome receipt as a run keeps it. Upserted by receipt id: the same receipt again is a no-op,
 * and a different receipt under the same id becomes a sticky conflict that no later write can resolve, so no reader
 * can present either version as the turn's outcome.
 */
export type RunTurnOutcomeEntry =
  | { state: 'available'; receipt: TurnOutcomeReceiptV1 }
  | { state: 'conflict'; receiptId: string; observedAt: string };

/**
 * Shape read from workspace storage. It deliberately retains the historical optional fields: this value
 * has not passed the ledger's normalizer and must never be handed to a consumer as a RunRecord.
 */
export interface StoredRunRecord {
  /** v2 correlation; v3 route/diff; v4 verdicts; v5 delivery; v6 reviews; v7 completion/read receipts; v8 interruption/ownership; v9 turn outcomes; v10 turn entries. */
  schemaVersion: RunSchemaVersion;
  id: string;
  coordinatorId: string;
  /** Host-observed thread keys that identify this run. Never infer membership from an agent id. */
  correlationIds: string[];
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  /** How a closed coordinator turn ended. Ownership closeout is independent from human acceptance. */
  closeoutCompletionState?: RunCloseoutCompletionState;
  /**
   * Who closed the run when it was not its coordinator's own closeout (F7-23). Absent on every run its
   * coordinator closed, including all rows written before v0.9.88.
   */
  closeoutBasis?: RunCloseoutBasis;
  /**
   * v0.9.101 (G3): the closing reply's own verdict, `task.partial` or not, kept beside the closeout it was closed with.
   * A decision recorded after the close computes the closeout again from it and the delegations, by the rules of the
   * close. Absent on a run the host closed and on every run closed before v0.9.101: those are never computed again.
   */
  closingReplyPartial?: boolean;
  /**
   * v0.9.100: the host decided to continue this run's request in one more turn, so a reply does not end it. Stored, and
   * read back at startup: a reload or a crash runs no clean-up. The continuation's own terminal message marks it ended
   * rather than removing it, so that an older copy of the run in another shard cannot bring it back.
   */
  continuationPending?: RunContinuationPending;
  /** v0.9.101 (H2a): the request's work waits for access the person has not granted yet. */
  awaitingAccess?: RunAwaitingAccess;
  objective?: string;
  delegations: RunDelegation[];
  refusedDispatches: RunRefusedDispatch[];
  permissions: RunPermissionEvent[];
  /** Outcome-repair facts are append-only, like permissions and verdicts. */
  outcomeRepairs?: RunOutcomeRepairEvent[];
  /** Append-only human acceptance history. A missing field on an older row means unjudged. */
  verdicts?: RunVerdictEvent[];
  /** Invalid/non-human persisted verdicts are withheld, but the drop itself is never silent. */
  verdictWithholdings?: RunVerdictWithholding[];
  contextReceipts: RunContextReceipt[];
  /** Optional only for pre-v0.9.57 persisted rows; new runs always initialise this empty. */
  contentReceipts?: RunContentReceipt[];
  /** Content-free exact-attempt observations; absent on older records means not recorded. */
  reviewObservations?: ArtifactReviewObservation[];
  activity: RunActivityItem[];
  droppedActivityItems: number;
  /**
   * v0.9.91: outcome receipts of the run's coordinator turns and of worker turns on its delegations. Stored only;
   * the ledger never reads them as control state. Absent on rows written before v9, which normalize to an empty
   * list: not recorded, never zero tool events.
   */
  turnOutcomes?: RunTurnOutcomeEntry[];
  /** Stored turn outcome entries that failed validation on restore and were dropped. */
  droppedTurnOutcomes?: number;
  /**
   * v0.9.92: one entry per ended turn of this run, written by the host on every path that ends a turn: its
   * timing, how it ended and the spend unit opened for it. Stored only; never control state. Absent on rows
   * written before v10, which normalize to an empty list: not recorded, never a turn of zero length.
   */
  turns?: RunTurnEntry[];
  /** Turn entries that failed validation, on arrival or on restore, and were dropped. */
  droppedTurns?: number;
  /**
   * v0.9.93: the coordinator turn in which this run was created, set once when its first dispatch (or its
   * policy refusal) creates it. The job clock starts at that turn's start. Absent on older rows: not recorded.
   */
  openingTurnId?: string;
  /**
   * v0.9.93: the coordinator turn that closed this run: the turn of its closing reply, or, when the host closed
   * the run, the coordinator turn that was active then. Absent when there was none, and on older rows. The
   * outcome card is placed after this turn and nowhere else.
   */
  closingTurnId?: string;
  /**
   * v0.9.93: set on a run created by a host that writes typed retry links. On such a run an attempt without a
   * link is known not to be a host retry. Absent on older rows, where nothing is known about retries.
   */
  retryTopology?: 'recorded';
}

/** The normalized in-memory record. These arrays and counters always exist after normalizeRun returns. */
export interface RunRecord extends StoredRunRecord {
  outcomeRepairs: RunOutcomeRepairEvent[];
  verdicts: RunVerdictEvent[];
  contentReceipts: RunContentReceipt[];
  reviewObservations: ArtifactReviewObservation[];
  turnOutcomes: RunTurnOutcomeEntry[];
  droppedTurnOutcomes: number;
  turns: RunTurnEntry[];
  droppedTurns: number;
}

type FieldPolicy = {
  /** Fields copied into RunSummary; derived summary fields live in RUN_SUMMARY_DERIVED. */
  summary?: true;
} & (
  | { portable: false; reason: string }
  | { portable: true | string; portableOrder: number }
);

type RunRecordField = keyof Required<RunRecord>;

/**
 * The policy is exhaustive, so a RunRecord field cannot be introduced without an explicit portability
 * and summary decision. This is a policy manifest, not a generated parser or exporter.
 */
export const RUN_RECORD_FIELDS = {
  id: { portable: 'runId', portableOrder: 1, summary: true },
  coordinatorId: { portable: 'coordinator', portableOrder: 2, summary: true },
  status: { portable: true, portableOrder: 3, summary: true },
  startedAt: { portable: true, portableOrder: 4, summary: true },
  endedAt: { portable: true, portableOrder: 5 },
  closeoutCompletionState: { portable: true, portableOrder: 6, summary: true },
  closeoutBasis: { portable: false, reason: 'How the host closed a run stays internal evidence in this release; the portable closeout state is closeoutCompletionState.' },
  closingReplyPartial: { portable: false, reason: 'The closing reply\'s own verdict, kept so a later decision computes the closeout again; the portable closeout state is closeoutCompletionState.' },
  continuationPending: { portable: false, reason: 'A host scheduling fact for one more turn of an open run; it ends with that turn and says nothing about the outcome.' },
  awaitingAccess: { portable: false, reason: 'Display facts of the access a request waited for: labels and local paths the person saw, kept for this machine\'s own outcome.' },
  refusedDispatches: { portable: 'accounting', portableOrder: 8 },
  permissions: { portable: true, portableOrder: 9 },
  outcomeRepairs: { portable: true, portableOrder: 10 },
  verdicts: { portable: 'verdict', portableOrder: 11 },
  verdictWithholdings: { portable: 'verdict', portableOrder: 11 },
  delegations: { portable: true, portableOrder: 12 },
  contentReceipts: { portable: 'content', portableOrder: 13 },
  schemaVersion: { portable: false, reason: 'The portable document carries its own schema version.' },
  correlationIds: { portable: false, reason: 'Internal correlation keys identify host threads and are not portable evidence.' },
  objective: { portable: false, reason: 'The user request is free text; portable evidence carries no prose.', summary: true },
  contextReceipts: { portable: false, reason: 'Context receipts may identify internal source and conversation structure.' },
  reviewObservations: { portable: false, reason: 'Review observations remain internal evidence until their own portable policy is defined.' },
  activity: { portable: false, reason: 'Activity contains message content and is retained only in the internal evidence pack.' },
  droppedActivityItems: { portable: false, reason: 'Internal evidence, not a portable run-evidence field.' },
  turnOutcomes: { portable: false, reason: 'Turn outcome receipts are content-free, but stay internal until Portable Run Evidence defines its own policy for them.' },
  droppedTurnOutcomes: { portable: false, reason: 'Internal evidence about retained turn outcome receipts, not a portable run-evidence field.' },
  turns: { portable: false, reason: 'Turn entries are content-free, but stay internal until Portable Run Evidence defines its own policy for them.' },
  droppedTurns: { portable: false, reason: 'Internal evidence about retained turn entries, not a portable run-evidence field.' },
  openingTurnId: { portable: false, reason: 'A turn id is an internal host correlation key, not portable evidence.' },
  closingTurnId: { portable: false, reason: 'A turn id is an internal host correlation key, not portable evidence.' },
  retryTopology: { portable: false, reason: 'A marker for internal readers; the portable document carries the retry links themselves.' },
} satisfies Record<RunRecordField, FieldPolicy>;

type SummaryDirectField = {
  [Field in keyof typeof RUN_RECORD_FIELDS]: typeof RUN_RECORD_FIELDS[Field] extends { summary: true } ? Field : never;
}[keyof typeof RUN_RECORD_FIELDS];

export const RUN_SUMMARY_DIRECT_FIELDS = (Object.keys(RUN_RECORD_FIELDS) as RunRecordField[])
  .filter((field): field is SummaryDirectField =>
    'summary' in RUN_RECORD_FIELDS[field] && RUN_RECORD_FIELDS[field].summary === true);

function pickRunRecordFields<const Fields extends readonly RunRecordField[]>(
  run: RunRecord,
  fields: Fields,
): Pick<RunRecord, Fields[number]> {
  const picked: Partial<Pick<RunRecord, Fields[number]>> = {};
  for (const field of fields) {
    const value = run[field];
    if (value !== undefined) Object.assign(picked, { [field]: value });
  }
  return picked as Pick<RunRecord, Fields[number]>;
}

function defineRunSummaryDerived<const Fields extends readonly RunRecordField[], Value>(
  from: Fields,
  compute: (run: Pick<RunRecord, Fields[number]>) => Value,
) {
  return {
    from,
    compute,
    project: (run: RunRecord): Value => compute(pickRunRecordFields(run, from)),
  };
}

/** Computed summary fields must declare the RunRecord fields their computation reads. */
export const RUN_SUMMARY_DERIVED = {
  verdict: defineRunSummaryDerived(
    ['verdicts', 'verdictWithholdings'] as const,
    (run) => latestRunVerdict(run)?.verdict,
  ),
} as const;

type RunSummaryDerivedFields = {
  [Field in keyof typeof RUN_SUMMARY_DERIVED]: ReturnType<typeof RUN_SUMMARY_DERIVED[Field]['project']>;
};

export type RunSummary = Pick<RunRecord, SummaryDirectField> & Partial<RunSummaryDerivedFields>;

function projectRunSummary(run: RunRecord): RunSummary {
  const direct = pickRunRecordFields(run, RUN_SUMMARY_DIRECT_FIELDS);
  const derived: Record<string, unknown> = {};
  for (const field of Object.keys(RUN_SUMMARY_DERIVED) as Array<keyof typeof RUN_SUMMARY_DERIVED>) {
    const value = RUN_SUMMARY_DERIVED[field].project(run);
    if (value !== undefined) derived[field] = value;
  }
  return { ...direct, ...derived } as RunSummary;
}

interface PendingCoordinatorEvidence {
  objective?: string;
  refusedDispatches: RunRefusedDispatch[];
}

/**
 * Durable, host-observed run accounting. A run begins after a coordinator actually dispatches work, or
 * when the final admission gate refuses that exact proposed dispatch and records a policy-refused run.
 * Every subsequent fact must carry one of that run's correlation keys; agent identity is deliberately not
 * a fallback. That loses unthreaded narration, but prevents a reused PM or worker from producing evidence
 * that looks attributable when it is not.
 */
/**
 * Why the host, not the coordinator, closed a run (v0.9.88 §5.9). No work remains in either case:
 * - `interrupted-work-resolved`: every interrupted task was superseded or abandoned;
 * - `stopped-work-resolved`: a task was stopped (cancelled) and nothing was interrupted (field test, 2026-09-26).
 *   The host closes such a run when the stop leaves nothing running and the coordinator is idle, or else once it
 *   has seen the coordinator leave the run.
 */
export type RunCloseoutBasis = 'interrupted-work-resolved' | 'stopped-work-resolved' | 'access-wait-ended';

function isRunCloseoutBasis(value: unknown): value is RunCloseoutBasis {
  return value === 'interrupted-work-resolved' || value === 'stopped-work-resolved' || value === 'access-wait-ended';
}

export interface RunContinuationPending {
  at: string;
  owner?: RunDelegationOwner;
  /** The reply that did not end the run because the continuation follows it. */
  reply?: { type: 'task.complete' | 'task.partial'; turnId?: string; at: string };
  endedAt?: string;
}

/** v0.9.101 (H2a): the open run's request still waits for access: its coordinator's reply does not close it. */
export function awaitingAccessOpen(run: Pick<StoredRunRecord, 'status' | 'awaitingAccess'>): boolean {
  const wait = run.awaitingAccess;
  return run.status === 'open' && !!wait && !wait.ended && (wait.needs.length > 0 || (wait.omittedNeeds ?? 0) > 0);
}

/** The continuation this open run still owes, if any. */
function owedContinuation(run: RunRecord): RunContinuationPending | undefined {
  const pending = run.continuationPending;
  return run.status === 'open' && pending && !pending.endedAt ? pending : undefined;
}

/**
 * One stable key per run for presentation (one delegation card per run, live and restored): its origin thread
 * when it has one, otherwise its own id.
 */
export function runPresentationKey(run: Pick<StoredRunRecord, 'id' | 'correlationIds'>): string {
  return run.correlationIds[1] ?? run.id;
}

/** A closed run's closeout as its delegation card shows it, keyed like the card (`runPresentationKey`). */
export interface RunCardCloseout {
  key: string;
  closeoutCompletionState: RunCloseoutCompletionState;
  endedAt?: string;
}

/** A merge can change card ordering without changing any stored record. The ID set stays exact. */
type RunChangeListener = (progressOnly: boolean, changed: ReadonlySet<string>, reordered?: boolean) => void;

export class RunLedger {
  /** Independent of worker delegations: PM direct writes are evidence too. Host-private, not portable. */
  readonly fileCommits: HostFileCommits;
  private records: RunRecord[];
  private requestIndex?: RunRequestIndex;
  private readonly host?: RunHostIdentity;
  /**
   * v0.9.102 (the PM strip, the Owner's decision: a restart resets it): the attempts this host started in this
   * activation, by handle and result revision: its own dispatches and its own rework starts. A restored, merged or
   * adopted record is never added. In memory only, shown to no model and stored nowhere.
   */
  private readonly attemptsStartedHere = new Set<string>();
  private readonly terminalToolFacts = new WeakMap<RunDelegation, OutcomePresentationV1>();
  private readonly liveDispatchInstructions = new WeakMap<RunDelegation, string>();
  private attemptPresentationRevision = 0;
  private changeBatch?: { changed: Set<string>; progressOnly?: boolean; liveProgressOnly?: boolean; reordered?: boolean };
  private initialChanges: Set<string> | undefined;
  private constructingChanges?: Set<string>;

  get delegationPresentationRevision(): number { return this.attemptPresentationRevision; }
  /**
   * Open runs whose coordinator this host saw end a turn on a thread the run does not own (F7-23). Latched because
   * the other conditions may only become true later (a disposition that arrives after the reply). In memory only:
   * after a reload the next local observation latches again, and until then the run stays open.
   */
  private readonly coordinatorLeftRuns = new Set<string>();
  /**
   * For an open run: the turn of the last reply this host saw its coordinator send in the run's own thread, while
   * work of the run was still running. If that work is then stopped with the coordinator idle, the run ends under
   * this reply. In memory only, like the set above: without it the run waits for the coordinator to leave.
   */
  private readonly lastCoordinatorReplyTurns = new Map<string, string>();
  /**
   * v0.9.94: for an open run, the coordinator turn in the run's own thread that the person stopped. A coordinator
   * stopped before it had replied in the run leaves no reply for the run to end under; it leaves this turn. In
   * memory only, like the map above, and used only when that map has no reply for the run.
   */
  private readonly stoppedCoordinatorTurns = new Map<string, string>();
  /**
   * A dispatch is recorded when the worker admits the task, and that can be after the coordinator's dispatching
   * turn has ended: a worker that is busy, or that compacts its context first. The run then opens after its own
   * opening turn. These two maps keep, by exact agent and thread, what this host saw on a thread no run owned yet:
   * the ended turn, and the turn of the agent's reply. A run that opens for that agent and thread takes them.
   * Bounded and in memory only; an entry that was evicted leaves the run's coverage partial, and the run says so.
   */
  private readonly unclaimedTurns = new Map<string, UnclaimedTurn>();
  private readonly unclaimedReplyTurns = new Map<string, string>();
  /**
   * v0.9.106 (Codex's audit of 63658176, RC-1): by exact agent and thread, the coordinator's reply on a thread no run
   * held. That request has ended; a refusal of one of its dispatches that comes later is recorded in its run, closed by
   * this reply. Bounded and in memory only, as the two maps above.
   */
  private readonly unclaimedReplies = new Map<string, { type: 'task.complete' | 'task.partial'; at: string; turnId?: string }>();
  /**
   * v0.9.94: by exact agent and thread, the turn of that agent the person stopped. A dispatch call returns before
   * its task is admitted, so a coordinator can be stopped after it dispatched and before the run exists. Every run
   * that opens for the agent and thread afterwards has this turn as its stopped coordinator turn. It is a fact of
   * the thread and is not used up: a second task of the stopped turn can be admitted after the first run closed.
   * Bounded and in memory only.
   */
  private readonly stoppedThreadTurns = new Map<string, string>();
  private readonly ownerLeaseMs: number;
  private fileHeartbeats = new Map<string, { at: number; unreadable?: true }>();
  private readonly activeTurnId?: (agentId: string) => string | undefined;
  /** User objectives and pre-dispatch refusals waiting for their exact originating turn to dispatch work. */
  private pending = new Map<string, PendingCoordinatorEvidence>();
  /** While a coordinator's terminal reply is being applied: the turn that sent it, for a run the host closes now. */
  private hostCloseTurn: { coordinatorId: string; turnId?: string } | undefined;
  /** Legacy/in-process callers without a turn correlation cannot be joined to an existing open run. */
  private pendingWithoutCorrelation = new Map<string, PendingCoordinatorEvidence>();
  // MessageBus sends the assignment synchronously. A task-start receipt can arrive before TeamTools has
  // returned from that send and recorded its matching delegation.
  private pendingScopeApplications = new Map<string, { readGrants: number; readwriteGrants: number; appliedAt: string }>();
  /** A worker can finish before TeamTools returns from the synchronous MessageBus dispatch. */
  private pendingProgressByHandle = new Map<string, { agentId: string; progress: WorkerTaskProgressRecord }>();
  /** A manifest can precede the TeamTools dispatch callback, but it still has the delegation's handle. */
  private latestManifests = new Map<string, RunContextReceipt>();
  private listeners = new Map<RunChangeListener, boolean>();

  constructor(records: readonly unknown[] = [], options: RunLedgerOptions = {}) {
    this.fileCommits = new HostFileCommits(options.fileCommitFacts, options.saveFileCommitFacts);
    const restored = records.flatMap(source => {
      const run = normalizeRun(source);
      return run ? [{ source, run }] : [];
    });
    const cutoff = Math.max(0, restored.length - RUN_HISTORY_LIMIT);
    const retained = restored.slice(cutoff);
    this.records = retained.map(({ run }) => run);
    const changed = new Set(restored.slice(0, cutoff).map(({ run }) => run.id));
    for (const { source, run } of retained) {
      if (!isDeepStrictEqual(source, run)) changed.add(run.id);
    }
    this.host = sanitizeHostIdentity(options.host);
    this.activeTurnId = options.activeTurnId;
    this.ownerLeaseMs = Number.isFinite(options.ownerLeaseMs) && Number(options.ownerLeaseMs) > 0
      ? Number(options.ownerLeaseMs)
      : RUN_OWNER_LEASE_MS;
    this.constructingChanges = changed;
    this.reconcilePmTaskClosures();
    this.constructingChanges = undefined;
    this.initialChanges = changed;
  }

  /** Take startup repairs once. Subsequent changes are delivered through onDidChange. */
  takeInitialChanges(): ReadonlySet<string> {
    const changed = this.initialChanges;
    this.initialChanges = undefined;
    return changed ?? new Set();
  }

  /** P1 host-only ledger boundary. Views and coordinator adapters are wired in P2. */
  pmTaskTarget(coordinatorId: string, handle: string): PmTaskTarget | undefined {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || terminalDisposition(located.delegation) || pmClosureOf(located.delegation)?.followUpClosed) return undefined;
    const { run, delegation: d } = located;
    if (this.pmTaskLiveElsewhere(d, Date.now())) return undefined;
    if (d.state === 'cancelled' && !pmClosureOf(d)) return undefined;
    const projected = standingResultProjection(run, d);
    if (d.state === 'settled' && projected && !projected.blocksComplete && d.delivery?.state !== 'delivered') return undefined;
    const decision = d.dispositions.at(-1)?.disposition;
    if (d.state === 'settled' && !projected && decision && !['needs-rework', 'needs-human'].includes(decision)
      && d.delivery?.state !== 'delivered') return undefined;
    return { runId: run.id, coordinatorId, handle, agentId: d.agentId, dispatchedAt: d.dispatchedAt, attempt: pmAttempt(d),
      ...(d.state === 'active' ? { binding: 'attempt' as const }
        : d.currentResultRevision && d.resultReservation ? { binding: 'result' as const, revision: d.currentResultRevision }
          : { binding: 'legacy' as const, fingerprint: pmFingerprint(d) }) };
  }

  matchesPmTaskTarget(target: PmTaskTarget): boolean {
    const located = this.findCoordinatorDelegation(target.coordinatorId, target.handle);
    return !!located && located.run.id === target.runId && matchesPmTarget(target, located.delegation);
  }

  private pmTaskLiveElsewhere(delegation: RunDelegation, now: number): boolean {
    const { owner } = delegation;
    if (delegation.state !== 'active' || !owner || !this.host || sameHost(owner, this.host)) return false;
    // Closing follow-up after this window reloads changes no execution or ownership.
    if (owner.hostInstanceId === this.host.hostInstanceId && pmClosureOf(delegation)?.state === 'unconfirmed') return false;
    return now - this.ownerHeartbeat(owner) < this.ownerLeaseMs;
  }

  recordPmPendingTask(event: { coordinatorId: string; handle: string; agentId: string; instruction: string;
    contract: EffectiveTaskContract; originCorrelationId?: string; originTurnId?: string; stage: 'queued' | 'access' }): void {
    if (this.findCoordinatorDelegation(event.coordinatorId, event.handle)) return;
    const at = new Date().toISOString();
    const changed = new Set<string>();
    const run = this.openRunFor(changed, event.coordinatorId, event.originCorrelationId, at, event.originTurnId);
    run.delegations.push({ handle: event.handle, agentId: event.agentId, requestedAgent: event.agentId,
      instruction: redactEvidenceText(event.instruction), contract: structuredClone(event.contract), dispatchedAt: at,
      ...(this.host ? { owner: { ...this.host, heartbeatAt: at } } : {}),
      pmPending: event.stage, state: 'active', dispositions: [] });
    changed.add(run.id);
    this.emit(changed);
  }

  endPmPendingTask(coordinatorId: string, handle: string, reason: string, at = new Date().toISOString(), provenance?: CoordinatorCancellationProvenance): boolean {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located?.delegation.pmPending || located.delegation.state !== 'active') return false;
    this.recordDelegationCancelled({ coordinatorId, handle, agentId: located.delegation.agentId, reason, cancelledAt: at, ...(provenance ? { provenance } : {}) });
    return true;
  }

  pmTaskClosure(coordinatorId: string, handle: string): PmTaskClosure | undefined {
    const d = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    const c = d && pmClosureOf(d);
    return c && structuredClone(c);
  }

  pmTaskFollowUpBlocked(coordinatorId: string, handle: string): boolean {
    const d = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    return !!d && pmFollowUpBlocked(d);
  }

  requestPmTaskClosure(target: PmTaskTarget, kind: PmTaskClosure['kind'] = 'cancel'): PmTaskClosure | undefined {
    const located = this.findCoordinatorDelegation(target.coordinatorId, target.handle);
    if (!located || located.run.id !== target.runId || !matchesPmTarget(target, located.delegation)) return undefined;
    const d = located.delegation; const existing = pmClosureOf(d);
    if (existing && existing.state !== 'failed') {
      if (kind === 'close-follow-up' && existing.state === 'unconfirmed') {
        existing.kind = kind; existing.state = 'confirmed'; existing.followUpClosed = true;
        existing.updatedAt = new Date().toISOString();
        this.setPmWakeState(d, 'consumed'); this.emit(new Set([located.run.id]));
      }
      return structuredClone(existing);
    }
    if (kind === 'close-follow-up' || !this.pmTaskTarget(target.coordinatorId, target.handle)) return undefined;
    const at = new Date(Math.max(Date.now(), Date.parse(existing?.requestedAt ?? '') + 1 || 0)).toISOString();
    const closure: PmTaskClosure = { actionId: uuidv4(), by: 'user', requestedAt: at, updatedAt: at,
      kind, state: 'requested', target: structuredClone(target), stop: 'unconfirmed', followUpClosed: false };
    d.pmClosures = [...(d.pmClosures ?? []), closure];
    this.setPmWakeState(d, 'held'); this.emit(new Set([located.run.id]));
    return structuredClone(closure);
  }

  settlePmTaskClosure(target: PmTaskTarget, actionId: string, receipt: PmStopReceipt): PmTaskClosure | undefined {
    const located = this.findCoordinatorDelegation(target.coordinatorId, target.handle);
    if (!located || located.run.id !== target.runId || pmAttempt(located.delegation) !== target.attempt) return undefined;
    const d = located.delegation; const c = pmClosureOf(d);
    if (!c || c.actionId !== actionId) return undefined;
    // A same-attempt result closes the obligation even if a later stop receipt says it found nothing to stop.
    const settled = d.state === 'settled';
    if (receipt !== 'settled' && c.stopReceipt?.outcome !== receipt) c.stopReceipt = { outcome: receipt, recordedAt: new Date().toISOString() };
    c.stop = settled ? 'settled' : receipt;
    if (!c.followUpClosed) {
      c.state = settled || ['stopped', 'not-started', 'settled'].includes(receipt) ? 'confirmed'
        : receipt === 'failed' ? 'failed' : 'unconfirmed';
      c.followUpClosed = c.state === 'confirmed';
    }
    c.updatedAt = new Date().toISOString();
    this.setPmWakeState(d, c.followUpClosed ? 'consumed' : c.state === 'failed' ? 'pending' : 'held');
    if (d.state === 'active' && (receipt === 'stopped' || receipt === 'not-started')) {
      this.recordDelegationCancelled({ coordinatorId: target.coordinatorId, handle: d.handle, agentId: d.agentId,
        cancelledAt: c.updatedAt, reason: 'Cancelled by the user' });
      return structuredClone(c);
    }
    this.emit(new Set([located.run.id])); return structuredClone(c);
  }

  async closeOfflinePmTask(target: PmTaskTarget, kind: PmTaskClosure['kind'], persist: () => Promise<void>): Promise<PmTaskClosure | undefined> {
    if (!this.matchesPmTaskTarget(target)) return undefined;
    const intent = this.requestPmTaskClosure(target, kind);
    if (!intent) return undefined;
    await persist();
    if (kind === 'close-follow-up' || intent.state !== 'requested' || !this.matchesPmTaskTarget(target)) {
      return this.pmTaskClosure(target.coordinatorId, target.handle);
    }
    const row = this.findCoordinatorDelegation(target.coordinatorId, target.handle)?.delegation;
    if (!row) return undefined;
    const receipt = row.state === 'settled' ? 'settled' : row.interruption?.notStarted ? 'not-started' : 'unconfirmed';
    const outcome = this.settlePmTaskClosure(target, intent.actionId, receipt);
    const closed = row.state === 'interrupted' && outcome?.state === 'unconfirmed'
      ? this.requestPmTaskClosure(target, 'close-follow-up') : outcome;
    await persist();
    return closed;
  }

  /** Restore never invents a stop from an interrupted lifecycle or a missing process. */
  reconcilePmTaskClosures(): void {
    for (const run of this.records) for (const d of run.delegations) {
      const c = pmClosureOf(d);
      if (c?.state === 'requested') this.settlePmTaskClosure(c.target, c.actionId, c.stopReceipt?.outcome ?? 'unconfirmed');
      // This repair used to be silent. Keep its notification separate from a preceding settlement.
      if (repairPmCancellation(d)) this.publishChange(false, new Set([run.id]));
    }
  }

  pmTaskCancellations() {
    return new Map(this.records.flatMap(run => run.delegations.flatMap(delegation => {
      const status = pmCancellationStatus(delegation);
      return status ? [[delegation.handle, status] as const] : [];
    })));
  }

  /** One handle-specific part of an existing host wake; grouped wakes retain their other parts. */
  registerPmTaskWake(coordinatorId: string, handle: string, id: string): void {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || !id || id.length > 500) return;
    const d = located.delegation;
    d.pmWakes ??= [];
    if (d.pmWakes.some(w => w.id === id && w.attempt === pmAttempt(d))) return;
    const c = pmClosureOf(d);
    d.pmWakes.push({ id, attempt: pmAttempt(d), state: c?.followUpClosed ? 'consumed' : pmFollowUpBlocked(d) ? 'held' : 'pending',
      ...(c ? { closureActionId: c.actionId } : {}) });
    this.emit(new Set([located.run.id]));
  }

  claimPmTaskWake(coordinatorId: string, handle: string, id: string): boolean {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || pmFollowUpBlocked(located.delegation)) return false;
    const d = located.delegation;
    const w = d.pmWakes?.find(wake => wake.id === id && wake.attempt === pmAttempt(d));
    if (w?.state !== 'pending') return false;
    w.state = 'queued'; this.emit(new Set([located.run.id])); return true;
  }

  releasePmTaskWake(coordinatorId: string, handle: string, id: string): void {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located) return;
    const d = located.delegation;
    const w = d.pmWakes?.find(wake => wake.id === id && wake.attempt === pmAttempt(d));
    if (w?.state === 'queued') { w.state = 'pending'; this.emit(new Set([located.run.id])); }
  }

  private setPmWakeState(d: RunDelegation, state: PmTaskWake['state']): void {
    for (const w of d.pmWakes ?? []) if (w.attempt === pmAttempt(d) && w.state !== 'consumed') {
      w.state = state; w.closureActionId = pmClosureOf(d)?.actionId;
    }
  }

  /** A new extension host cannot resume process-private worker promises from persisted active rows. */
  reconcileRestoredActiveDelegations(
    detectedAt = new Date().toISOString(),
    observeDecision?: (decision: RunOwnershipReconciliationDecision) => void,
  ): DelegationInterruptionEvent[] {
    const events: DelegationInterruptionEvent[] = [];
    const changed = new Set<string>();
    for (const run of this.records) {
      for (const delegation of run.delegations) {
        if (delegation.state !== 'active' || pmFollowUpBlocked(delegation)) continue;
        const decision = this.reconciliationDecision(delegation, detectedAt);
        observeDecision?.(decision);
        if (decision.action !== 'interrupt') continue;
        changed.add(run.id);
        const event: DelegationInterruptionEvent = {
          coordinatorId: run.coordinatorId,
          handle: delegation.handle,
          agentId: delegation.agentId,
          ...(delegation.attemptId ? { attemptId: delegation.attemptId } : {}),
          reason: 'host-restarted',
          lastObservedAt: delegation.progress?.lastMaterialProgressAt ?? delegation.dispatchedAt,
          detectedAt,
        };
        this.applyInterruption(delegation, event);
        events.push(event);
      }
    }
    if (changed.size) this.emit(changed);
    return events;
  }

  /**
   * v0.9.100: a continuation a new extension host cannot run any more. Reads stored records only, so a crash and a
   * reload end alike. Work of the run still out is left to its coordinator. Otherwise the run ends as partial: the
   * turn it was owed did not finish, whatever the reply before it said.
   */
  reconcileRestoredContinuations(detectedAt = new Date().toISOString()): number {
    let closed = 0;
    const changed = new Set<string>();
    for (const run of this.records) {
      const pending = owedContinuation(run);
      if (!pending) continue;
      if (this.reconciliationDecision({ handle: run.id, owner: pending.owner }, detectedAt).action !== 'interrupt') continue;
      changed.add(run.id);
      if (this.endInterruptedContinuation(run, detectedAt)) closed++;
    }
    if (changed.size) this.emit(changed, detectedAt);
    return closed;
  }

  /**
   * v0.9.101 (H2a): a wait for access a new extension host cannot continue: its preparations and refs were in memory
   * only. Reads stored records only, so a crash and a reload end alike. The run ends as partial, naming what it waited
   * for; nothing is started and nothing is replayed. Work of the run still out is left to the rules that close it.
   */
  reconcileRestoredAwaitingAccess(detectedAt = new Date().toISOString()): number {
    let closed = 0;
    const changed = new Set<string>();
    for (const run of this.records) {
      if (!awaitingAccessOpen(run)) continue;
      if (this.reconciliationDecision({ handle: run.id, owner: run.awaitingAccess!.owner }, detectedAt).action !== 'interrupt') continue;
      run.awaitingAccess!.ended = { at: detectedAt, reason: 'reload' };
      run.awaitingAccess!.updatedAt = detectedAt;
      changed.add(run.id);
      if (this.closeEndedWait(run, detectedAt)) closed++;
    }
    if (changed.size) this.emit(changed, detectedAt);
    return closed;
  }

  /**
   * v0.9.101 (H2a): what the request's waiting work needs now, or that its wait ended. Only the open run of that thread
   * is changed: a closed run keeps its record. A wait that ended is closed as partial at once when `closeNow` says the
   * coordinator's own reply will not come in this run and nothing of the run is still out.
   */
  updateAwaitingAccess(change: {
    coordinatorId: string;
    correlationId: string;
    needs: readonly RunAccessNeedInput[];
    ended?: { reason: Exclude<RunAccessWaitEnd, 'reload'>; closeNow: boolean };
    abandoned?: number;
  }, at = new Date().toISOString()): void {
    const run = this.openRunForCorrelation(change.coordinatorId, change.correlationId);
    if (!run) return;
    const before = run.awaitingAccess && { ...run.awaitingAccess };
    const status = run.status;
    if (change.ended) {
      // v0.9.101 (H2b): a wait that ends at a limit no grant can change names that limit, whatever waited before it.
      if (change.ended.reason === 'hard-limit' && change.needs.length && !run.awaitingAccess?.ended) this.markAwaitingAccess(run, change.needs, at);
      if (!run.awaitingAccess || run.awaitingAccess.ended) return;
      run.awaitingAccess.ended = { at, reason: change.ended.reason };
      run.awaitingAccess.updatedAt = at;
      if (change.ended.closeNow) this.closeEndedWait(run, at);
    } else {
      if (!run.awaitingAccess && change.needs.length === 0) return;
      if (run.awaitingAccess?.ended) return;
      this.markAwaitingAccess(run, change.needs, at);
      if (change.abandoned) run.awaitingAccess!.abandoned = (run.awaitingAccess!.abandoned ?? 0) + change.abandoned;
    }
    const changed = status !== run.status || !isDeepStrictEqual(before, run.awaitingAccess);
    this.emit(new Set(changed ? [run.id] : []), at);
  }

  private markAwaitingAccess(run: RunRecord, needs: readonly RunAccessNeedInput[], at: string): void {
    const bounded = boundAccessNeeds(needs);
    const previous = run.awaitingAccess;
    run.awaitingAccess = {
      since: previous && !previous.ended ? previous.since : at,
      updatedAt: at,
      ...(this.host ? { owner: { ...this.host, heartbeatAt: at } } : {}),
      needs: bounded.needs,
      ...(bounded.omitted ? { omittedNeeds: bounded.omitted } : {}),
      ...(previous?.abandoned && !previous.ended ? { abandoned: previous.abandoned } : {}),
    };
  }

  /** The wait ended and nothing of the run is still out: the run is closed as partial by the host. */
  private closeEndedWait(run: RunRecord, at: string): boolean {
    if (run.status !== 'open' || awaitingAccessOpen(run)) return false;
    if (run.delegations.some((delegation) => delegation.state === 'active' || delegation.state === 'interrupted'
      || awaitsResultDelivery(run, delegation))) return false;
    // The coordinator's last reply in the run, or the turn the person stopped; none is guessed.
    const lastTurn = this.lastCoordinatorReplyTurns.get(run.id) ?? this.stoppedCoordinatorTurns.get(run.id);
    run.status = 'closed';
    run.endedAt = at;
    run.closeoutCompletionState = 'partial';
    run.closeoutBasis = 'access-wait-ended';
    if (isTurnId(lastTurn)) run.closingTurnId = lastTurn;
    delete run.continuationPending;
    this.forgetRunTurns(run);
    return true;
  }

  private endContinuation(run: RunRecord, at: string): void {
    if (owedContinuation(run)) run.continuationPending!.endedAt = at;
  }

  private endInterruptedContinuation(run: RunRecord, at: string): boolean {
    const replyTurnId = run.continuationPending?.reply?.turnId;
    this.endContinuation(run, at);
    if (run.status !== 'open' || run.delegations.some((delegation) =>
      delegation.state === 'active' || delegation.state === 'interrupted' || awaitsResultDelivery(run, delegation))) return false;
    run.status = 'closed';
    run.endedAt = at;
    run.closeoutCompletionState = 'partial';
    if (replyTurnId) run.closingTurnId = replyTurnId;
    delete run.continuationPending;
    this.forgetRunTurns(run);
    return true;
  }

  private forgetRunTurns(run: RunRecord): void {
    this.coordinatorLeftRuns.delete(run.id);
    this.lastCoordinatorReplyTurns.delete(run.id);
    this.stoppedCoordinatorTurns.delete(run.id);
  }

  /** v0.9.100: this thread still has an open run of this coordinator. */
  threadRunOpen(coordinatorId: string, correlationId: string): boolean {
    return this.records.some((run) => run.status === 'open' && run.coordinatorId === coordinatorId && this.ownsCorrelation(run, correlationId));
  }

  /** v0.9.100: before the reply goes out. Only the runs that own this thread: the coordinator's other runs go on as before. */
  beginContinuation(coordinatorId: string, correlationId: string, at = new Date().toISOString()): void {
    const changed = new Set<string>();
    for (const run of this.records) {
      if (run.status !== 'open' || run.coordinatorId !== coordinatorId || !this.ownsCorrelation(run, correlationId)) continue;
      const next = { at, ...(this.host ? { owner: { ...this.host, heartbeatAt: at } } : {}) };
      if (!isDeepStrictEqual(run.continuationPending, next)) changed.add(run.id);
      run.continuationPending = next;
    }
    if (changed.size) this.emit(changed, at);
  }

  /**
   * v0.9.100: whether a reply in `replyCorrelationId` reaches every run that owes this thread a continuation. A request
   * can have more than one run, and a reply belongs only to the runs of its own thread.
   */
  replyEndsContinuation(coordinatorId: string, correlationId: string, replyCorrelationId: string): boolean {
    return this.records.every((run) => !owedContinuation(run) || run.coordinatorId !== coordinatorId
      || !this.ownsCorrelation(run, correlationId) || this.ownsCorrelation(run, replyCorrelationId));
  }

  /** v0.9.100: the continuation will not run (Stop, or the agent is gone). The reply it followed is the run's last word. */
  abandonContinuation(coordinatorId: string, correlationId: string, at = new Date().toISOString()): void {
    const changed = new Set<string>();
    for (const run of this.records) {
      const pending = owedContinuation(run);
      if (!pending || run.coordinatorId !== coordinatorId || !this.ownsCorrelation(run, correlationId)) continue;
      this.endContinuation(run, at);
      changed.add(run.id);
      if (pending.reply) this.closeRunOnReply(run, pending.reply.type, at, pending.reply.turnId);
      if (run.status !== 'open') { delete run.continuationPending; this.forgetRunTurns(run); }
    }
    if (changed.size) this.emit(changed, at);
  }

  /** A coordinator's closing reply, when nothing of its run is still owed. */
  private closeRunOnReply(run: RunRecord, type: 'task.complete' | 'task.partial', at: string, turnId: string | undefined): void {
    // v0.9.100 (field): a result that settled during this turn has its own wake coming. This reply was written
    // without it, so it cannot end the run: a closed run has no result identity, and the wake would be dropped.
    if (!run.delegations.every((delegation) => delegation.state !== 'active' && !awaitsResultDelivery(run, delegation))) return;
    // v0.9.101 (H2a): its request still waits for access. The reply is not the run's last word.
    if (awaitingAccessOpen(run)) return;
    run.status = 'closed';
    run.endedAt = at;
    run.closingReplyPartial = type === 'task.partial';
    this.applyReplyCloseout(run, type);
    // The turn of the closing reply, as the host stamped it on that reply. Never a neighbouring turn.
    if (turnId) run.closingTurnId = turnId;
  }

  /** The closeout of a run its coordinator's reply closes: the one rule for the close and for every later recompute. */
  private applyReplyCloseout(run: RunRecord, type: 'task.complete' | 'task.partial'): void {
    // A task that was stopped or interrupted did not finish, whatever the reply says. The host's own close
    // of such a run is partial too, so the state does not depend on whether the coordinator was in a turn.
    run.closeoutCompletionState = type === 'task.partial'
      || run.delegations.some((delegation) => delegation.state === 'interrupted' || countsAsStoppedWork(delegation))
      ? 'partial'
      : 'complete';
    if (run.delegations.some(resultLost)) run.closeoutCompletionState = 'partial';
    // v0.9.100 (Owner, field): a task left waiting for a person, rejected, sent back or without a result did not
    // finish either. The run says so itself, so its Job outcome never reads Complete beside an unfinished task.
    if (hasUnfinishedTask(run)) run.closeoutCompletionState = 'partial';
    // v0.9.101 (H2a): work that waited for access and ended without being done.
    if (run.awaitingAccess?.ended || (run.awaitingAccess?.abandoned ?? 0) > 0) run.closeoutCompletionState = 'partial';
    // v0.9.101 (G3): a replaced task is finished only by its replacement's own result: its required outputs made and
    // its declared checks passed. A replacement still running, failed, or not found in this ledger leaves it open.
    if (run.delegations.some((delegation) => this.replacementUnfinished(run, delegation))) run.closeoutCompletionState = 'partial';
    // v0.9.106 (Owner, retest 3): a request that asked for work, none of which was taken (each dispatch refused by
    // team policy or never started), did not finish it. It reads Partial, not Complete, and its Remaining says why.
    if (run.delegations.length === 0 && run.refusedDispatches.some(refusalLeavesWorkUndone)) {
      run.closeoutCompletionState = 'partial';
    }
  }

  private replacementUnfinished(run: RunRecord, delegation: RunDelegation): boolean {
    if (terminalDisposition(delegation) !== 'superseded') return false;
    const replacementHandle = delegation.dispositions.find((entry) => entry.disposition === 'superseded')?.replacementHandle;
    const replacement = replacementHandle ? this.findCoordinatorDelegation(run.coordinatorId, replacementHandle)?.delegation : undefined;
    return !replacement || !finishedRequiredWork(replacement);
  }

  /**
   * v0.9.101 (G3): a decision or a replacement's result arrived after a run closed. The closeout is computed again by
   * the rules of the close, from the closing reply's own verdict, so an explicit Partial reply stays Partial. Only a
   * run its coordinator's reply closed is recomputed; one closed before this release keeps its closeout.
   */
  private recomputeClosedCloseouts(handle: string, changed: Set<string>): void {
    for (const run of this.records) {
      if (run.status !== 'closed' || typeof run.closingReplyPartial !== 'boolean' || run.closeoutBasis) continue;
      const touches = run.delegations.some((delegation) => delegation.handle === handle
        || delegation.dispositions.some((entry) => entry.disposition === 'superseded' && entry.replacementHandle === handle));
      if (!touches) continue;
      const before = run.closeoutCompletionState;
      this.applyReplyCloseout(run, run.closingReplyPartial ? 'task.partial' : 'task.complete');
      if (run.closeoutCompletionState !== before) changed.add(run.id);
    }
  }

  /** Renew only this exact extension-host epoch; another window's lease is never touched. */
  recordHostHeartbeat(heartbeatAt = new Date().toISOString()): number {
    if (!this.host || !Number.isFinite(Date.parse(heartbeatAt))) return 0;
    let renewed = 0;
    const changed = new Set<string>();
    for (const [id, work] of this.ownedWork()) {
      if (!sameHost(work.owner, this.host)) continue;
      if (work.owner?.heartbeatAt !== heartbeatAt) changed.add(id);
      work.owner = { ...this.host, heartbeatAt };
      renewed++;
    }
    if (renewed > 0) this.emit(changed);
    return renewed;
  }

  private *ownedWork(): Iterable<[string, { owner?: RunDelegationOwner }]> {
    for (const run of this.records) {
      const pending = owedContinuation(run);
      if (pending?.owner) yield [run.id, pending];
      if (awaitingAccessOpen(run) && run.awaitingAccess?.owner) yield [run.id, run.awaitingAccess];
      for (const row of run.delegations) {
        if (row.owner && (row.state === 'active' || standingResultProjection(run, row)?.blocksComplete)) yield [run.id, row];
      }
    }
  }

  hasLocallyOwnedWork(): boolean {
    if (!this.host) return false;
    for (const [, work] of this.ownedWork()) if (sameHost(work.owner, this.host)) return true;
    return false;
  }

  openOwnerEpochs(): ReadonlySet<string> {
    const epochs = new Set<string>();
    for (const [, work] of this.ownedWork()) epochs.add(work.owner!.epoch);
    return epochs;
  }

  observeFileHeartbeats(heartbeats: ReadonlyMap<string, number | null | undefined>): void {
    const next = new Map<string, { at: number; unreadable?: true }>();
    for (const [epoch, at] of heartbeats) {
      const previous = this.fileHeartbeats.get(epoch);
      if (typeof at === 'number') next.set(epoch, { at });
      else if (previous && (!previous.unreadable || at === null)) next.set(epoch, previous);
      // An unreadable first check delays takeover for one existing lease. Repeated failures keep that start time.
      else if (at === null) next.set(epoch, { at: Date.now(), unreadable: true });
    }
    this.fileHeartbeats = next;
  }

  /** Drop the previous Reset generation from the shared ledger without replacing its subscribers. */
  clearRunHistory(): void {
    const ids = new Set(this.records.map(run => run.id));
    this.records = [];
    this.requestIndex = undefined;
    this.fileHeartbeats = new Map();
    this.attemptsStartedHere.clear();
    this.attemptPresentationRevision++;
    this.coordinatorLeftRuns.clear();
    this.lastCoordinatorReplyTurns.clear();
    this.stoppedCoordinatorTurns.clear();
    this.unclaimedTurns.clear();
    this.unclaimedReplyTurns.clear();
    this.unclaimedReplies.clear();
    this.stoppedThreadTurns.clear();
    this.pending.clear();
    this.pendingWithoutCorrelation.clear();
    this.pendingScopeApplications.clear();
    this.pendingProgressByHandle.clear();
    this.latestManifests.clear();
    if (ids.size) this.emit(ids);
  }

  ownerHeartbeat(owner: RunDelegationOwner): number {
    const recorded = Date.parse(owner.heartbeatAt);
    const observed = this.fileHeartbeats.get(owner.epoch)?.at;
    return observed === undefined ? recorded : Number.isFinite(recorded) ? Math.max(observed, recorded) : observed;
  }

  /** A continuation somewhere is still owed, this host's to renew or another's to watch. */
  hasOwedContinuations(): boolean {
    return this.records.some((run) => !!owedContinuation(run));
  }

  hasOpenAccessWaits(): boolean {
    return this.records.some(awaitingAccessOpen);
  }

  hasOpenResultScopes(): boolean {
    return this.records.some(run => run.status === 'open' && run.delegations.some(row => standingResultProjection(run, row)?.blocksComplete));
  }

  /** Use the existing owner field/heartbeat, never a new delivery lease or a resumed worker. */
  adoptSettledResultOwner(coordinatorId: string, handle: string, observedAt = new Date().toISOString()): boolean {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!this.host || !located || located.delegation.state !== 'settled' || !located.delegation.resultReservation) return false;
    const owner = located.delegation.owner;
    if (sameHost(owner, this.host)) return false;
    if (owner && owner.hostInstanceId !== this.host.hostInstanceId
      && Date.parse(observedAt) - this.ownerHeartbeat(owner) < this.ownerLeaseMs) return false;
    located.delegation.owner = { ...this.host, heartbeatAt: observedAt }; this.emit(new Set([located.run.id])); return true;
  }

  /** Settle every active delegation owned by a worker that stopped without a terminal result. */
  recordWorkerInterrupted(
    agentId: string,
    reason: 'worker-lost' = 'worker-lost',
    detectedAt = new Date().toISOString(),
  ): DelegationInterruptionEvent[] {
    const events: DelegationInterruptionEvent[] = [];
    const changed = new Set<string>();
    for (const run of this.records) {
      for (const delegation of run.delegations) {
        if (delegation.agentId !== agentId || delegation.state !== 'active' || delegation.pmPending || pmFollowUpBlocked(delegation)) continue;
        const event: DelegationInterruptionEvent = {
          coordinatorId: run.coordinatorId,
          handle: delegation.handle,
          agentId,
          ...(delegation.attemptId ? { attemptId: delegation.attemptId } : {}),
          reason,
          lastObservedAt: delegation.progress?.lastMaterialProgressAt ?? delegation.dispatchedAt,
          detectedAt,
        };
        this.applyInterruption(delegation, event);
        changed.add(run.id);
        events.push(event);
      }
    }
    if (events.length > 0) this.emit(changed);
    return events;
  }

  /** The whole-snapshot saver keeps its old triggers. A per-run saver also observes persisted merges. */
  onDidChange(
    listener: RunChangeListener,
    { includePersistedMerges = false }: { includePersistedMerges?: boolean } = {},
  ): () => void {
    this.listeners.set(listener, includePersistedMerges);
    return () => this.listeners.delete(listener);
  }

  /** Publish a synchronous group of updates as one change. */
  batchChanges<T>(change: () => T): T {
    if (this.changeBatch) return change();
    const batch: NonNullable<RunLedger['changeBatch']> = { changed: new Set() };
    this.changeBatch = batch;
    try {
      return change();
    } finally {
      this.changeBatch = undefined;
      if (batch.progressOnly !== undefined) this.notifyChange(batch.progressOnly, batch.changed, batch.liveProgressOnly, batch.reordered);
    }
  }

  snapshot(): RunRecord[] {
    return structuredClone(this.records);
  }

  retainedRunIds(): ReadonlySet<string> {
    return new Set(this.records.map(run => run.id));
  }

  /** Detached references in the same order as the retained runs, including closed runs. */
  delegationRunRefs(): Array<{ coordinatorId: string; handle: string }> {
    return this.records.flatMap(run => run.delegations.map(task => ({ coordinatorId: run.coordinatorId, handle: task.handle })));
  }

  coordinatorOfDelegation(handle: string): string | undefined {
    return this.findDelegation(handle)?.run.coordinatorId;
  }

  delegationOwnership(coordinatorId: string, handle: string): { owner?: RunDelegationOwner } | undefined {
    const row = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    return row ? { owner: row.owner && { ...row.owner } } : undefined;
  }

  /** Facts used by result recovery and delivery. The first match is kept even if it is closed or foreign. */
  resultDeliveryFacts(handle: string, revision: number, coordinatorId?: string) {
    const located = coordinatorId === undefined ? this.findDelegation(handle) : this.findCoordinatorDelegation(coordinatorId, handle);
    const task = located?.delegation;
    if (!task) return undefined;
    const result = task.resultHistory?.find(row => row.ref.revision === revision);
    return {
      agentId: task.agentId,
      settledAt: task.settledAt,
      delivered: task.delivery?.state === 'delivered',
      recovery: task.resultRecovery,
      reservedRevision: task.resultReservation?.ref.revision,
      result: result && {
        attemptId: result.attemptId,
        settledEventId: result.settledEventId,
        conflict: !!result.conflict,
        scope: result.decisionScopes?.at(-1)?.state,
        decision: result.decision?.value,
      },
    };
  }

  /** Closed runs' closeouts for the cards on screen. Read on every change, so it copies no records. */
  closedRunCloseouts(): RunCardCloseout[] {
    const closeouts: RunCardCloseout[] = [];
    for (const run of this.records) {
      if (run.status !== 'closed' || !run.closeoutCompletionState) continue;
      closeouts.push({
        key: runPresentationKey(run),
        closeoutCompletionState: run.closeoutCompletionState,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
      });
    }
    return closeouts;
  }

  /**
   * v0.9.93: what an outcome anchor is computed from, for every closed run that has a closing turn. A run the
   * host closed with no coordinator turn active has none and is left out: Chat places no card for it. Read on
   * every change, so it copies no records.
   */
  closedRunAnchorFacts(): Array<{ runId: string; coordinatorId: string; closingTurnId: string; endedAt: string }> {
    const facts: ReturnType<RunLedger['closedRunAnchorFacts']> = [];
    for (const run of this.records) {
      if (run.status !== 'closed' || !run.closingTurnId || !run.endedAt) continue;
      facts.push({ runId: run.id, coordinatorId: run.coordinatorId, closingTurnId: run.closingTurnId, endedAt: run.endedAt });
    }
    return facts;
  }

  /**
   * v0.9.89 field fix: interrupted delegations that still need the coordinator's decision (no superseded or
   * abandoned disposition yet), for a once-only Chat notice. Read on every change, so it copies no records.
   * A user Stop is `cancelled`, never `interrupted`, so it never appears here.
   */
  unresolvedInterruptions(): Array<{
    handle: string;
    coordinatorId: string;
    agentId: string;
    requestedAgent: string;
    reason: DelegationInterruptionReason;
    work?: InterruptedWork;
  }> {
    const out: ReturnType<RunLedger['unresolvedInterruptions']> = [];
    for (const run of this.records) {
      for (const delegation of run.delegations) {
        if (delegation.state !== 'interrupted' || !delegation.interruption || pmFollowUpBlocked(delegation)) continue;
        if (delegation.dispositions.some((entry) => entry.disposition === 'superseded' || entry.disposition === 'abandoned')) continue;
        out.push({
          handle: delegation.handle,
          coordinatorId: run.coordinatorId,
          agentId: delegation.agentId,
          requestedAgent: delegation.requestedAgent,
          reason: delegation.interruption.reason,
          ...(delegation.interruption.work ? { work: structuredClone(delegation.interruption.work) } : {}),
        });
      }
    }
    return out;
  }

  /** Whether this in-memory view contains any lease that needs renewal or observation. */
  hasActiveDelegations(): boolean {
    return this.records.some((run) => run.delegations.some((delegation) => delegation.state === 'active'));
  }

  /**
   * Merge the freshest shared snapshot before a whole-array workspaceState write. Locally-owned rows
   * remain authoritative; a stale window can never replace another host's active row with its older copy.
   */
  snapshotForPersistence(latestPersisted: readonly unknown[]): RunRecord[] {
    this.mergePersistedRuns(latestPersisted);
    return this.snapshot();
  }

  /** Apply a persisted source without taking a snapshot of the entire live ledger. */
  mergePersistedRuns(latestPersisted: readonly unknown[]): void {
    const liveActivity = new Map(this.records.map(run => [run.id, run.activity]));
    this.mergeNormalizedRuns(latestPersisted.map(record => normalizeRun(record, (id, activity) => {
      const live = liveActivity.get(id);
      // The live entries already passed normalization with stable redaction. Reuse them only
      // when the stored rows match exactly, including their field order.
      return live && live.every(entry => activityWithStableRedaction.has(entry)) && sameStoredActivity(live, activity)
        ? live : normalizeRunActivity(activity);
    })));
  }

  /**
   * Start from the durable source order. Large activity lists can come from the live ledger when
   * the freshly read list is equal. Other fields and differing lists go through the usual merge.
   */
  snapshotForRunConsolidation(sources: readonly (readonly unknown[])[], options: RunLedgerOptions): RunRecord[] {
    const durable = new RunLedger([], options);
    const liveActivity = new Map(this.records.map(run => [run.id, run.activity]));
    const normalizedActivity = new Map<string, RunActivityItem[]>();
    for (const source of sources) {
      durable.mergeNormalizedRuns(source.map(record => normalizeRun(record, (id, activity) => {
        const live = liveActivity.get(id);
        if (!live || !sameStoredActivity(live, activity)) return normalizeRunActivity(activity);
        const previous = normalizedActivity.get(id);
        if (previous) return previous;
        // Reuse the live list only when normalization already verified every entry's
        // redaction is unchanged. Entries without that evidence are normalized again.
        const normalized = live.every(entry => activityWithStableRedaction.has(entry)) ? live : normalizeRunActivity(live);
        normalizedActivity.set(id, normalized);
        return normalized;
      })), true);
    }
    return durable.snapshot();
  }

  private mergeNormalizedRuns(records: readonly (RunRecord | undefined)[], consolidation = false): void {
    const changed = new Set<string>();
    const localById = new Map(this.records.map((run) => [run.id, run]));
    const added = new Set<string>();
    for (const externalRun of records) {
      if (!externalRun) continue;
      const localRun = localById.get(externalRun.id);
      if (!localRun) {
        // Consolidation owns its scratch ledger and detaches the final view. Its normalized
        // activity entries stay read-only, so repeated copies can share the captured array.
        const restored = consolidation
          ? { ...structuredClone({ ...externalRun, activity: [] }), activity: externalRun.activity }
          : structuredClone(externalRun);
        this.addRun(restored);
        localById.set(restored.id, restored);
        added.add(restored.id);
        continue;
      }
      // The merge replaces or reuses every other field. Only delegations can be edited in place.
      const { activity: oldActivity, ...before } = localRun;
      before.delegations = structuredClone(before.delegations);
      mergeRunFromSharedSnapshot(localRun, externalRun, this.host);
      const { activity, ...after } = localRun;
      // Absent and undefined fields store the same value. Compare activity without encoding its text.
      if (!isDeepStrictEqual(oldActivity, activity)
        || (!isDeepStrictEqual(before, after)
          && !isDeepStrictEqual(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after))))) {
        changed.add(localRun.id);
      }
    }
    this.records.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    this.pruneRuns(changed);
    const reordered = this.requestIndex?.reorder(this.records, added);
    const retained = this.retainedRunIds();
    for (const id of added) {
      if (retained.has(id)) changed.add(id);
      else changed.delete(id); // Inserted and pruned by the same merge.
    }
    // A merged disposition may complete a resolved run; the proof of leaving still comes only from this host.
    const at = new Date().toISOString();
    for (const run of this.records) {
      if (this.maybeCloseResolvedInterruptedRun(run, at)) changed.add(run.id);
    }
    if (changed.size || reordered) this.publishChange(false, changed, true, reordered);
  }

  list(): RunSummary[] {
    return this.records.slice().reverse().map(projectRunSummary);
  }

  get(id: string): RunRecord | undefined {
    const record = this.records.find((candidate) => candidate.id === id);
    return record ? structuredClone(record) : undefined;
  }

  /** The cards of the changed records and the requests they now belong to. */
  jobOutcomeRelatedIds(changed: ReadonlySet<string>): ReadonlySet<string> {
    return this.runRequestIndex().relatedIds(changed);
  }

  /** Read all records needed to build this card in one detached snapshot. Activity is a separate surface. */
  jobOutcomeRuns(id: string, copies?: WeakMap<RunRecord, { run: RunRecord; chain: RunRecord[] }>): { run?: RunRecord; chain: RunRecord[] } {
    const found = this.runRequestIndex().find(id);
    if (!found) return { chain: [] };
    const before = copies?.get(found);
    if (before) return before;
    const run = { ...found, activity: [] };
    const records = this.requestRunsOf(run);
    const snapshot = structuredClone({ run, chain: records.map(row => row === found ? run : { ...row, activity: [] }) });
    if (copies) {
      records.forEach((row, index) => copies.set(row, { run: snapshot.chain[index], chain: snapshot.chain }));
      copies.set(found, snapshot);
    }
    return snapshot;
  }

  observeMessage(message: Message): void {
    if (message.from === 'user' && message.type === 'ask.question' && message.to !== '*') {
      const pending = this.pendingFor(message.correlationId ?? message.id);
      pending.objective = redactEvidenceText(String(message.payload.instruction ?? ''));
      this.emit(new Set());
      return;
    }

    // A message without a verified thread key is intentionally omitted. Including it just because the PM
    // or a worker once belonged to the run is the cross-run contamination this ledger exists to prevent.
    if (!message.correlationId) {
      return;
    }

    const affected = this.records.filter((run) => run.status === 'open' && this.messageBelongsToRun(run, message));
    const changed = new Set(affected.map(run => run.id));
    for (const run of affected) {
      this.appendActivity(run, message);
    }
    // Agent-scope cancel_task uses the existing host terminal receipt. Keep its exact provenance even
    // if the coordinator's tools were rebuilt and no longer have the original dispatch listener.
    const cancellation = message.payload.metadata as { cancelled?: boolean; cancellationProvenance?: CoordinatorCancellationProvenance } | undefined;
    const provenance = cancellation?.cancellationProvenance;
    if (message.type === 'system.error' && cancellation?.cancelled === true
      && provenance?.kind === 'coordinator-tool' && provenance.actorId === message.to) {
      const cancelled = this.cancelDelegation({
        coordinatorId: message.to, agentId: message.from, handle: message.correlationId,
        reason: String(message.payload.instruction ?? ''), cancelledAt: message.timestamp, provenance,
      });
      if (cancelled) changed.add(cancelled.id);
    }
    const recordedOutcome = this.recordTurnOutcome(affected, message);

    // A reply on a thread no run of this agent holds yet. A run that opens for the thread takes it as the
    // coordinator's last reply in that run.
    if ((message.to === 'user' || message.to === 'unode')
      && (message.type === 'task.complete' || message.type === 'task.partial')
      && !affected.some((run) => run.coordinatorId === message.from)) {
      const unclaimedReplyTurnId = turnIdOf(message);
      if (unclaimedReplyTurnId) {
        keepUnclaimed(this.unclaimedReplyTurns, unclaimedKey(message.from, message.correlationId), unclaimedReplyTurnId);
      }
      keepUnclaimed(this.unclaimedReplies, unclaimedKey(message.from, message.correlationId),
        { type: message.type, at: message.timestamp, ...(unclaimedReplyTurnId ? { turnId: unclaimedReplyTurnId } : {}) });
    }

    // A coordinator closeout is trustworthy only when it is in that run's thread. `unode` is the internal
    // async-result bridge; its completion is rendered in the same chat transcript as a user-facing reply.
    if ((message.to === 'user' || message.to === 'unode')
      && (message.type === 'task.complete' || message.type === 'task.partial')) {
      const continues = (message.payload.metadata as { continuesInTurn?: unknown } | undefined)?.continuesInTurn === true;
      for (const run of affected.filter((candidate) => candidate.coordinatorId === message.from)) {
        // v0.9.100: one more turn follows this reply. That turn's reply ends the run, once.
        const owed = owedContinuation(run);
        if (continues && owed) {
          const turnId = turnIdOf(message);
          owed.reply = { type: message.type, at: message.timestamp, ...(turnId ? { turnId } : {}) };
          continue;
        }
        this.endContinuation(run, message.timestamp);
        this.closeRunOnReply(run, message.type, message.timestamp, turnIdOf(message));
        if (run.status !== 'open') delete run.continuationPending;
      }
      // A reply that could not close its run, because work of the run is still running, is the coordinator's last
      // word in the run so far. A later reply replaces it; one without a turn id leaves no position at all.
      const replyTurnId = turnIdOf(message);
      for (const run of affected) {
        if (run.coordinatorId !== message.from) continue;
        if (run.status === 'open' && replyTurnId) this.lastCoordinatorReplyTurns.set(run.id, replyTurnId);
        else this.lastCoordinatorReplyTurns.delete(run.id);
        if (run.status !== 'open') this.stoppedCoordinatorTurns.delete(run.id);
      }
    }
    // v0.9.100: the continuation itself ended in an error or a Stop, so its reply will not come.
    if ((message.to === 'user' || message.to === 'unode') && message.type === 'system.error') {
      for (const run of affected) {
        if (run.coordinatorId === message.from && owedContinuation(run)) this.endInterruptedContinuation(run, message.timestamp);
      }
    }
    // v0.9.94: the person stopped the coordinator's turn in the run's own thread. The stop is a typed fact of the
    // terminal message, never read from its text. If nothing of the run is left running, the run ends here.
    if ((message.to === 'user' || message.to === 'unode') && message.type === 'system.error'
      && (message.payload.metadata as { cancelled?: unknown } | undefined)?.cancelled === true) {
      const stoppedTurnId = turnIdOf(message);
      for (const run of affected) {
        if (run.coordinatorId !== message.from || run.status !== 'open' || !stoppedTurnId) continue;
        this.stoppedCoordinatorTurns.set(run.id, stoppedTurnId);
        this.closeStoppedRunOfIdleCoordinator(run, message.timestamp);
      }
      // A run of this thread that is recorded later, because its task was admitted after the stop, takes it too.
      if (stoppedTurnId && message.correlationId) {
        keepUnclaimed(this.stoppedThreadTurns, unclaimedKey(message.from, message.correlationId), stoppedTurnId);
      }
    }
    let latched = false;
    if ((message.to === 'user' || message.to === 'unode')
      && (message.type === 'task.complete' || message.type === 'task.partial' || message.type === 'system.error')) {
      for (const run of this.records) {
        if (run.status === 'open' && run.coordinatorId === message.from && !this.messageBelongsToRun(run, message)
          && !this.coordinatorLeftRuns.has(run.id)) {
          this.coordinatorLeftRuns.add(run.id);
          latched = true;
        }
      }
    }
    if (changed.size || latched || recordedOutcome) {
      // A run this reply lets the host close was left by the turn that sent the reply: that is the coordinator
      // turn active at the close.
      this.hostCloseTurn = latched ? { coordinatorId: message.from, turnId: turnIdOf(message) } : undefined;
      try {
        // The exact progress shape cannot enter the terminal reply, continuation or stop branches above.
        this.emit(changed, message.timestamp, ordinaryLogMessage(message) && !latched && !recordedOutcome);
      } finally {
        this.hostCloseTurn = undefined;
      }
    }
  }

  /**
   * v0.9.91: keep a terminal message's turn outcome receipt in the run the host resolved for that turn. The receipt
   * names its run and agent; it is kept only when that run owns the message's thread and the receipt's agent sent
   * it. The ledger stores the receipt and never reads it back as control state.
   */
  private recordTurnOutcome(affected: readonly RunRecord[], message: Message): boolean {
    if (message.type !== 'task.complete' && message.type !== 'task.partial' && message.type !== 'system.error') return false;
    const receipt = parseTurnOutcomeReceipt((message.payload.metadata as { turnOutcome?: unknown } | undefined)?.turnOutcome);
    if (!receipt?.runId || receipt.agentId !== message.from) return false;
    const run = affected.find((candidate) => candidate.id === receipt.runId);
    if (!run) return false;
    const merged = mergeTurnOutcomes(run.turnOutcomes, [{ state: 'available', receipt }]);
    if (JSON.stringify(merged) === JSON.stringify(run.turnOutcomes)) return false;
    run.turnOutcomes = merged;
    const delegation = run.delegations.find(row => row.handle === message.correlationId && row.agentId === message.from);
    const reservation = delegation?.resultReservation;
    const metadata = message.payload.metadata;
    if (delegation && reservation && message.to === run.coordinatorId
        && this.attemptsStartedHere.has(attemptKey(delegation.handle, reservation.ref.revision))
        && reservation.attemptId === metadata?.delegationAttemptId && receipt.turnId === metadata.turnId
        && !delegation.resultHistory?.some(row => row.ref.revision === reservation.ref.revision)) {
      const fact = executionFact(receipt);
      const prior = this.terminalToolFacts.get(delegation);
      // A later confirmed receipt cannot resolve an earlier unknown tool execution.
      if (fact && prior?.execution !== 'unknown' && (!prior || fact.execution !== 'not-executed')) {
        this.terminalToolFacts.set(delegation, { schemaVersion: 1, settledEventId: reservation.settledEventId, ...fact });
      }
    }
    return true;
  }

  /**
   * v0.9.92: keep one ended turn's entry in the run the host resolved for it. The run is named by the event and
   * must hold the turn: its coordinator's own thread, or a delegation it gave this agent. A closed run still
   * takes the entry of its closing turn. Returns whether the ledger changed.
   */
  recordTurn(agentId: string, event: {
    turnId: string;
    correlationId: string;
    runId?: string;
    usageUnitId?: string;
    ended: RunTurnEnding;
    timing: TurnTiming;
    work?: RunTurnWork;
  }): boolean {
    if (!event.runId) {
      // No run held this thread when the turn ended. If one opens for it, the turn is that run's.
      const { runId: _none, ...turn } = event;
      keepUnclaimed(this.unclaimedTurns, unclaimedKey(agentId, event.correlationId), turn);
      return false;
    }
    const run = this.records.find((candidate) => candidate.id === event.runId);
    if (!run) return false;
    const holdsTurn = (run.coordinatorId === agentId && this.ownsCorrelation(run, event.correlationId))
      || run.delegations.some((delegation) => delegation.handle === event.correlationId && delegation.agentId === agentId);
    if (!holdsTurn) return false;
    const entry = parseRunTurnEntry({ state: 'recorded', agentId, ...event });
    if (!entry) {
      // The host named this run for the turn but the entry is not one it could have built: counted, not kept.
      const dropped = Math.min(MAX_TURN_OUTCOME_COUNT, run.droppedTurns + 1);
      const changed = new Set(dropped === run.droppedTurns ? [] : [run.id]);
      run.droppedTurns = dropped;
      this.emit(changed);
      return true;
    }
    const merged = mergeRunTurnEntries(run.turns, [entry]);
    if (JSON.stringify(merged) === JSON.stringify(run.turns)) return false;
    run.turns = merged;
    this.emit(new Set([run.id]), entry.state === 'recorded' ? entry.timing.settledAt : undefined);
    return true;
  }

  /** A confirmed effect can arrive after the turn ended. Join only the exact retained agent and turn. */
  recordConfirmedTurnWrite(agentId: string, turnId: string): void {
    const runs = this.records.filter(run => run.turns.some(turn => turn.turnId === turnId));
    if (runs.length === 1) {
      const turn = runs[0].turns.find(entry => entry.turnId === turnId);
      if (turn?.state !== 'recorded' || turn.agentId !== agentId || turn.work?.confirmedFileWrite) return;
      turn.work = { categories: turn.work?.categories ?? [], confirmedFileWrite: true };
      this.emit(new Set([runs[0].id]));
    } else if (!runs.length) {
      for (const [key, turn] of this.unclaimedTurns) {
        if (turn.turnId === turnId && key === unclaimedKey(agentId, turn.correlationId)) {
          turn.work = { categories: turn.work?.categories ?? [], confirmedFileWrite: true };
        }
      }
    }
  }

  /**
   * v0.9.94: the run a coordinator's top-level turn belongs to, for that turn's request closeout: its state and
   * its tasks by state, as held now. Found by the turn's own thread among the open runs, by a turn the run
   * recorded, by the turn that opened it, or by the run's id; always a run of this coordinator. It reads one run
   * and copies nothing else. Of several runs one turn opened, the earliest recorded is given.
   */
  requestRunFacts(
    coordinatorId: string,
    where: { correlationId: string } | { turnId: string } | { openingTurnId: string } | { runId: string },
  ): RequestRunObservation | undefined {
    const run = this.records.find((candidate) => {
      if (candidate.coordinatorId !== coordinatorId) return false;
      if ('runId' in where) return candidate.id === where.runId;
      if ('correlationId' in where) return candidate.status === 'open' && this.ownsCorrelation(candidate, where.correlationId);
      if ('openingTurnId' in where) return candidate.openingTurnId === where.openingTurnId;
      return candidate.openingTurnId === where.turnId || candidate.closingTurnId === where.turnId
        || candidate.turns.some((entry) => entry.turnId === where.turnId && entry.agentId === coordinatorId);
    });
    return run ? requestRunObservation({ ...run, delegations: run.delegations.map(delegation => ({
      handle: delegation.handle, state: delegation.state, cancellation: pmCancellationStatus(delegation),
    })) }) : undefined;
  }

  /** v0.9.94: the agents a run gave work to, once each, in the order of their first dispatch. */
  runAgentIds(runId: string): string[] {
    const run = this.records.find((candidate) => candidate.id === runId);
    return run ? [...new Set(run.delegations.map((delegation) => delegation.agentId))] : [];
  }

  /**
   * v0.9.91: the open run a finished turn belongs to: a thread its coordinator owns, or a delegation that run gave
   * this agent. The same membership the ledger uses for activity; never inferred from an agent id alone.
   */
  turnRunId(agentId: string, correlationId: string): string | undefined {
    return this.records.find((run) => run.status === 'open' && (
      (run.coordinatorId === agentId && this.ownsCorrelation(run, correlationId))
      || run.delegations.some((delegation) => delegation.handle === correlationId && delegation.agentId === agentId)
    ))?.id;
  }

  recordDelegationDispatched(event: {
    started?: true;
    resultCompletion?: { attemptId: string; settledEventId: string };
    coordinatorId: string;
    handle: string;
    requestedAgent: string;
    agentId: string;
    instruction: string;
    contract?: EffectiveTaskContract;
    attemptId?: string;
    verificationPlan?: VerificationPlan;
    scope?: DelegationTaskScope;
    scopeMode?: 'per-turn-requested' | 'fixed-session-permissions';
    requestedScopeNotEnforced?: true;
    routing?: DelegationRoutingReceipt;
    route?: RunRouteReceipt;
    dispatchedAt?: string;
    replacesHandle?: string;
    replacementReason?: string;
    /** v0.9.101 (G3): set when the replaced task is a settled one a resume_ref named, not an interrupted one. */
    replacementBasis?: 'resume-ref' | 'continuation';
    resumesPreparationHandle?: string;
    pathBases?: { contract?: string; changes?: string };
    /** v0.9.93: the typed retry link of a host retry. Validated here; a link that breaks a rule is not kept. */
    retryOfHandle?: string;
    retryStage?: RetryStage;
    /** Canonical key for the coordinator turn that emitted this dispatch. */
    originCorrelationId?: string;
    /** v0.9.93: the id of that turn. It becomes the run's opening turn when this dispatch creates the run. */
    originTurnId?: string;
  }): string {
    // A host retry belongs to the run of the attempt it retries. The typed link names that attempt exactly, so
    // the run is found by it and not by the turn the coordinator happens to be in: a retry is dispatched when
    // the first result arrives, and by then the coordinator may be idle or working on another request.
    // Only a link that the parent's run keeps may choose the run. The whole decision is taken against that run
    // first: a half pair, an unknown stage, a link to itself, or a parent that was not dispatched strictly
    // earlier is refused, and a refused link leaves the dispatch in the run of its own request, with the reason
    // it was refused for. It must not have moved the dispatch into another request's run first.
    const dispatchedAt = event.dispatchedAt ?? new Date().toISOString();
    const retry = parseRetryLink(event);
    const parentRun = retry.state === 'valid' && retry.link.retryOfHandle !== event.handle
      ? this.openRunHoldingAttempt(event.coordinatorId, retry.link.retryOfHandle)
      : undefined;
    const linkInParentRun = parentRun ? this.admittedRetryLink(parentRun, event.handle, dispatchedAt, retry) : undefined;
    const pending = this.findCoordinatorDelegation(event.coordinatorId, event.handle);
    const preparation = event.resumesPreparationHandle && event.resumesPreparationHandle !== event.handle
      ? this.findCoordinatorDelegation(event.coordinatorId, event.resumesPreparationHandle)
      : undefined;
    const resumed = preparation?.delegation.pmPending === 'access' && preparation.delegation.state === 'active'
      ? preparation : undefined;
    const pendingRun = pending?.delegation.pmPending ? pending.run : resumed?.run;
    const changed = new Set<string>();
    const run = pendingRun ?? (parentRun && linkInParentRun && !linkInParentRun.retryLinkGap
      ? parentRun : this.openRunFor(changed, event.coordinatorId, event.originCorrelationId, dispatchedAt, event.originTurnId));
    const requestedScope = scopeSummary(event.scope);
    const route = event.route ? sanitizeRouteReceipt(event.route) : undefined;
    const routing = event.routing ? sanitizeRoutingReceipt(event.routing) : undefined;
    const index = run.delegations.findIndex(candidate => candidate.handle === event.handle);
    let delegation = run.delegations[index];
    if (delegation?.pmPending && (delegation.state !== 'active' || pmFollowUpBlocked(delegation))) return run.id;
    changed.add(run.id);
    if (!delegation || delegation.pmPending) {
      delegation = {
        handle: event.handle,
        requestedAgent: redactEvidenceText(event.requestedAgent),
        agentId: event.agentId,
        instruction: redactEvidenceText(event.instruction),
        ...(event.contract ? { contract: structuredClone(event.contract) } : {}),
        ...(event.contract?.fixesOf?.length ? { fixesFindings: structuredClone(event.contract.fixesOf) } : {}),
        ...(event.attemptId ? { attemptId: event.attemptId } : {}),
        ...(event.started === true ? { started: true as const } : {}),
        ...(sanitizePathBases(event.pathBases) ? { pathBases: sanitizePathBases(event.pathBases) } : {}),
        ...(event.verificationPlan ? { verificationPlan: sanitizeVerificationPlan(event.verificationPlan) } : {}),
        dispatchedAt,
        ...(requestedScope ? { temporaryScope: requestedScope } : {}),
        ...(event.scopeMode ? { scopeMode: event.scopeMode } : {}),
        ...(event.requestedScopeNotEnforced === true && event.scopeMode === 'fixed-session-permissions'
          && !event.scope && event.contract?.effects.writeScope ? { requestedScopeNotEnforced: true as const } : {}),
        ...(route ? { route } : {}),
        ...(routing ? { routing } : {}),
        state: 'active',
        ...(this.host ? { owner: { ...this.host, heartbeatAt: dispatchedAt } } : {}),
        ...(delegation?.pmClosures ? { pmClosures: delegation.pmClosures } : {}),
        ...(delegation?.pmWakes ? { pmWakes: delegation.pmWakes } : {}),
        dispositions: [],
        resultReservation: { coordinatorId: event.coordinatorId, ref: { handle: event.handle, revision: 1 },
          attemptId: event.resultCompletion?.attemptId ?? event.attemptId ?? uuidv4(), settledEventId: event.resultCompletion?.settledEventId ?? uuidv4() },
        // The decision taken against the parent's run stands wherever the dispatch is recorded: a link that run
        // refused keeps that reason, and is not named again by where its parent turned out to be.
        ...(linkInParentRun ?? this.admittedRetryLink(run, event.handle, dispatchedAt, retry)),
      };
      if (index === -1) run.delegations.push(delegation);
      else run.delegations[index] = delegation;
      this.liveDispatchInstructions.set(delegation, event.instruction);
      this.attemptsStartedHere.add(attemptKey(delegation.handle, delegation.resultReservation?.ref.revision));
    } else if (delegation.state === 'active' && this.host) {
      delegation.owner = { ...this.host, heartbeatAt: dispatchedAt };
      this.attemptsStartedHere.add(attemptKey(delegation.handle, delegation.resultReservation?.ref.revision));
    }
    const pendingScopeApplication = this.pendingScopeApplications.get(delegation.handle);
    if (pendingScopeApplication) {
      if (!delegation.requestedScopeNotEnforced) {
        delegation.temporaryScope = pendingScopeApplication;
        delegation.scopeMode = 'per-turn-enforced';
      }
      this.pendingScopeApplications.delete(delegation.handle);
    }
    const pendingProgress = this.pendingProgressByHandle.get(delegation.handle);
    if (pendingProgress && pendingProgress.agentId === delegation.agentId) {
      delegation.progress = sanitizeProgress(pendingProgress.progress);
      this.pendingProgressByHandle.delete(delegation.handle);
    }
    // MessageBus delivers the assignment synchronously. A fast worker can publish its context manifest
    // before TeamTools returns from send() and invokes this receipt callback, so attach that exact
    // post-dispatch manifest rather than losing the first worker turn from the run account.
    const workerManifest = this.latestManifests.get(event.handle);
    if (workerManifest && Date.parse(workerManifest.recordedAt) >= Date.parse(delegation.dispatchedAt)) {
      this.appendContextReceipt(run, workerManifest);
    }
    // TeamTools records the receipt after MessageBus delivers task.assign. The handle is not owned until
    // this point, so the bus observer correctly omitted that message. Add this host-observed receipt once.
    this.appendActivity(run, {
      id: event.handle,
      correlationId: event.handle,
      from: event.coordinatorId,
      to: event.agentId,
      type: 'task.assign',
      priority: 'high',
      payload: { instruction: event.instruction },
      timestamp: dispatchedAt,
    });
    if (resumed) {
      changed.add(resumed.run.id);
      const original = resumed.delegation;
      const reason = 'Resumed after access was granted.';
      applyCancellation(original, dispatchedAt, reason);
      original.dispositions.push({ handle: original.handle, agentId: original.agentId, disposition: 'superseded',
        reason, replacementHandle: delegation.handle, recordedAt: dispatchedAt, outcome: 'no-evidence' });
    }
    if (event.replacesHandle && event.replacementReason && event.replacesHandle !== delegation.handle) {
      const replaced = this.findCoordinatorDelegation(event.coordinatorId, event.replacesHandle);
      const original = replaced?.delegation;
      // v0.9.101 (G3): a retry by resume_ref replaces a settled task that did not finish, in this same step, and only
      // one that nothing has superseded or abandoned yet. An interrupted task is replaced as before.
      const settledReplacement = event.replacementBasis === 'resume-ref' || event.replacementBasis === 'continuation';
      const replaceable = settledReplacement
        ? original?.state === 'settled' && terminalDisposition(original) === undefined
        : original?.state === 'interrupted';
      if (original && replaceable && !original.dispositions.some((entry) =>
        entry.disposition === 'superseded' && entry.replacementHandle === delegation!.handle)) {
        const reason = redactEvidenceText(event.replacementReason);
        original.dispositions.push({
          handle: original.handle,
          agentId: original.agentId,
          disposition: 'superseded',
          reason,
          replacementHandle: delegation.handle,
          recordedAt: dispatchedAt,
          outcome: settledReplacement ? original.evidence?.outcome ?? 'no-evidence' : 'no-evidence',
          ...(original.currentResultRevision !== undefined ? { resultRevision: original.currentResultRevision } : {}),
        });
        if (settledReplacement) {
          // The settled result's decision is the replacement, as a recorded superseded decision makes it.
          const result = original.resultHistory?.find((row) => row.ref.revision === original.currentResultRevision);
          if (result) result.decision = { value: 'superseded', recordedAt: dispatchedAt, reason };
        }
        changed.add(replaced.run.id);
        this.recomputeClosedCloseouts(original.handle, changed);
      }
    }
    this.emit(changed, dispatchedAt);
    return run.id;
  }

  /**
   * v0.9.93: the retry link of a new attempt, checked against one run: the run that holds its parent, before the
   * dispatch is given a run, or else the run it joins. The parent must be a strictly earlier attempt of that
   * run. A link that fails is dropped and its reason kept; it is never repaired.
   */
  private admittedRetryLink(
    run: RunRecord,
    handle: string,
    dispatchedAt: string,
    parsed: RetryLinkParse,
  ): Pick<RunDelegation, 'retryOfHandle' | 'retryStage' | 'retryLinkGap'> {
    if (parsed.state === 'absent') return {};
    if (parsed.state === 'rejected') return { retryLinkGap: parsed.gap };
    const link = parsed.link;
    if (link.retryOfHandle !== handle
        && !run.delegations.some((candidate) => candidate.handle === link.retryOfHandle)
        && this.records.some((other) => other !== run
          && other.delegations.some((candidate) => candidate.handle === link.retryOfHandle))) {
      return { retryLinkGap: 'cross-run' };
    }
    const gap = rejectedRetryLinks([
      ...run.delegations,
      { handle, dispatchedAt, ...link },
    ]).get(handle);
    return gap ? { retryLinkGap: gap } : { ...link };
  }

  recordRefusedDispatch(event: {
    coordinatorId: string;
    handle?: string;
    requestedAgent: string;
    reason: string;
    recordedAt?: string;
    originCorrelationId?: string;
    originTurnId?: string;
    taskState?: 'no-executor' | 'policy-refused' | 'not-started' | 'needs-access';
    policyId?: string;
    /** v0.9.101 (H2a): with `needs-access`, what the kept work waits for. */
    awaitingAccess?: readonly RunAccessNeedInput[];
  }): void {
    const receipt: RunRefusedDispatch = {
      ...(event.handle ? { handle: event.handle } : {}),
      requestedAgent: redactEvidenceText(event.requestedAgent),
      reason: redactEvidenceText(event.reason),
      recordedAt: event.recordedAt ?? new Date().toISOString(),
      ...(isRefusalTaskState(event.taskState) ? { taskState: event.taskState } : {}),
      ...(event.policyId ? { policyId: redactEvidenceText(event.policyId) } : {}),
    };
    const run = event.originCorrelationId ? this.openRunForCorrelation(event.coordinatorId, event.originCorrelationId) : undefined;
    // v0.9.106 (Codex's audit of 63658176, RC-1): a refusal that comes after its request ended (a start refused once the
    // coordinator had replied) belongs to that request's run, which is closed. Before, it waited in memory for a run
    // that would never open, and neither the saved runs nor the evidence pack had it.
    const changed = new Set<string>();
    const ended = !run && event.taskState !== 'needs-access' && event.originCorrelationId
      ? this.endedRunForThread(changed, event.coordinatorId, event.originCorrelationId, receipt.recordedAt, event.originTurnId)
      : undefined;
    // v0.9.101 (H2a): work kept waiting has a run, as a policy refusal does, and the run is marked waiting in this write.
    if (event.taskState === 'needs-access') {
      const waiting = run ?? this.openRunFor(changed, event.coordinatorId, event.originCorrelationId, receipt.recordedAt, event.originTurnId);
      changed.add(waiting.id);
      waiting.refusedDispatches.push(receipt);
      const before = waiting.awaitingAccess && !waiting.awaitingAccess.ended ? waiting.awaitingAccess.needs : [];
      this.markAwaitingAccess(waiting, [...before, ...(event.awaitingAccess ?? [])], receipt.recordedAt);
    } else if (run) {
      changed.add(run.id);
      run.refusedDispatches.push(receipt);
    } else if (ended) {
      // Recorded once: the same refusal recorded again adds nothing.
      if (!ended.refusedDispatches.some((entry) => refusalKey(entry) === refusalKey(receipt))) {
        changed.add(ended.id);
        ended.refusedDispatches.push(receipt);
        // v0.9.106 (retest 3): the close was decided without it. Computed again by the rules of that close, so a
        // request whose only dispatch never started is not left Complete.
        if (typeof ended.closingReplyPartial === 'boolean' && !ended.closeoutBasis) {
          this.applyReplyCloseout(ended, ended.closingReplyPartial ? 'task.partial' : 'task.complete');
        }
      }
    } else if (event.taskState === 'policy-refused') {
      this.openRunFor(changed, event.coordinatorId, event.originCorrelationId, receipt.recordedAt, event.originTurnId).refusedDispatches.push(receipt);
    } else {
      this.pendingFor(event.originCorrelationId, event.coordinatorId).refusedDispatches.push(receipt);
    }
    this.emit(changed);
  }

  recordReviewObservation(observation: ArtifactReviewObservation): void {
    const sanitized = normalizeReviewObservation(observation);
    if (!sanitized) return;
    const run = this.records.find((candidate) => candidate.delegations.some(
      (delegation) => delegation.attemptId === sanitized.reviewerAttemptId,
    ));
    if (!run) return;
    if (run.reviewObservations.some((entry) => entry.reviewerAttemptId === sanitized.reviewerAttemptId)) return;
    run.reviewObservations.push(sanitized);
    this.emit(new Set([run.id]));
  }

  recordDelegationEvidence(event: {
    handle: string;
    agentId: string;
    outcome: DelegationOutcome;
    evidence: DelegationEvidenceRecord;
    /**
     * v0.9.97: false for a wait that timed out. That is the wait's end, not the
     * attempt's: its evidence is kept and the delegation stays active, so a later result, cancellation or
     * interruption is still recorded. Absent means ended, as every caller before v0.9.97 meant.
     */
    executionEnded?: boolean;
  }): void {
    const located = this.findDelegation(event.handle);
    if (!located) {
      return;
    }
    if ((located.delegation.state === 'cancelled' || located.delegation.state === 'interrupted') && !pmClosureOf(located.delegation)) {
      return;
    }
    if (event.executionEnded === false) {
      if (located.delegation.state !== 'active') return;
      const evidence = sanitizeEvidence(event.evidence);
      const changed = !isDeepStrictEqual(located.delegation.evidence, evidence);
      located.delegation.evidence = evidence;
      this.emit(new Set(changed ? [located.run.id] : []));
      return;
    }
    let before = structuredClone(located.delegation);
    located.delegation.state = 'settled';
    located.delegation.settledAt ??= located.delegation.progress?.settledAt ?? new Date().toISOString();
    const evidence = sanitizeEvidence(event.evidence);
    const observedPaths = located.delegation.diffDigest?.files.map((file) => file.path) ?? [];
    evidence.changedFiles = [...new Set([...evidence.changedFiles, ...observedPaths])];
    located.delegation.evidence = evidence;
    const closure = pmClosureOf(located.delegation);
    if (closure && closure.state !== 'failed' && this.settlePmTaskClosure(closure.target, closure.actionId, 'settled')) {
      before = structuredClone(located.delegation);
    }
    if (evidence.unrecordedWrites) {
      located.delegation.diffDigest = undefined;
      located.delegation.diffDigestUnavailable = 'unrecorded-write';
    } else if (!located.delegation.diffDigestUnavailable) {
      if (evidence.changedFiles.length === 0) {
        located.delegation.diffDigest = makeRunDiffDigest([]);
      } else if (!located.delegation.diffDigest || evidence.changedFiles.some((path) => !observedPaths.includes(path))) {
        located.delegation.diffDigest = undefined;
        located.delegation.diffDigestUnavailable = 'file-content-not-observed';
      }
    }
    // v0.9.101 (G3): a replacement that finishes after its original's run closed.
    const changed = new Set(isDeepStrictEqual(before, located.delegation) ? [] : [located.run.id]);
    this.recomputeClosedCloseouts(event.handle, changed);
    this.emit(changed);
  }

  /** Mark a settled async result as still owned by the delivery mailbox. */
  resultIdentity(coordinatorId: string, handle: string): ResultCompletionIdentity | undefined {
    return this.readResultIdentity(coordinatorId, handle, false);
  }

  /** A stopped turn may close the run while its confirmed delivery is still being journaled. */
  resultIdentityForDeliveryRecord(coordinatorId: string, handle: string): ResultCompletionIdentity | undefined {
    return this.readResultIdentity(coordinatorId, handle, true);
  }

  private readResultIdentity(coordinatorId: string, handle: string, recordingDelivery: boolean): ResultCompletionIdentity | undefined {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || !['active', 'settled'].includes(located.delegation.state)) return undefined;
    const value = located.delegation.resultReservation;
    if (!value || value.coordinatorId !== coordinatorId || located.delegation.resultRecovery === 'decision-scope-unknown') return undefined;
    const result = located.delegation.resultHistory?.find(row => row.ref.revision === value.ref.revision);
    // A closed run can offer only rework still owed. Its exact delivered revision is also available to the journal.
    if (located.run.status !== 'open' && !reworkOwedAfterClose(located.delegation)
      && !(recordingDelivery && result?.delivery === 'delivered'
        && result.attemptId === value.attemptId && result.settledEventId === value.settledEventId)) return undefined;
    return !result?.conflict && result?.decisionScopes?.at(-1)?.state !== 'closed' ? structuredClone(value) : undefined;
  }

  /** Legacy migration uses a unique ledger-proven settlement, never guesses from result prose. */
  adoptLegacyResultIdentity(coordinatorId: string, handle: string, agentId: string): ResultCompletionIdentity | undefined {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || located.delegation.agentId !== agentId || located.delegation.state !== 'settled'
      || located.delegation.delivery?.state === 'delivered' || located.delegation.dispositions.some(row => row.disposition === 'needs-rework')) return undefined;
    const history = normalizeDelegationResults(located.delegation).resultHistory;
    if (!history || history.length !== 1 || history[0].conflict || history[0].delivery !== 'pending') return undefined;
    const row = history[0];
    const { delegation, run } = located;
    const changed = delegation.resultReservation === undefined
      || delegation.currentResultRevision !== row.ref.revision
      || !isDeepStrictEqual(delegation.resultHistory, history);
    delegation.resultReservation ??= { coordinatorId, ref: row.ref, attemptId: row.attemptId, settledEventId: row.settledEventId };
    delegation.resultHistory = history;
    delegation.currentResultRevision = row.ref.revision;
    this.emit(new Set(changed ? [run.id] : []));
    return this.resultIdentity(coordinatorId, handle);
  }

  beginResultRework(coordinatorId: string, handle: string): void {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    // v0.9.106: a rework the coordinator asks for on a result whose run has closed (its reply closed the run while the
    // result still waited for a decision) is still a rework of that result: its next revision is reserved here, like a
    // late result of a closed run, so the reply is delivered. Without it the teammate redid the work and the coordinator
    // never received it. The run stays closed; its closeout is recomputed when the revision settles.
    if (!located || pmFollowUpBlocked(located.delegation)) return;
    const previous = located.delegation.resultReservation;
    located.delegation.resultReservation = { coordinatorId, ref: { handle, revision: (previous?.ref.revision ?? 1) + 1 },
      attemptId: uuidv4(), settledEventId: uuidv4() };
    located.delegation.state = 'active';
    delete located.delegation.outcomePresentationV1;
    this.terminalToolFacts.delete(located.delegation);
    this.liveDispatchInstructions.delete(located.delegation);
    this.attemptsStartedHere.add(attemptKey(handle, located.delegation.resultReservation.ref.revision));
    delete located.delegation.delivery; this.emit(new Set([located.run.id]));
  }

  recordResultSettlement(identity: ResultCompletionIdentity, state: 'ready' | 'failed'): void {
    const located = this.findCoordinatorDelegation(identity.coordinatorId, identity.ref.handle);
    if (!located || JSON.stringify(located.delegation.resultReservation) !== JSON.stringify(identity)) return;
    const old = located.delegation.resultHistory ?? [];
    if (old.some(row => row.ref.revision === identity.ref.revision)) return;
    located.delegation.resultHistory = mergeStandingResults(old, [{ ref: identity.ref, attemptId: identity.attemptId,
      settledEventId: identity.settledEventId, state, delivery: 'pending' }]);
    located.delegation.currentResultRevision = identity.ref.revision;
    taskTiming('attempt-settled');
    located.delegation.resultSettledAt = { ...located.delegation.resultSettledAt, [String(identity.ref.revision)]: new Date().toISOString() };
    located.delegation.state = 'settled';
    const presentation = this.terminalToolFacts.get(located.delegation);
    this.terminalToolFacts.delete(located.delegation);
    if (presentation?.settledEventId === identity.settledEventId) located.delegation.outcomePresentationV1 = presentation;
    const closure = pmClosureOf(located.delegation);
    const published = closure && closure.state !== 'failed' && this.settlePmTaskClosure(closure.target, closure.actionId, 'settled');
    const changed = new Set(!published || located.delegation.resultRecovery !== undefined ? [located.run.id] : []);
    delete located.delegation.resultRecovery;
    this.recomputeClosedCloseouts(identity.ref.handle, changed);
    this.emit(changed);
  }

  resultScope(coordinatorId: string, handle: string, event: ResultScopeEvent): void {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located) return;
    const changed = new Set<string>();
    for (const result of located.delegation.resultHistory ?? []) {
      if (result.decisionScopes?.at(-1)?.state === 'closed' || event.state === 'reopened'
        && result.decisionScopes?.at(-1)?.state !== 'suspended') continue;
      const scopes = [...(result.decisionScopes ?? []), structuredClone(event)].slice(-256);
      if (!isDeepStrictEqual(scopes, result.decisionScopes)) changed.add(located.run.id);
      result.decisionScopes = scopes;
    }
    this.emit(changed);
  }

  /**
   * v0.9.99: the one automatic PM review turn of an exact result revision. `scheduled` never overwrites
   * `consumed`, so a revision whose turn was admitted cannot be scheduled again. False when nothing changed.
   */
  recordReviewContinuation(coordinatorId: string, ref: { handle: string; revision: number }, state: 'scheduled' | 'consumed'): boolean {
    const located = this.findCoordinatorDelegation(coordinatorId, ref.handle);
    const result = located?.run.status === 'open'
      ? located.delegation.resultHistory?.find(row => row.ref.revision === ref.revision) : undefined;
    if (!result || pmFollowUpBlocked(located!.delegation) || result.reviewContinuation === 'consumed' || result.reviewContinuation === state) return false;
    result.reviewContinuation = state;
    this.emit(new Set([located!.run.id]));
    return true;
  }

  /** v0.9.99: a review consumed for a turn the host then did not send is owed again. Only consumed becomes scheduled. */
  releaseReviewContinuation(coordinatorId: string, ref: { handle: string; revision: number }): boolean {
    const located = this.findCoordinatorDelegation(coordinatorId, ref.handle);
    const result = located?.run.status === 'open'
      ? located.delegation.resultHistory?.find(row => row.ref.revision === ref.revision) : undefined;
    if (result?.reviewContinuation !== 'consumed' || pmClosureOf(located!.delegation)?.followUpClosed) return false;
    result.reviewContinuation = 'scheduled';
    this.emit(new Set([located!.run.id]));
    return true;
  }

  /** The results open runs still say can be collected, for the host to check against the bodies it really holds. */
  resultsAwaitingCollection(): Array<{ coordinatorId: string; handle: string }> {
    return this.records.filter((run) => run.status === 'open').flatMap((run) => run.delegations
      .filter((delegation) => standingResultProjection(run, delegation)?.nextAction === 'collect')
      .map((delegation) => ({ coordinatorId: run.coordinatorId, handle: delegation.handle })));
  }

  /**
   * v0.9.100: close each result of this coordinator with no body here. The person's Stop of a turn ends the wait on it
   * for good, or Stop could not end the task: a coordinator has to get a message before it can reply. A task with
   * nothing else left ends now, as partial. Returns how many results were closed.
   */
  closeUnavailableResults(coordinatorId: string, cause: ResultScopeEvent['cause'], at = new Date().toISOString()): number {
    let closed = 0;
    const ids = new Set<string>();
    for (const run of this.records) {
      if (run.status !== 'open' || run.coordinatorId !== coordinatorId) continue;
      let changed = false;
      for (const delegation of run.delegations) {
        if (!hasNoBody(standingResultProjection(run, delegation))) continue;
        const standing = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
        if (!standing) continue;
        standing.decisionScopes = [...(standing.decisionScopes ?? []), { state: 'closed' as const, cause, recordedAt: at, by: 'host-lifecycle' as const }].slice(-256);
        changed = true;
        closed++;
      }
      if (changed) {
        ids.add(run.id);
        this.closeStoppedRunOfIdleCoordinator(run, at);
      }
    }
    if (closed) this.emit(ids, at);
    return closed;
  }

  resultRecovery(coordinatorId: string, handle: string, reason: ResultRecovery | undefined): void {
    const located = this.findCoordinatorDelegation(coordinatorId, handle);
    if (!located || located.delegation.resultRecovery === reason) return;
    located.delegation.resultRecovery = reason; this.emit(new Set([located.run.id]));
  }

  recordDeliveryPending(handle: string, observedAt = new Date().toISOString()): void {
    const located = this.findDelegation(handle);
    if (!located || located.delegation.state !== 'settled' || located.delegation.delivery?.state === 'delivered') {
      return;
    }
    const delivery = { state: 'pending' as const, observedAt };
    const changed = !isDeepStrictEqual(located.delegation.delivery, delivery);
    located.delegation.delivery = delivery;
    this.emit(new Set(changed ? [located.run.id] : []));
  }

  /** Record the exact host path that placed a result into a coordinator turn or tool result. */
  recordDeliveryDelivered(
    handle: string,
    via: 'auto-wake' | 'collect-ready' | 'blocking-tool',
    observedAt = new Date().toISOString(),
    identity?: ResultCompletionIdentity,
  ): void {
    const located = identity ? this.findCoordinatorDelegation(identity.coordinatorId, handle) : this.findDelegation(handle);
    if (!located || located.delegation.state !== 'settled') {
      return;
    }
    const result = located.delegation.resultHistory?.find(row => row.ref.revision === located.delegation.currentResultRevision);
    if (identity && (result?.ref.handle !== identity.ref.handle || result.ref.revision !== identity.ref.revision
      || result.attemptId !== identity.attemptId || result.settledEventId !== identity.settledEventId || result.conflict)) return;
    if (located.delegation.delivery?.state === 'delivered') return;
    located.delegation.delivery = { state: 'delivered', observedAt, via };
    if (result) { result.delivery = 'delivered'; result.deliveredVia = via; }
    this.emit(new Set([located.run.id]));
  }

  /**
   * Record one successful filesystem effect while its bytes still exist. Source bytes are accepted only at
   * this method boundary, hashed immediately, and never attached to the durable run object.
   */
  recordFileChange(event: {
    agentId?: string;
    correlationId?: string;
    path: string;
    before: string | null;
    after: string;
    /** Actual host readback digest when `after` is a binary display summary. Never model-supplied. */
    afterSha256?: string;
    /** Actual host-observed pre-write bytes; null means absent. */
    beforeSha256?: string | null;
    operation?: 'write' | 'delete-file' | 'delete-directory';
    /** False when a backend observed the write but could not reconstruct one side's source bytes. */
    contentObserved?: boolean;
  }): void {
    if (!event.agentId || !event.correlationId || !event.path ||
        (event.operation !== 'delete-file' && event.operation !== 'delete-directory' && event.before === event.after)) {
      return;
    }
    const located = this.findDelegation(event.correlationId);
    if (!located || located.delegation.agentId !== event.agentId || located.delegation.state !== 'active') {
      return;
    }
    if (event.contentObserved === false || (event.afterSha256 !== undefined && !/^[a-f0-9]{64}$/.test(event.afterSha256))
      || (event.beforeSha256 !== undefined && event.beforeSha256 !== null && !/^[a-f0-9]{64}$/.test(event.beforeSha256))) {
      this.recordUnobservedFileChange(located, 'file-content-not-observed');
      return;
    }
    if (event.operation === 'delete-directory') {
      this.recordUnobservedFileChange(located, 'directory-tree-content-not-observed');
      return;
    }
    if (located.delegation.diffDigestUnavailable) {
      return;
    }
    const files = located.delegation.diffDigest?.files.map((file) => ({ ...file })) ?? [];
    const existing = files.find((file) => file.path === event.path);
    const beforeContentHash = event.beforeSha256 !== undefined ? event.beforeSha256 : event.before === null ? null : sha256(event.before);
    const afterContentHash = event.operation === 'delete-file' ? null : event.afterSha256 ?? sha256(event.after);
    if (existing) {
      existing.afterContentHash = afterContentHash;
    } else {
      files.push({ path: event.path, beforeContentHash, afterContentHash });
    }
    const digest = makeRunDiffDigest(files);
    const changed = !isDeepStrictEqual(located.delegation.diffDigest, digest);
    located.delegation.diffDigest = digest;
    this.emit(new Set(changed ? [located.run.id] : []));
  }

  private recordUnobservedFileChange(
    { run, delegation }: { run: RunRecord; delegation: RunDelegation },
    reason: RunDelegation['diffDigestUnavailable'],
  ): void {
    const changed = !!delegation.diffDigest || delegation.diffDigestUnavailable !== reason;
    delegation.diffDigest = undefined;
    delegation.diffDigestUnavailable = reason;
    this.emit(new Set(changed ? [run.id] : []));
  }

  /**
   * Phase A receipt. This is intentionally orthogonal to the existing evidence verdict: it measures
   * progress timing without asking a model (or a human) to grade the worker's prose.
   */
  recordToolCheck(agentId: string, handle: string, attemptId: string, timing: ClaudeToolCheck): void {
    const located = this.findDelegation(handle);
    if (!located) return;
    const { run, delegation } = located;
    if (delegation.state !== 'active' || delegation.agentId !== agentId || delegation.attemptId !== attemptId) return;
    const check = parseClaudeToolCheck(timing);
    if (!check || delegation.toolChecks?.some(prior => prior.correlation === check.correlation)) return;
    (delegation.toolChecks ??= []).push(check);
    this.emit(new Set([run.id]));
  }

  inspectAssignedToolChecks(agentId: string, handles?: readonly string[]): Pick<CoordinatorTaskStatus, 'handle' | 'toolChecks'>[] {
    const wanted = handles?.length ? new Set(handles.slice(0, 100)) : undefined;
    return this.records.flatMap(run => run.delegations
      .filter(row => row.agentId === agentId && row.toolChecks?.length && (!wanted || wanted.has(row.handle)))
      .map(row => ({ handle: row.handle, toolChecks: row.toolChecks?.map(check => ({ ...check })) })));
  }

  recordDelegationProgress(event: { handle: string; agentId: string; progress: WorkerTaskProgressRecord }): void {
    const located = this.findDelegation(event.handle);
    if (!located) {
      this.pendingProgressByHandle.set(event.handle, { agentId: event.agentId, progress: sanitizeProgress(event.progress) });
      return;
    }
    if (located.delegation.agentId !== event.agentId) {
      return;
    }
    if (located.delegation.state !== 'active') {
      return;
    }
    const progress = sanitizeProgress(event.progress);
    const changed = !isDeepStrictEqual(located.delegation.progress, progress);
    located.delegation.progress = progress;
    this.emit(new Set(changed ? [located.run.id] : []), undefined, true);
  }

  recordDelegationInterrupted(event: DelegationInterruptionEvent): boolean {
    const located = this.findDelegation(event.handle);
    // A host stop can precede both admission and the creation of a pending row.
    if (!located && event.notStarted && event.reason === 'host-stopped') {
      return this.recordNotStartedInterruption(event, event.notStarted);
    }
    if (!located || located.run.coordinatorId !== event.coordinatorId || located.delegation.state !== 'active'
      || pmFollowUpBlocked(located.delegation)) return false;
    const { delegation } = located;
    if (event.work && (!event.attemptId || event.attemptId !== delegation.attemptId || delegation.pmPending)) return false;
    if (delegation.agentId !== event.agentId) {
      // The queue holds the requested reference. The inbox receipt can name the resolved teammate instead.
      if (delegation.pmPending !== 'queued' || event.notStarted?.requestedAgent !== delegation.requestedAgent) return false;
      delegation.agentId = event.agentId;
    }
    this.applyInterruption(delegation, event);
    this.emit(new Set([located.run.id]), event.detectedAt);
    return true;
  }

  /** Cancellation is a host receipt, not an evidence result or coordinator disposition. */
  recordDelegationCancelled(event: DelegationCancellationEvent): void {
    const run = this.cancelDelegation(event);
    if (run) this.emit(new Set([run.id]), event.cancelledAt);
  }

  private cancelDelegation(event: DelegationCancellationEvent): RunRecord | undefined {
    const located = this.findCoordinatorDelegation(event.coordinatorId, event.handle);
    if (!located || located.delegation.agentId !== event.agentId || located.delegation.state !== 'active') {
      return;
    }
    applyCancellation(located.delegation, event.cancelledAt, event.reason, event.provenance);
    this.closeStoppedRunOfIdleCoordinator(located.run, event.cancelledAt);
    return located.run;
  }

  /**
   * v0.9.93 (the Owner's decision, 2026-10-04): a job whose last running task is stopped ends when it is stopped,
   * if nothing is left that could continue it. A cancellation is not a result and wakes no one. An idle coordinator
   * therefore left such a run open until it answered something else, and the run's outcome then stood under that
   * other reply, with the idle time counted into the job. Checked only here, at a cancellation this host records:
   * - no task of the run is running or interrupted, and every settled task's result has reached the coordinator;
   * - the coordinator is not in a turn. One that is will end the run with its own reply, or replace the task; and
   * - this host saw the coordinator's last reply in the run's own thread. That reply's turn is the closing turn.
   * When any of these cannot be shown the run stays open and the rule below closes it once the coordinator has
   * left. No closing turn is guessed.
   */
  private closeStoppedRunOfIdleCoordinator(run: RunRecord, at: string): boolean {
    if (run.status !== 'open' || awaitingAccessOpen(run)) return false;
    // The coordinator's last reply in the run, or, when it never replied there, the turn the person stopped.
    const closingTurnId = this.lastCoordinatorReplyTurns.get(run.id) ?? this.stoppedCoordinatorTurns.get(run.id);
    if (!isTurnId(closingTurnId)) return false;
    for (const delegation of run.delegations) {
      if (delegation.state === 'active' || delegation.state === 'interrupted') return false;
      if (delegation.state === 'settled' && delegation.delivery?.state !== 'delivered'
        && standingResultProjection(run, delegation)?.scope?.state !== 'closed') return false;
    }
    // Whether the coordinator is in a turn is this host's own knowledge. A ledger that was not given it cannot
    // show that the coordinator is idle.
    if (!this.activeTurnId) return false;
    let activeTurn: string | undefined;
    try { activeTurn = this.activeTurnId(run.coordinatorId); } catch { return false; }
    if (activeTurn !== undefined) return false;
    run.status = 'closed';
    run.endedAt = at;
    run.closeoutCompletionState = 'partial';
    run.closeoutBasis = 'stopped-work-resolved';
    run.closingTurnId = closingTurnId;
    this.coordinatorLeftRuns.delete(run.id);
    this.lastCoordinatorReplyTurns.delete(run.id);
    this.stoppedCoordinatorTurns.delete(run.id);
    return true;
  }

  recordTaskScopeApplied(handle: string, scope: DelegationTaskScope, appliedAt = new Date().toISOString()): void {
    const summary = scopeSummary(scope);
    if (!summary) {
      return;
    }
    const located = this.findDelegation(handle);
    if (!located) {
      this.pendingScopeApplications.set(handle, { ...summary, appliedAt });
      return;
    }
    if (located.delegation.requestedScopeNotEnforced) return;
    const temporaryScope = { ...summary, appliedAt };
    const changed = located.delegation.scopeMode !== 'per-turn-enforced'
      || !isDeepStrictEqual(located.delegation.temporaryScope, temporaryScope);
    located.delegation.temporaryScope = temporaryScope;
    located.delegation.scopeMode = 'per-turn-enforced';
    this.emit(new Set(changed ? [located.run.id] : []));
  }

  /**
   * v0.9.106: record a review's numbered findings for the standing result they belong to. Only when the TaskContract
   * attempt that closed the review is the attempt this revision settled (true for revision 1 of a contract dispatch,
   * never for a rework revision), and the result is recorded with that settlement and no conflict. A duplicate records
   * nothing. Returns whether the set was recorded.
   */
  recordReviewSet(identity: ResultCompletionIdentity, rawCapture: ReviewReportCapture): boolean {
    const capture = parseReviewReportCapture(rawCapture);
    const located = this.findCoordinatorDelegation(identity.coordinatorId, identity.ref.handle);
    if (!capture || !located || capture.review.attemptId !== identity.attemptId) return false;
    const result = located.delegation.resultHistory?.find((row) => row.ref.revision === identity.ref.revision);
    if (!result || result.conflict || result.attemptId !== identity.attemptId || result.settledEventId !== identity.settledEventId) return false;
    const sets = located.delegation.reviewSets ?? [];
    if (sets.some((entry) => entry.reviewSetId === capture.reviewSetId)) return false;
    const set = boundSet({
      schemaVersion: capture.evidenceVersion === 2 ? 2 : REVIEW_SET_SCHEMA_VERSION,
      ...capture,
      result: { handle: identity.ref.handle, revision: identity.ref.revision, completionAttemptId: identity.attemptId,
        settledEventId: identity.settledEventId },
      text: 'retained',
    });
    located.delegation.reviewSets = [...sets, set].slice(-MAX_REVIEW_SETS_PER_DELEGATION);
    applyReviewTextBudget(located.run);
    this.emit(new Set([located.run.id]));
    return true;
  }

  /**
   * v0.9.106: resolve "<reviewHandle>#F<n>" references made in a decision about `handle`. Each must name a review of
   * the same run, its latest recorded set, and a finding in it. Nothing is inferred from text.
   */
  resolveFindingRefs(handle: string, refs: readonly string[], coordinatorId?: string): FindingRefResolution {
    const located = this.findDelegation(handle);
    if (!located || (coordinatorId !== undefined && located.run.coordinatorId !== coordinatorId)) {
      return { ok: false, reason: `task ${handle} has no record in this coordinator's requests.` };
    }
    const resolved: Extract<FindingRefResolution, { ok: true }>['refs'] = [];
    for (const text of refs) {
      const parsed = parseFindingRefText(text);
      if (!parsed) return { ok: false, reason: `"${text}" is not written as "<reviewHandle>#F<n>".` };
      const review = this.requestRunsOf(located.run).flatMap((run) => run.delegations).find((delegation) => delegation.handle === parsed.handle);
      if (!review) {
        return { ok: false, reason: `${parsed.handle} is not a task of this request; findings are named only within the request where they were reviewed.` };
      }
      const set = latestReviewSet(review);
      // v0.9.106 (field smoke of a86b8516): say why and what works, so a coordinator can recover instead of going on in prose.
      if (!set) {
        return { ok: false, reason: `${parsed.handle} has no recorded review findings: it was not closed as a review with `
          + 'review_evidence, so its findings were never numbered. To have them tracked, dispatch a new review of the same input '
          + '(contract.review.input_id); its reviewer closes it with close_assignment and review_evidence.' };
      }
      if (set.conflict) return { ok: false, reason: `the findings of ${parsed.handle} have conflicting stored copies; they cannot be named.` };
      const finding = set.findings.find((entry) => entry.findingId === parsed.findingId);
      if (!finding) {
        return { ok: false, reason: `${parsed.handle} has no ${parsed.findingId}; its findings are ${set.findings.map((entry) => entry.findingId).join(', ') || 'none'}.` };
      }
      resolved.push({ ref: { reviewSetId: set.reviewSetId, findingId: finding.findingId }, reviewHandle: parsed.handle,
        hasTarget: !!set.review.target });
    }
    return { ok: true, refs: resolved };
  }

  /**
   * v0.9.106 (field retest, 2026-11-18): the findings of `handle`'s latest recorded review set (the one a decision can
   * name) that no decision of its request names: the ones the request's Review section shows as not decided yet. A set
   * whose stored copies conflict cannot be named, so it asks for nothing.
   */
  undecidedReviewFindings(handle: string, coordinatorId?: string): UndecidedReviewFinding[] {
    const located = this.findDelegation(handle);
    if (!located || (coordinatorId !== undefined && located.run.coordinatorId !== coordinatorId)) return [];
    const set = latestReviewSet(located.delegation);
    if (!set || set.conflict || !set.findings.length) return [];
    return projectReviewLoop(this.requestRunsOf(located.run)).findings
      .filter((finding) => finding.reviewSetId === set.reviewSetId && finding.state === 'pending')
      .map((finding) => ({ ref: { reviewSetId: finding.reviewSetId, findingId: finding.findingId }, reviewHandle: handle,
        ...(finding.statement ? { statement: finding.statement } : {}) }));
  }

  /**
   * v0.9.106: the runs of one request. A coordinator's later turn whose run had closed opens a new run that names the
   * closed one among its correlation ids; the host's own links are followed, both ways, and nothing else.
   */
  requestRunsOf(run: RunRecord): RunRecord[] {
    return this.runRequestIndex().requestRunsOf(run);
  }

  private runRequestIndex(): RunRequestIndex {
    return this.requestIndex ??= new RunRequestIndex(this.records);
  }

  /**
   * v0.9.106: a host-observed change to a file a review set of the latest request was bound to (by the write policy's key),
   * made by that request's coordinator or by a teammate working in it, after the set was recorded. Kept on the review's
   * delegation with its order, its version (the bytes read back, when confirmed) and the fix decisions it served.
   */
  noteReviewTargetEffect(effect: { agentId: string; key: string; operation: 'write' | 'delete-file' | 'delete-directory';
    grade: 'host-verified' | 'native-observed' | 'effect-uncertain'; sha256?: string; at?: string }): void {
    if (effect.operation === 'delete-directory') return;
    const at = effect.at ?? new Date().toISOString();
    const coordinators = new Set<string>();
    for (const run of this.records) {
      // The coordinator's own change, in its latest request; a teammate's, only while it works a task of that request.
      if (run.coordinatorId === effect.agentId) coordinators.add(run.coordinatorId);
      if (run.delegations.some((delegation) => delegation.agentId === effect.agentId && delegation.state === 'active')) coordinators.add(run.coordinatorId);
    }
    const changed = new Set<string>();
    for (const coordinatorId of coordinators) {
      const latest = this.records.filter((run) => run.coordinatorId === coordinatorId)
        .reduce<RunRecord | undefined>((found, run) => !found || run.startedAt >= found.startedAt ? run : found, undefined);
      if (!latest) continue;
      const chain = this.requestRunsOf(latest);
      for (const run of chain) {
        for (const delegation of run.delegations) {
          for (const set of (delegation.reviewSets ?? []).filter(isReviewSetV1)) {
            if (set.review.target?.key !== effect.key || set.review.closedAt > at) continue;
            const effects = delegation.targetEffects ?? [];
            const record: ReviewTargetEffectV1 = {
              schemaVersion: 1,
              effectId: `target-effect-${uuidv4()}`,
              seq: effects.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1,
              reviewSetId: set.reviewSetId,
              agentId: effect.agentId,
              byCoordinator: effect.agentId === run.coordinatorId,
              operation: effect.operation,
              grade: effect.grade,
              ...(effect.operation === 'write' && effect.grade !== 'effect-uncertain' && effect.sha256 && /^[a-f0-9]{64}$/.test(effect.sha256)
                ? { sha256: effect.sha256 } : {}),
              at,
              fixes: openFixEvents(chain, set, effect.agentId, effect.agentId === run.coordinatorId),
            };
            const kept = [...effects, record];
            if (kept.length > MAX_TARGET_EFFECTS_PER_DELEGATION) delegation.targetEffectsTruncated = true;
            delegation.targetEffects = kept.slice(-MAX_TARGET_EFFECTS_PER_DELEGATION);
            changed.add(run.id);
          }
        }
      }
    }
    if (changed.size) this.emit(changed, at);
  }

  recordDisposition(event: DelegationDispositionEvent): void {
    const located = this.findDelegation(event.handle);
    if (located && pmFollowUpBlocked(located.delegation)) return;
    // v0.9.97: an attempt cancelled after its wait timed out carries the timeout as its result, and takes the same
    // decisions it took while the timeout was recorded as a settlement. A cancellation before any result takes none,
    // and an attempt still active never does.
    const cancelledAfterTimeout = located?.delegation.state === 'cancelled' && located.delegation.evidence?.outcome === 'timed-out';
    if (!located || (located.delegation.state !== 'settled' && located.delegation.state !== 'interrupted' && !cancelledAfterTimeout)) {
      return;
    }
    if (located.delegation.state === 'interrupted' && event.disposition !== 'superseded' && event.disposition !== 'abandoned') {
      return;
    }
    const terminal = located.delegation.dispositions.find((entry) =>
      entry.disposition === 'superseded' || entry.disposition === 'abandoned');
    if (terminal) return;
    if (located.delegation.state === 'interrupted') {
      const duplicate = located.delegation.dispositions.some((entry) =>
        entry.disposition === event.disposition && entry.replacementHandle === event.replacementHandle);
      if (duplicate) return;
    }
    const findings = event.findings ? parseFindingDispositions(event.findings) : undefined;
    const { findings: _untrustedFindings, ...decision } = event;
    located.delegation.dispositions.push({
      ...decision,
      ...(event.reason ? { reason: redactEvidenceText(event.reason) } : {}),
      // v0.9.106: which standing result this decision was about, and the finding decisions it carried, checked again.
      ...(typeof located.delegation.currentResultRevision === 'number' ? { resultRevision: located.delegation.currentResultRevision } : {}),
      ...(findings ? { findings } : {}),
    });
    const result = located.delegation.resultHistory?.find(row => row.ref.revision === located.delegation.currentResultRevision);
    // v0.9.102 (design §4.1): read before the decision is written; the decision does not change it.
    const unresolved = resultScopeUnresolved(located.delegation);
    if (result) result.decision = { value: event.disposition, recordedAt: event.recordedAt,
      ...(event.reason ? { reason: redactEvidenceText(event.reason) } : {}) };
    // v0.9.102 (design §4.1): a result whose identity or decision scope is not known cannot be settled by a decision
    // about it. A replacement or a rejection the coordinator's tool accepted ends it: its decision scope closes, so the
    // projection reads it as historical. The conflict, the recovery mark and the history stay.
    if (unresolved && (event.disposition === 'superseded' || event.disposition === 'rejected' || event.disposition === 'abandoned')) {
      closeUnresolvedResultScope(located.delegation, event.disposition === 'superseded' ? 'handle-superseded' : 'handle-abandoned', event.recordedAt);
    }
    // v0.9.101 (G3, G0 repro D): a decision recorded after the close, about this task or about its replacement.
    const changed = new Set([located.run.id]);
    this.recomputeClosedCloseouts(event.handle, changed);
    this.emit(changed, event.recordedAt);
  }

  /**
   * v0.9.103 (F1): the row of a task that never started (queued behind overlapping work, or still in its teammate's inbox)
   * when the host stopped its coordinator's session. It joins the run of the turn that dispatched it, records no
   * activity and reserves no result: nothing of it ran. Only its interruption is recorded, which replaces_handle needs.
   */
  private recordNotStartedInterruption(
    event: DelegationInterruptionEvent,
    task: NonNullable<DelegationInterruptionEvent['notStarted']>,
  ): boolean {
    const changed = new Set<string>();
    const run = this.openRunFor(changed, event.coordinatorId, task.originCorrelationId, task.queuedAt, task.originTurnId);
    const delegation: RunDelegation = {
      handle: event.handle,
      requestedAgent: redactEvidenceText(task.requestedAgent),
      agentId: event.agentId,
      instruction: redactEvidenceText(task.instruction),
      ...(task.contract ? { contract: structuredClone(task.contract) } : {}),
      ...(event.attemptId ? { attemptId: event.attemptId } : {}),
      dispatchedAt: task.queuedAt,
      state: 'active',
      dispositions: [],
    };
    this.applyInterruption(delegation, event);
    run.delegations.push(delegation);
    changed.add(run.id);
    this.emit(changed, event.detectedAt);
    return true;
  }

  private applyInterruption(delegation: RunDelegation, event: DelegationInterruptionEvent): void {
    delegation.state = 'interrupted';
    delegation.interruption = {
      reason: event.reason,
      lastObservedAt: event.lastObservedAt,
      detectedAt: event.detectedAt,
      ...(event.notStarted || delegation.pmPending ? { notStarted: true } : {}),
      ...(event.work ? { work: structuredClone(event.work) } : {}),
    };
  }

  private reconciliationDecision(
    delegation: Pick<RunDelegation, 'handle' | 'owner'>,
    detectedAt: string,
  ): RunOwnershipReconciliationDecision {
    const owner = delegation.owner;
    if (!this.host || !owner) {
      return { handle: delegation.handle, branch: 'owner-missing', action: 'interrupt' };
    }
    if (owner.hostInstanceId === this.host.hostInstanceId) {
      return {
        handle: delegation.handle,
        branch: owner.epoch === this.host.epoch ? 'same-host-current-epoch' : 'same-host-older-epoch',
        action: owner.epoch === this.host.epoch ? 'keep-active' : 'interrupt',
        owner: structuredClone(owner),
      };
    }
    const heartbeat = this.ownerHeartbeat(owner);
    const detected = Date.parse(detectedAt);
    const heartbeatAgeMs = Number.isFinite(heartbeat) && Number.isFinite(detected)
      ? Math.max(0, detected - heartbeat)
      : this.ownerLeaseMs;
    const expired = heartbeatAgeMs >= this.ownerLeaseMs;
    return {
      handle: delegation.handle,
      branch: expired ? 'foreign-owner-lease-expired' : 'foreign-owner-lease-active',
      action: expired ? 'interrupt' : 'keep-active',
      owner: structuredClone(owner),
      heartbeatAgeMs,
    };
  }

  recordContextManifest(
    agentId: string,
    manifest: TurnContextManifest,
    correlationId: string | undefined,
    recordedAt = new Date().toISOString()
  ): void {
    if (!correlationId) {
      return;
    }
    const receipt: RunContextReceipt = {
      agentId,
      recordedAt,
      entries: structuredClone(manifest.entries),
    };
    this.latestManifests.set(correlationId, receipt);
    const changed = new Set<string>();
    for (const run of this.records) {
      if (run.status === 'open' && this.ownsCorrelation(run, correlationId)
        && this.appendContextReceipt(run, receipt)) changed.add(run.id);
    }
    this.emit(changed);
  }

  /**
   * One bounded observation from the rich-content port. Correlation remains mandatory: attaching a
   * receipt merely because an agent once belonged to a run would recreate the cross-run attribution bug
   * this ledger exists to avoid.
   */
  recordContentReceipt(event: ContentReceiptObservation & {
    agentId?: string;
    correlationId?: string;
    recordedAt?: string;
  }): void {
    if (!event.agentId || !event.correlationId) {
      return;
    }
    const content = sanitizeContentReceipt(event);
    if (!content) {
      return;
    }
    const receipt: RunContentReceipt = {
      agentId: event.agentId,
      recordedAt: event.recordedAt ?? new Date().toISOString(),
      ...content,
    };
    const changed = new Set<string>();
    for (const run of this.records) {
      if (run.status !== 'open' || !this.ownsCorrelation(run, event.correlationId)) {
        continue;
      }
      run.contentReceipts.push(receipt);
      changed.add(run.id);
    }
    if (changed.size) {
      this.emit(changed);
    }
  }

  recordPermission(event: {
    agentId?: string;
    kind: RunPermissionKind;
    decision: RunPermissionDecision;
    label?: string;
    approverId?: string;
    recordedAt?: string;
    correlationId?: string;
  }): void {
    if (!event.agentId || !event.correlationId) {
      return;
    }
    const receipt: RunPermissionEvent = {
      kind: event.kind,
      agentId: event.agentId,
      decision: event.decision,
      recordedAt: event.recordedAt ?? new Date().toISOString(),
      ...(event.label ? { label: redactEvidenceText(event.label) } : {}),
      ...(isContemporaneousApprover(event.kind, event.approverId)
        ? { approverId: event.approverId }
        : {}),
    };
    const changed = new Set<string>();
    for (const run of this.records) {
      if (run.status === 'open' && this.ownsCorrelation(run, event.correlationId)) {
        run.permissions.push(receipt);
        changed.add(run.id);
      }
    }
    if (changed.size) {
      this.emit(changed);
    }
  }

  /** Record a bounded, host-derived repair fact against the run that owns this correlation. */
  recordOutcomeRepair(event: {
    outcomeId: string;
    category: RunOutcomeRepairCategory;
    state: RunOutcomeRepairState;
    correlationId?: string;
    recordedAt?: string;
  }): void {
    if (!event.correlationId || !event.outcomeId || event.outcomeId.length > 240) {
      return;
    }
    const receipt: RunOutcomeRepairEvent = {
      outcomeId: event.outcomeId,
      category: event.category,
      state: event.state,
      recordedAt: event.recordedAt ?? new Date().toISOString(),
    };
    const changed = new Set<string>();
    for (const run of this.records) {
      if (run.status === 'open' && this.ownsCorrelation(run, event.correlationId)) {
        run.outcomeRepairs.push(receipt);
        changed.add(run.id);
      }
    }
    if (changed.size) {
      this.emit(changed);
    }
  }

  /**
   * Append a human verdict after the evidence was shown. A rejected verdict is a valid outcome; an absent
   * verdict remains unjudged. This never reads coordinator dispositions or framework outcomes.
   */
  recordVerdict(event: {
    runId: string;
    verdict: RunVerdict;
    approverId?: string;
    evidenceReviewedAt: string;
    unresolvedItems?: readonly string[];
    recordedAt?: string;
  }): boolean {
    const run = this.records.find((candidate) => candidate.id === event.runId);
    if (!run || run.delegations.some((delegation) => delegation.state === 'active') || !RUN_VERDICTS.has(event.verdict) ||
        !isContemporaneousHumanApprover(event.approverId) || typeof event.evidenceReviewedAt !== 'string') {
      return false;
    }
    const unresolvedItems = sanitizeUnresolvedItems(event.unresolvedItems);
    if (event.verdict === 'accepted-with-exceptions' && unresolvedItems.length === 0) {
      return false;
    }
    run.verdicts.push({
      verdict: event.verdict,
      approverId: event.approverId,
      recordedAt: event.recordedAt ?? new Date().toISOString(),
      evidenceReviewedAt: event.evidenceReviewedAt,
      unresolvedItems,
    });
    this.emit(new Set([run.id]));
    return true;
  }

  delegationEvidencePresentation(handle: string): DelegationEvidencePresentation | undefined {
    const delegation = this.findDelegation(handle)?.delegation;
    return delegation && presentDelegationEvidence(delegation);
  }

  runIdForDelegation(handle: string): string | undefined {
    return this.findDelegation(handle)?.run.id;
  }

  /**
   * v0.9.101 (G3): the delegation an agent's turn on `handle` is executing, while it is still active, and the
   * coordinator that dispatched it. Undefined for a turn that is no delegation of this ledger.
   */
  activeDelegation(handle: string | undefined, agentId: string): { handle: string; coordinatorId: string } | undefined {
    const located = handle ? this.findDelegation(handle) : undefined;
    return located && located.delegation.state === 'active' && located.delegation.agentId === agentId
      ? { handle: located.delegation.handle, coordinatorId: located.run.coordinatorId } : undefined;
  }

  /**
   * v0.9.101 (G3): what a retry of one task by resume_ref rests on, from this ledger alone: its state, whether it is
   * already superseded or abandoned, whether its settled result did its required work, and its stored compiled
   * contract. A copy: nothing read here can change the record.
   */
  resumePredecessor(coordinatorId: string, handle: string): {
    state: RunDelegation['state'];
    terminal: boolean;
    unfinished: boolean;
    executionUnknown?: true;
    contract?: EffectiveTaskContract;
  } | undefined {
    const delegation = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    if (!delegation) return undefined;
    return {
      state: delegation.state,
      terminal: terminalDisposition(delegation) !== undefined,
      unfinished: !finishedRequiredWork(delegation),
      ...(delegationOutcome(delegation)?.execution === 'unknown' || this.terminalToolFacts.get(delegation)?.execution === 'unknown'
        ? { executionUnknown: true as const } : {}),
      ...(delegation.contract ? { contract: structuredClone(delegation.contract) } : {}),
    };
  }

  delegationAttempt(coordinatorId: string, handle: string): Readonly<RunDelegation> | undefined {
    const located = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    return located && structuredClone(located);
  }

  /** Only a dispatch made by this host can supply its original instruction for user recovery. */
  liveDelegationInstruction(coordinatorId: string, handle: string): string | undefined {
    const delegation = this.findCoordinatorDelegation(coordinatorId, handle)?.delegation;
    return delegation && this.liveDispatchInstructions.get(delegation);
  }

  resultCloseoutBlockers(coordinatorId: string) {
    return this.records.filter(run => run.coordinatorId === coordinatorId && run.status === 'open')
      .flatMap(run => run.delegations.filter(row => !this.host || !row.owner || row.owner.hostInstanceId === this.host.hostInstanceId
        || Date.now() - this.ownerHeartbeat(row.owner) >= this.ownerLeaseMs).map(delegation => standingResultProjection(run, delegation)))
      .flatMap(result => result?.blocksComplete ? [result] : []).slice(0, 256);
  }

  /**
   * Read-only, coordinator-scoped projection over durable facts. The projection intentionally excludes
   * instructions, output bodies, commands and route internals. Interrupted worker paths come only from joined host observations.
   */
  inspectTaskStatus(
    coordinatorId: string,
    handles?: readonly string[],
    limit = 50,
    correlationId?: string,
  ): CoordinatorTaskStatus[] {
    if (correlationId) {
      return this.records.filter(run => run.coordinatorId === coordinatorId && run.status === 'open' && this.ownsCorrelation(run, correlationId))
        .flatMap(run => {
          const standing = projectStandingWork(run.delegations.map(d => ({
            ...d, lifecycle: d.state === 'active' ? 'working' : d.state,
          })));
          return [
            ...run.delegations.filter(d => !standing.byHandle.get(d.handle)?.historical).map(d => projectCoordinatorTaskStatus(run, d)),
            ...run.refusedDispatches.filter(refusalLeavesWorkUndone).map(d => projectRefusedDispatchStatus(run, d)),
          ];
        });
    }
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit) || 50));
    if (handles && handles.length > 0) {
      return handles.slice(0, boundedLimit).map((handle) => {
        const located = this.findCoordinatorDelegation(coordinatorId, handle);
        if (located) {
          const status = projectCoordinatorTaskStatus(located.run, located.delegation);
          if (this.terminalToolFacts.get(located.delegation)?.execution === 'unknown') status.executionOutcome = 'unknown';
          return status;
        }
        for (const run of this.records) {
          if (run.coordinatorId !== coordinatorId) continue;
          const refusal = run.refusedDispatches.find((entry) => entry.handle === handle && refusalLeavesWorkUndone(entry));
          if (refusal) return projectRefusedDispatchStatus(run, refusal);
        }
        return { handle, lifecycle: 'unknown' };
      });
    }
    const rows: CoordinatorTaskStatus[] = [];
    for (const run of this.records.slice().reverse()) {
      if (run.coordinatorId !== coordinatorId) continue;
      for (const refusal of run.refusedDispatches.slice().reverse()) {
        if (!refusalLeavesWorkUndone(refusal) || !refusal.handle) continue;
        rows.push(projectRefusedDispatchStatus(run, refusal));
        if (rows.length >= boundedLimit) return rows;
      }
      for (const delegation of run.delegations.slice().reverse()) {
        rows.push(projectCoordinatorTaskStatus(run, delegation));
        if (rows.length >= boundedLimit) return rows;
      }
    }
    return rows;
  }

  /**
   * v0.9.99: every retained task record of this coordinator that `keep` selects, newest first, with no row limit.
   * The team state a coordinator turn starts with selects the work still owed (running, or waiting for a decision)
   * before it bounds what it shows; a newest-N window would let newer finished tasks push an older live one out
   * and the state would then read "none" with nothing marked as left out.
   */
  /**
   * v0.9.102 (the PM strip): what only the strip reads about each of a coordinator's tasks: the start of its instruction
   * as a label, whether this host started its current attempt in this activation, whether another live window owns it,
   * and whether its request is still open. Never part of the task status a model reads.
   */
  pmStripFactsOf(coordinatorId: string, handles: readonly string[]): Map<string, PmStripTaskFacts> {
    const wanted = new Set(handles);
    const facts = new Map<string, PmStripTaskFacts>();
    const now = Date.now();
    for (const run of this.records) {
      if (run.coordinatorId !== coordinatorId) continue;
      for (const delegation of run.delegations) {
        if (!wanted.has(delegation.handle)) continue;
        const label = taskLabel(delegation.instruction);
        facts.set(delegation.handle, {
          ...(label ? { label } : {}),
          startedHere: this.attemptsStartedHere.has(attemptKey(delegation.handle, delegation.resultReservation?.ref.revision)),
          liveElsewhere: this.pmTaskLiveElsewhere(delegation, now),
          runOpen: run.status === 'open',
        });
      }
    }
    return facts;
  }

  inspectTaskStatusWhere(coordinatorId: string, keep: (row: CoordinatorTaskStatus) => boolean): CoordinatorTaskStatus[] {
    const rows: CoordinatorTaskStatus[] = [];
    for (const run of this.records.slice().reverse()) {
      if (run.coordinatorId !== coordinatorId) continue;
      for (const delegation of run.delegations.slice().reverse()) {
        const row = projectCoordinatorTaskStatus(run, delegation);
        const decision = row.disposition;
        if (decision?.value === 'superseded' && decision.replacementHandle && decision.replacementHandle !== row.handle) {
          const replacement = this.findCoordinatorDelegation(coordinatorId, decision.replacementHandle)?.delegation;
          if (replacement?.resultReservation && !replacement.pmPending) decision.replacementAdmitted = true;
        }
        if (keep(row)) rows.push(row);
      }
    }
    return rows;
  }

  /**
   * v0.9.99: what this coordinator's dispatches did from `from` until `to`: how many were accepted, and each refusal
   * with its recorded (redacted) reason. A coordinator dispatches only inside its own turns, so the span from one of
   * its turns' start to the next turn's start is that one turn. A refusal recorded before any run opened waits under
   * its turn's correlation, which the caller names.
   */
  dispatchOutcomesBetween(
    coordinatorId: string,
    from: string,
    to: string,
    correlationId?: string,
  ): { accepted: number; refused: Array<{ requestedAgent: string; reason: string }>; waitingForAccess?: RunAccessNeed[] } {
    const start = Date.parse(from);
    const end = Date.parse(to);
    const within = (at: string) => {
      const time = Date.parse(at);
      return time >= start && time < end;
    };
    let accepted = 0;
    const refusals: RunRefusedDispatch[] = [];
    for (const run of this.records) {
      if (run.coordinatorId !== coordinatorId) continue;
      accepted += run.delegations.filter((delegation) => within(delegation.dispatchedAt)).length;
      refusals.push(...run.refusedDispatches.filter((refusal) => within(refusal.recordedAt)));
    }
    const waiting = [
      ...(correlationId ? this.pending.get(correlationId)?.refusedDispatches ?? [] : []),
      ...(this.pendingWithoutCorrelation.get(coordinatorId)?.refusedDispatches ?? []),
    ];
    refusals.push(...waiting.filter((refusal) => within(refusal.recordedAt)));
    refusals.sort((a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt));
    // v0.9.101 (H2a): work kept waiting for access was not refused; what the turn's own run waits for is said apart.
    const waitingForAccess = correlationId
      ? this.records.filter((run) => run.coordinatorId === coordinatorId && awaitingAccessOpen(run) && this.ownsCorrelation(run, correlationId))
        .flatMap((run) => unmetAccessNeeds(run.awaitingAccess!.needs))
      : [];
    return { accepted, refused: refusals.filter((refusal) => refusal.taskState !== 'needs-access')
      .map((refusal) => ({ requestedAgent: refusal.requestedAgent, reason: refusal.reason })),
    ...(waitingForAccess.length ? { waitingForAccess } : {}) };
  }

  /** The open run of this coordinator that holds the named attempt, if there is one. */
  private openRunHoldingAttempt(coordinatorId: string, handle: string): RunRecord | undefined {
    return this.records.find((run) => run.status === 'open' && run.coordinatorId === coordinatorId
      && run.delegations.some((delegation) => delegation.handle === handle));
  }

  private openRunFor(changed: Set<string>, coordinatorId: string, originCorrelationId?: string, startedAt?: string, openingTurnId?: string): RunRecord {
    const existing = originCorrelationId ? this.openRunForCorrelation(coordinatorId, originCorrelationId) : undefined;
    if (existing) {
      return existing;
    }
    const pending = originCorrelationId
      ? this.pending.get(originCorrelationId)
      : this.pendingWithoutCorrelation.get(coordinatorId);
    const id = uuidv4();
    const run: RunRecord = {
      schemaVersion: 11,
      id,
      coordinatorId,
      correlationIds: [id, ...(originCorrelationId ? [originCorrelationId] : [])],
      status: 'open',
      startedAt: startedAt ?? new Date().toISOString(),
      ...(pending?.objective ? { objective: pending.objective } : {}),
      delegations: [],
      refusedDispatches: pending?.refusedDispatches ?? [],
      permissions: [],
      outcomeRepairs: [],
      verdicts: [],
      contextReceipts: originCorrelationId && this.latestManifests.get(originCorrelationId)
        ? [structuredClone(this.latestManifests.get(originCorrelationId)!)]
        : [],
      contentReceipts: [],
      reviewObservations: [],
      activity: [],
      droppedActivityItems: 0,
      turnOutcomes: [],
      droppedTurnOutcomes: 0,
      turns: [],
      droppedTurns: 0,
      ...(isTurnId(openingTurnId) ? { openingTurnId } : {}),
      retryTopology: 'recorded',
    };
    if (originCorrelationId) {
      this.pending.delete(originCorrelationId);
    } else {
      this.pendingWithoutCorrelation.delete(coordinatorId);
    }
    this.addRun(run);
    changed.add(run.id);
    this.pruneRuns(changed);
    this.claimUnclaimed(run, originCorrelationId);
    return run;
  }

  private addRun(run: RunRecord): void {
    this.records.push(run);
    this.requestIndex?.add(run);
  }

  private pruneRuns(changed: Set<string>): void {
    if (this.records.length > RUN_HISTORY_LIMIT) {
      for (const run of this.records.splice(0, this.records.length - RUN_HISTORY_LIMIT)) {
        this.requestIndex?.remove(run);
        changed.add(run.id);
      }
    }
  }

  /**
   * Give a run that has just opened what this host saw of its coordinator on the run's origin thread before the
   * run existed. Matched by exact agent and thread, and taken once.
   */
  private claimUnclaimed(run: RunRecord, originCorrelationId: string | undefined): void {
    if (!originCorrelationId) return;
    const key = unclaimedKey(run.coordinatorId, originCorrelationId);
    const turn = this.unclaimedTurns.get(key);
    if (turn) {
      this.unclaimedTurns.delete(key);
      const entry = parseRunTurnEntry({ state: 'recorded', agentId: run.coordinatorId, ...turn, runId: run.id });
      if (entry) run.turns = mergeRunTurnEntries(run.turns, [entry]);
      else run.droppedTurns = Math.min(MAX_TURN_OUTCOME_COUNT, run.droppedTurns + 1);
    }
    this.unclaimedReplies.delete(key);
    const replyTurnId = this.unclaimedReplyTurns.get(key);
    if (replyTurnId) {
      this.unclaimedReplyTurns.delete(key);
      this.lastCoordinatorReplyTurns.set(run.id, replyTurnId);
    }
    const stoppedTurnId = this.stoppedThreadTurns.get(key);
    if (stoppedTurnId) this.stoppedCoordinatorTurns.set(run.id, stoppedTurnId);
  }

  /**
   * The presentation key of the open run that owns a coordinator's turn thread (F7-20). A woken turn runs on the
   * run id but belongs to the same run, so the key is the run's origin thread, not the thread it was asked by.
   */
  runPresentationKeyForCorrelation(coordinatorId: string, correlationId: string): string | undefined {
    const run = this.openRunForCorrelation(coordinatorId, correlationId);
    return run ? runPresentationKey(run) : undefined;
  }

  /** v0.9.89: the id of an open coordinated run for this turn, so a spend receipt can name it. */
  openRunIdForCorrelation(coordinatorId: string, correlationId: string): string | undefined {
    return this.openRunForCorrelation(coordinatorId, correlationId)?.id;
  }

  /**
   * v0.9.106 (RC-1): the run of a request that has ended, for a fact of it that comes late. The newest closed run of this
   * coordinator that holds the thread; or, when no run ever held it and the coordinator has replied on it, the run
   * opened for it now and closed as that reply would have closed it. Undefined while the request may still go on.
   */
  private endedRunForThread(changed: Set<string>, coordinatorId: string, correlationId: string, at: string, openingTurnId?: string): RunRecord | undefined {
    const closed = this.records.slice().reverse().find((candidate) => candidate.coordinatorId === coordinatorId
      && candidate.status === 'closed' && this.ownsCorrelation(candidate, correlationId));
    if (closed) return closed;
    const key = unclaimedKey(coordinatorId, correlationId);
    const reply = this.unclaimedReplies.get(key);
    if (!reply) return undefined;
    const run = this.openRunFor(changed, coordinatorId, correlationId, reply.at, openingTurnId);
    this.closeRunOnReply(run, reply.type, at, reply.turnId);
    if (run.status !== 'closed') return undefined;
    this.unclaimedReplies.delete(key);
    this.lastCoordinatorReplyTurns.delete(run.id);
    return run;
  }

  private openRunForCorrelation(coordinatorId: string, correlationId: string): RunRecord | undefined {
    return this.records.find((run) =>
      run.coordinatorId === coordinatorId && run.status === 'open' && this.ownsCorrelation(run, correlationId)
    );
  }

  private pendingFor(correlationId: string | undefined, coordinatorId?: string): PendingCoordinatorEvidence {
    const store = correlationId ? this.pending : this.pendingWithoutCorrelation;
    const key = correlationId ?? coordinatorId;
    if (!key) {
      throw new Error('A pending run record needs either a coordinator id or a turn correlation.');
    }
    let pending = store.get(key);
    if (!pending) {
      pending = { refusedDispatches: [] };
      store.set(key, pending);
    }
    return pending;
  }

  private findDelegation(handle: string): { run: RunRecord; delegation: RunDelegation } | undefined {
    for (const run of this.records) {
      const delegation = run.delegations.find((candidate) => candidate.handle === handle);
      if (delegation) {
        return { run, delegation };
      }
    }
    return undefined;
  }

  private findCoordinatorDelegation(
    coordinatorId: string,
    handle: string,
  ): { run: RunRecord; delegation: RunDelegation } | undefined {
    for (const run of this.records) {
      if (run.coordinatorId !== coordinatorId) continue;
      const delegation = run.delegations.find((candidate) => candidate.handle === handle);
      if (delegation) return { run, delegation };
    }
    return undefined;
  }

  private messageBelongsToRun(run: RunRecord, message: Message): boolean {
    return !!message.correlationId && this.ownsCorrelation(run, message.correlationId);
  }

  private ownsCorrelation(run: RunRecord, correlationId: string): boolean {
    return run.correlationIds.includes(correlationId) || run.delegations.some((delegation) => delegation.handle === correlationId);
  }

  private appendContextReceipt(run: RunRecord, receipt: RunContextReceipt): boolean {
    if (run.contextReceipts.some((item) => item.agentId === receipt.agentId && item.recordedAt === receipt.recordedAt)) return false;
    run.contextReceipts.push(structuredClone(receipt));
    return true;
  }

  private appendActivity(run: RunRecord, message: Message): void {
    const item: RunActivityItem = {
      timestamp: message.timestamp,
      from: message.from,
      to: message.to,
      type: message.type,
      content: redactEvidenceText(String(message.payload.instruction ?? message.payload.message ?? '')),
    };
    run.activity.push(item);
    if (run.activity.length > RUN_ACTIVITY_RETAINED_LIMIT) {
      run.activity.splice(0, run.activity.length - RUN_ACTIVITY_RETAINED_LIMIT);
      run.droppedActivityItems++;
    }
  }

  /**
   * Every state change ends here, so this is where a resolved interrupted run is closed (F7-23): after a dispatch or
   * replacement, a settlement, a cancellation, an interruption, a disposition or a coordinator terminal reply.
   */
  private emit(changed: ReadonlySet<string>, at = new Date().toISOString(), progressOnly = false): void {
    const ids = new Set(changed);
    for (const run of this.records) {
      // Even a display-only event may trigger a host close; that close is an immediate safety fact.
      if (this.maybeCloseResolvedInterruptedRun(run, at)) {
        ids.add(run.id);
        progressOnly = false;
      }
    }
    this.publishChange(progressOnly, ids);
  }

  private publishChange(progressOnly: boolean, ids: ReadonlySet<string>, fromMerge = false, reordered?: boolean): void {
    this.requestIndex?.updateLinks(ids);
    if (!progressOnly && !fromMerge) this.attemptPresentationRevision++;
    if (this.constructingChanges) for (const id of ids) this.constructingChanges.add(id);
    const liveProgressOnly = fromMerge ? undefined : progressOnly;
    if (this.changeBatch) {
      for (const id of ids) this.changeBatch.changed.add(id);
      this.changeBatch.progressOnly = (this.changeBatch.progressOnly ?? true) && progressOnly;
      this.changeBatch.reordered ||= reordered;
      if (liveProgressOnly !== undefined) {
        this.changeBatch.liveProgressOnly = (this.changeBatch.liveProgressOnly ?? true) && liveProgressOnly;
      }
      return;
    }
    this.notifyChange(progressOnly, ids, liveProgressOnly, reordered);
  }

  private notifyChange(progressOnly: boolean, changed: ReadonlySet<string>, liveProgressOnly: boolean | undefined, reordered?: boolean): void {
    for (const [listener, includeMerges] of this.listeners) {
      const mode = includeMerges ? progressOnly : liveProgressOnly;
      if (mode !== undefined) listener(mode, changed, reordered);
    }
  }

  /**
   * Close a run whose interrupted work was all superseded or abandoned, once, as partial (F7-23). Its own
   * coordinator closeout can no longer arrive when the replacement or the decision came from another turn, so
   * without this such a run stayed open for ever. Conditions:
   * - the run is open, has delegations, none is active, and at least one is interrupted;
   * - every interrupted delegation carries a superseded or abandoned disposition; and
   * - this host saw the coordinator leave the run (see coordinatorLeftRun). Without that proof a same-run
   *   replacement would be closed early; the run's own closeout already records partial.
   */
  private maybeCloseResolvedInterruptedRun(run: RunRecord, at: string): boolean {
    if (run.status !== 'open' || run.delegations.length === 0 || awaitingAccessOpen(run)) return false;
    if (run.delegations.some((delegation) => delegation.state === 'active' || awaitsResultDelivery(run, delegation))) return false;
    const interrupted = run.delegations.filter((delegation) => delegation.state === 'interrupted');
    if (!interrupted.every((delegation) => delegation.dispositions.some((entry) =>
      entry.disposition === 'superseded' || entry.disposition === 'abandoned'))) {
      return false;
    }
    // Stopped work: a task someone cancelled (the user's Stop, or the coordinator's cancel_task). A run whose tasks
    // all settled normally still waits for the coordinator's own closeout.
    if (interrupted.length === 0 && !run.delegations.some(countsAsStoppedWork)) return false;
    if (!this.coordinatorLeftRun(run)) return false;
    run.status = 'closed';
    run.endedAt = at;
    run.closeoutCompletionState = 'partial';
    run.closeoutBasis = interrupted.length > 0 ? 'interrupted-work-resolved' : 'stopped-work-resolved';
    // The coordinator turn active at this close, when this host knows one: the turn whose reply is being applied,
    // else the turn the coordinator is running. With neither the run has no closing turn, and none is guessed.
    let activeTurn: string | undefined;
    if (this.hostCloseTurn?.coordinatorId === run.coordinatorId) {
      activeTurn = this.hostCloseTurn.turnId;
    } else {
      try { activeTurn = this.activeTurnId?.(run.coordinatorId); } catch { activeTurn = undefined; }
    }
    if (isTurnId(activeTurn)) run.closingTurnId = activeTurn;
    else delete run.closingTurnId;
    this.coordinatorLeftRuns.delete(run.id);
    this.lastCoordinatorReplyTurns.delete(run.id);
    this.stoppedCoordinatorTurns.delete(run.id);
    return true;
  }

  /**
   * Only this host's own observations prove the coordinator left a run: two windows on one workspace share agent
   * ids, and a run merged in from another window says nothing about this window's PM. Either this host latched a
   * coordinator terminal reply on another thread, or this host dispatched a newer run for the same coordinator.
   */
  private coordinatorLeftRun(run: RunRecord): boolean {
    if (this.coordinatorLeftRuns.has(run.id)) return true;
    const host = this.host;
    if (!host) return false;
    return this.records.some((other) => other !== run
      && other.coordinatorId === run.coordinatorId
      && other.startedAt > run.startedAt
      && other.delegations.some((delegation) => sameHost(delegation.owner, host)));
  }
}

function scopeSummary(scope: DelegationTaskScope | undefined): { readGrants: number; readwriteGrants: number } | undefined {
  if (!scope?.folderAccess.length) {
    return undefined;
  }
  return {
    readGrants: scope.folderAccess.filter((grant) => grant.permission === 'read').length,
    readwriteGrants: scope.folderAccess.filter((grant) => grant.permission === 'readwrite').length,
  };
}

function normalizeRun(input: unknown, activityForRun = (_id: string, activity: unknown) => normalizeRunActivity(activity)): RunRecord | undefined {
  if (typeof input !== 'object' || input === null) return undefined;
  // This is the only assertion about persisted data, immediately followed by the field-by-field
  // validation below. Partial avoids claiming that storage supplied every required field.
  const value = input as Partial<StoredRunRecord>;
  if (!value || !isRunSchemaVersion(value.schemaVersion) || typeof value.id !== 'string' || typeof value.coordinatorId !== 'string' ||
    (value.status !== 'open' && value.status !== 'closed') || !Array.isArray(value.delegations)) {
    return undefined;
  }
  const verdicts: RunVerdictEvent[] = [];
  const derivedVerdictWithholdings: RunVerdictWithholding[] = [];
  for (const storedVerdict of Array.isArray(value.verdicts) ? value.verdicts : []) {
    const resolution = normalizeRunVerdictResolution(storedVerdict);
    if (resolution.status === 'accepted') {
      verdicts.push(resolution.verdict);
    } else if (resolution.status === 'withheld') {
      derivedVerdictWithholdings.push({
        reason: resolution.reason,
        acceptedVerdictCount: verdicts.length,
      });
    }
  }
  const restoredVerdictWithholdings = Array.isArray(value.verdictWithholdings)
    ? value.verdictWithholdings
      .filter((entry): entry is RunVerdictWithholding =>
        !!entry && ['non-human-approver', 'invalid-shape', 'invalid-exceptions'].includes(entry.reason))
      .map((entry) => ({
        reason: entry.reason,
        // Old records did not retain order. Conservatively keep judgement withheld until a new valid verdict is appended.
        acceptedVerdictCount: Number.isInteger(entry.acceptedVerdictCount) && entry.acceptedVerdictCount >= 0
          ? Math.min(entry.acceptedVerdictCount, verdicts.length)
          : verdicts.length,
      }))
    : [];
  const verdictWithholdings = [...restoredVerdictWithholdings, ...derivedVerdictWithholdings];
  const turnOutcomes = value.schemaVersion >= 9 ? normalizeTurnOutcomes(value.turnOutcomes) : { entries: [], invalid: 0 };
  const turns = value.schemaVersion >= 10 ? normalizeRunTurnEntries(value.turns, value.id) : { entries: [], invalid: 0 };
  return {
    schemaVersion: 11,
    id: value.id,
    coordinatorId: value.coordinatorId,
    correlationIds: value.schemaVersion >= 2 && Array.isArray(value.correlationIds)
      ? [...new Set(value.correlationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      : [],
    status: value.status,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : new Date(0).toISOString(),
    ...(typeof value.endedAt === 'string' ? { endedAt: value.endedAt } : {}),
    ...(value.status === 'closed'
      ? value.schemaVersion <= 6
        ? { closeoutCompletionState: 'complete' as const }
        : isRunCloseoutCompletionState(value.closeoutCompletionState)
          ? { closeoutCompletionState: value.closeoutCompletionState }
          : {}
      : {}),
    ...(value.status === 'closed' && isRunCloseoutBasis(value.closeoutBasis)
      ? { closeoutBasis: value.closeoutBasis }
      : {}),
    ...(value.status === 'closed' && typeof value.closingReplyPartial === 'boolean'
      ? { closingReplyPartial: value.closingReplyPartial }
      : {}),
    ...(value.status === 'open' && sanitizeContinuationPending(value.continuationPending)
      ? { continuationPending: sanitizeContinuationPending(value.continuationPending) }
      : {}),
    ...(sanitizeAwaitingAccess(value.awaitingAccess) ? { awaitingAccess: sanitizeAwaitingAccess(value.awaitingAccess) } : {}),
    ...(typeof value.objective === 'string' ? { objective: redactEvidenceText(value.objective) } : {}),
    delegations: withValidatedRetryLinks(
      value.delegations.map(normalizeDelegation).filter((entry): entry is RunDelegation => !!entry),
    ),
    // v0.9.106 (retest 4): a copy merged before this release may hold the same refusal of a dispatch handle twice; it
    // is kept once. A refusal without a handle has no identity beyond its content, and two equal ones may be two
    // attempts (Codex's audit of fef956c9, R1), so those are kept as stored.
    refusedDispatches: Array.isArray(value.refusedDispatches)
      ? value.refusedDispatches.map(normalizeRefusal).filter((entry): entry is RunRefusedDispatch => !!entry)
        .filter((entry, index, all) => !entry.handle || all.findIndex((other) => other.handle === entry.handle) === index)
      : [],
    permissions: Array.isArray(value.permissions)
      ? value.permissions.filter(isPermission).map((entry) => ({
        kind: entry.kind,
        agentId: entry.agentId,
        decision: entry.decision,
        recordedAt: entry.recordedAt,
        ...(entry.label ? { label: redactEvidenceText(entry.label) } : {}),
        ...(isContemporaneousApprover(entry.kind, entry.approverId)
          ? { approverId: entry.approverId }
          : {}),
      }))
      : [],
    outcomeRepairs: Array.isArray(value.outcomeRepairs)
      ? value.outcomeRepairs.map(normalizeOutcomeRepair).filter((entry): entry is RunOutcomeRepairEvent => !!entry)
      : [],
    verdicts,
    ...(verdictWithholdings.length > 0 ? { verdictWithholdings } : {}),
    contextReceipts: Array.isArray(value.contextReceipts) ? value.contextReceipts.filter(isContextReceipt).map((entry) => structuredClone(entry)) : [],
    contentReceipts: Array.isArray(value.contentReceipts)
      ? value.contentReceipts.map(sanitizeRunContentReceipt).filter((entry): entry is RunContentReceipt => !!entry)
      : [],
    reviewObservations: Array.isArray(value.reviewObservations)
      ? value.reviewObservations.map(normalizeReviewObservation).filter((entry): entry is ArtifactReviewObservation => !!entry)
      : [],
    activity: activityForRun(value.id, value.activity),
    droppedActivityItems: Math.max(0, Math.floor(Number(value.droppedActivityItems) || 0)),
    turnOutcomes: turnOutcomes.entries,
    droppedTurnOutcomes: Math.min(
      MAX_TURN_OUTCOME_COUNT,
      (value.schemaVersion >= 9 ? Math.max(0, Math.floor(Number(value.droppedTurnOutcomes) || 0)) : 0) + turnOutcomes.invalid,
    ),
    turns: turns.entries,
    droppedTurns: Math.min(
      MAX_TURN_OUTCOME_COUNT,
      (value.schemaVersion >= 10 ? Math.max(0, Math.floor(Number(value.droppedTurns) || 0)) : 0) + turns.invalid,
    ),
    ...(isTurnId(value.openingTurnId) ? { openingTurnId: value.openingTurnId } : {}),
    ...(value.status === 'closed' && isTurnId(value.closingTurnId) ? { closingTurnId: value.closingTurnId } : {}),
    ...(value.retryTopology === 'recorded' ? { retryTopology: 'recorded' as const } : {}),
  };
}

/** A turn that ended on a thread no run held: what `recordTurn` was given, without a run. */
interface UnclaimedTurn {
  turnId: string;
  correlationId: string;
  usageUnitId?: string;
  ended: RunTurnEnding;
  timing: TurnTiming;
  work?: RunTurnWork;
}

/** How many turns and replies without a run are kept for a run that may still open for them. */
const UNCLAIMED_LIMIT = 32;

function unclaimedKey(agentId: string, correlationId: string): string {
  return `${agentId}\n${correlationId}`;
}

/** Keep the newest value under the key and drop the oldest keys beyond the bound. */
function keepUnclaimed<T>(store: Map<string, T>, key: string, value: T): void {
  store.delete(key);
  store.set(key, value);
  while (store.size > UNCLAIMED_LIMIT) store.delete(store.keys().next().value!);
}

const TURN_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function isTurnId(value: unknown): value is string {
  return typeof value === 'string' && TURN_ID.test(value);
}

/** The turn a terminal reply belongs to, as the host stamped it on the reply. */
function turnIdOf(message: Message): string | undefined {
  const turnId = (message.payload.metadata as { turnId?: unknown } | undefined)?.turnId;
  return isTurnId(turnId) ? turnId : undefined;
}

function isRunSchemaVersion(value: unknown): value is RunSchemaVersion {
  return typeof value === 'number' && (RUN_SCHEMA_VERSIONS as readonly number[]).includes(value);
}

function normalizeDelegation(value: RunDelegation): RunDelegation | undefined {
  if (!value || typeof value.handle !== 'string' || typeof value.agentId !== 'string' ||
      value.state !== 'active' && value.state !== 'settled' && value.state !== 'cancelled' && value.state !== 'interrupted') {
    return undefined;
  }
  const {
    route: untrustedRoute,
    routing: untrustedRouting,
    diffDigest: untrustedDiffDigest,
    diffDigestUnavailable: untrustedDiffDigestUnavailable,
    verificationPlan: untrustedVerificationPlan,
    contract: untrustedContract,
    requestedScopeNotEnforced: untrustedRequestedScopeNotEnforced,
    attemptId: untrustedAttemptId,
    toolChecks: untrustedToolChecks,
    started: untrustedStarted,
    delivery: untrustedDelivery,
    interruption: untrustedInterruption,
    owner: untrustedOwner,
    retryOfHandle: untrustedRetryOfHandle,
    retryStage: untrustedRetryStage,
    retryLinkGap: untrustedRetryLinkGap,
    resultHistory: _resultHistory,
    currentResultRevision: _currentResultRevision,
    resultRecovery: _resultRecovery,
    outcomePresentationV1: untrustedOutcomePresentation,
    resultReservation: _resultReservation,
    pathBases: untrustedPathBases,
    reviewSets: untrustedReviewSets,
    reviewSetsRecovery: untrustedReviewSetsRecovery,
    fixesFindings: untrustedFixesFindings,
    targetEffects: untrustedTargetEffects,
    targetEffectsRecovery: untrustedTargetEffectsRecovery,
    targetEffectsTruncated: untrustedTargetEffectsTruncated,
    resultSettledAt: untrustedResultSettledAt,
    pmClosures: untrustedPmClosures,
    pmWakes: untrustedPmWakes,
    cancellationProvenance: untrustedCancellationProvenance,
    ...rest
  } = value;
  const route = sanitizeRouteReceipt(untrustedRoute);
  const routing = sanitizeRoutingReceipt(untrustedRouting);
  const diffDigest = sanitizeRunDiffDigest(untrustedDiffDigest);
  const verificationPlan = sanitizeVerificationPlan(untrustedVerificationPlan);
  const contract = sanitizeStoredTaskContract(untrustedContract);
  const interruption = sanitizeInterruption(untrustedInterruption);
  const owner = sanitizeDelegationOwner(untrustedOwner);
  if (value.state === 'interrupted' && !interruption) return undefined;
  const normalized: RunDelegation = {
    ...structuredClone(rest),
    ...(untrustedStarted === true ? { started: true as const } : {}),
    ...(untrustedPmClosures !== undefined ? { pmClosures: parsePmClosures(untrustedPmClosures, value) } : {}),
    ...(untrustedPmWakes !== undefined ? { pmWakes: parsePmWakes(untrustedPmWakes) } : {}),
    requestedAgent: redactEvidenceText(String(value.requestedAgent ?? '')),
    instruction: redactEvidenceText(String(value.instruction ?? '')),
    dispatchedAt: typeof value.dispatchedAt === 'string' ? value.dispatchedAt : new Date(0).toISOString(),
    ...(route ? { route } : {}),
    ...(routing ? { routing } : {}),
    ...(verificationPlan ? { verificationPlan } : {}),
    ...(contract ? { contract } : {}),
    ...(untrustedRequestedScopeNotEnforced === true && value.scopeMode === 'fixed-session-permissions'
      && !value.temporaryScope && contract?.effects.writeScope ? { requestedScopeNotEnforced: true as const } : {}),
    ...(sanitizePathBases(untrustedPathBases) ? { pathBases: sanitizePathBases(untrustedPathBases) } : {}),
    ...(typeof untrustedAttemptId === 'string' && /^attempt-[a-z0-9-]{1,100}$/i.test(untrustedAttemptId)
      ? { attemptId: untrustedAttemptId }
      : {}),
    ...(Array.isArray(untrustedToolChecks) ? {
      toolChecks: untrustedToolChecks.map(parseClaudeToolCheck).filter((check): check is ClaudeToolCheck => !!check),
    } : {}),
    ...(value.scopeMode === 'per-turn-requested' || value.scopeMode === 'per-turn-enforced' || value.scopeMode === 'fixed-session-permissions'
      ? { scopeMode: value.scopeMode }
      : {}),
    ...(diffDigest ? { diffDigest } : {}),
    ...(isRunDiffDigestUnavailableReason(untrustedDiffDigestUnavailable)
      ? { diffDigestUnavailable: untrustedDiffDigestUnavailable }
      : {}),
    ...(typeof value.cancelledAt === 'string' ? { cancelledAt: value.cancelledAt } : {}),
    ...(value.state === 'cancelled' && untrustedCancellationProvenance?.kind === 'coordinator-tool'
      && typeof untrustedCancellationProvenance.actorId === 'string' && untrustedCancellationProvenance.actorId
      ? { cancellationProvenance: { kind: 'coordinator-tool', actorId: untrustedCancellationProvenance.actorId } } : {}),
    ...(typeof value.settledAt === 'string' ? { settledAt: value.settledAt } : {}),
    ...(typeof value.cancellationReason === 'string' ? { cancellationReason: redactEvidenceText(value.cancellationReason) } : {}),
    ...(value.state === 'interrupted' && interruption ? { interruption } : {}),
    ...(owner ? { owner } : {}),
    ...(sanitizeDelivery(untrustedDelivery) ? { delivery: sanitizeDelivery(untrustedDelivery) } : {}),
    ...(value.evidence ? { evidence: sanitizeEvidence(value.evidence, value.settledAt) } : {}),
    ...(value.progress ? { progress: sanitizeProgress(value.progress) } : {}),
    dispositions: Array.isArray(value.dispositions) ? value.dispositions.map(normalizeDispositionEvent) : [],
    ...normalizeReviewSets(untrustedReviewSets, untrustedReviewSetsRecovery, value.handle),
    ...normalizeReviewFixFacts(untrustedFixesFindings, untrustedTargetEffects, untrustedTargetEffectsRecovery,
      untrustedTargetEffectsTruncated, untrustedResultSettledAt),
    ...normalizeDelegationResults(value),
    ...(validResultReservation(value.resultReservation, value.handle) ? { resultReservation: {
      coordinatorId: value.resultReservation!.coordinatorId, ref: { handle: value.handle, revision: value.resultReservation!.ref.revision },
      attemptId: value.resultReservation!.attemptId, settledEventId: value.resultReservation!.settledEventId } } : {}),
    ...storedRetryLink(untrustedRetryOfHandle, untrustedRetryStage, untrustedRetryLinkGap),
  };
  const result = normalized.resultHistory?.find(row => row.ref.revision === normalized.currentResultRevision && !row.conflict);
  const presentation = parseOutcomePresentation(untrustedOutcomePresentation, normalized.state === 'settled' ? result?.settledEventId : undefined);
  if (presentation) normalized.outcomePresentationV1 = presentation;
  closeUnresolvedScopeOfEndedTask(normalized);
  return normalized;
}

/**
 * v0.9.106: a rework revision reserved on a result whose run had closed, not yet delivered: running, or settled and
 * still owed to the coordinator. Revision 1 never counts; an earlier result closed with its run, as before.
 */
function reworkOwedAfterClose(delegation: RunDelegation): boolean {
  const reserved = delegation.resultReservation?.ref.revision;
  if (typeof reserved !== 'number' || reserved < 2) return false;
  const result = delegation.resultHistory?.find((row) => row.ref.revision === reserved);
  return !result || result.delivery !== 'delivered';
}

/** v0.9.106: a stored decision; its finding decisions are read again, and dropped alone when they do not hold. */
function normalizeDispositionEvent(event: DelegationDispositionEvent): DelegationDispositionEvent {
  const { findings: untrustedFindings, ...decision } = event;
  const findings = untrustedFindings === undefined ? undefined : parseFindingDispositions(untrustedFindings);
  return { ...decision, ...(event.reason ? { reason: redactEvidenceText(event.reason) } : {}), ...(findings ? { findings } : {}) };
}

/** v0.9.106: stored review sets, each read on its own; one that does not hold is dropped and the gap is marked. */
function normalizeReviewSets(value: unknown, recovery: unknown, handle: string): Pick<RunDelegation, 'reviewSets' | 'reviewSetsRecovery'> {
  if (value === undefined) return recovery === 'partial' ? { reviewSetsRecovery: 'partial' } : {};
  const sets: StoredReviewSet[] = [];
  let dropped = !Array.isArray(value) || recovery === 'partial';
  for (const raw of Array.isArray(value) ? value.slice(-MAX_REVIEW_SETS_PER_DELEGATION) : []) {
    const parsed = parseStoredReviewSet(raw, handle);
    if (parsed.kind === 'invalid' || sets.some((entry) => entry.reviewSetId === (parsed.kind === 'set' ? parsed.set.reviewSetId : parsed.entry.reviewSetId))) {
      dropped = true;
      continue;
    }
    sets.push(parsed.kind === 'set' ? parsed.set : parsed.entry);
  }
  return { ...(sets.length ? { reviewSets: sets } : {}), ...(dropped ? { reviewSetsRecovery: 'partial' as const } : {}) };
}

/** v0.9.106: the fix and order facts of a delegation, each read on its own; an entry that does not hold is dropped and marked. */
function normalizeReviewFixFacts(fixes: unknown, effects: unknown, recovery: unknown, truncated: unknown, settledAt: unknown):
  Pick<RunDelegation, 'fixesFindings' | 'targetEffects' | 'targetEffectsRecovery' | 'targetEffectsTruncated' | 'resultSettledAt'> {
  const fixesFindings = Array.isArray(fixes) ? fixes.map(parseFindingRef) : [];
  const parsedEffects = Array.isArray(effects) ? effects.slice(-MAX_TARGET_EFFECTS_PER_DELEGATION).map(parseReviewTargetEffect) : [];
  const targetEffects = parsedEffects.filter((entry): entry is ReviewTargetEffectV1 => !!entry);
  const partial = recovery === 'partial' || (effects !== undefined && !Array.isArray(effects)) || targetEffects.length !== parsedEffects.length;
  const times = settledAt && typeof settledAt === 'object' && !Array.isArray(settledAt)
    ? Object.fromEntries(Object.entries(settledAt as Record<string, unknown>).filter(([revision, at]) =>
      /^[1-9]\d{0,5}$/.test(revision) && typeof at === 'string' && Number.isFinite(Date.parse(at))) as Array<[string, string]>)
    : {};
  return {
    ...(fixesFindings.length && fixesFindings.every(Boolean) ? { fixesFindings: fixesFindings as ReviewFindingRefV1[] } : {}),
    ...(targetEffects.length ? { targetEffects } : {}),
    ...(partial ? { targetEffectsRecovery: 'partial' as const } : {}),
    ...(truncated === true ? { targetEffectsTruncated: true as const } : {}),
    ...(Object.keys(times).length ? { resultSettledAt: times } : {}),
  };
}

/**
 * v0.9.106: the eventIds of the finding decisions on `set` that are open fix relations for a change by `agentId`: the
 * latest decision on a finding is fixing-myself and the writer is the coordinator, or fix-requested (with needs-rework
 * on the writer's task, or a dispatch whose fixes name it) and the writer is that task's teammate.
 */
export function openFixEvents(chain: readonly RunRecord[], set: ReviewSetV1, agentId: string, byCoordinator: boolean): string[] {
  const latest = new Map<string, { eventId?: string; action: string; handle: string; agentId: string; at: string }>();
  const decisions = chain.flatMap((run) => run.delegations.flatMap((delegation) => delegation.dispositions.flatMap((event) =>
    (event.findings?.entries ?? []).filter((entry) => entry.ref.reviewSetId === set.reviewSetId)
      .map((entry) => ({ findingId: entry.ref.findingId, eventId: event.eventId, action: entry.action, handle: event.handle,
        agentId: delegation.agentId, at: event.recordedAt })))));
  // A dispatch made to fix a finding is a fix request too, at its dispatch.
  for (const run of chain) {
    for (const delegation of run.delegations) {
      for (const ref of delegation.fixesFindings ?? []) {
        if (ref.reviewSetId === set.reviewSetId) {
          decisions.push({ findingId: ref.findingId, eventId: `dispatch:${delegation.handle}`, action: 'fix-requested',
            handle: delegation.handle, agentId: delegation.agentId, at: delegation.dispatchedAt });
        }
      }
    }
  }
  for (const decision of decisions.sort((left, right) => left.at.localeCompare(right.at))) latest.set(decision.findingId, decision);
  const open = new Set<string>();
  for (const decision of latest.values()) {
    if (!decision.eventId) continue;
    if (decision.action === 'fixing-myself' && byCoordinator) open.add(decision.eventId);
    if (decision.action === 'fix-requested' && !byCoordinator && decision.agentId === agentId) open.add(decision.eventId);
  }
  return [...open];
}

/** v0.9.106: the set of a delegation's latest recorded review, if its latest set is one this version reads. */
export function latestReviewSet(delegation: RunDelegation): ReviewSetV1 | undefined {
  const sets = (delegation.reviewSets ?? []).filter(isReviewSetV1);
  return sets.reduce<ReviewSetV1 | undefined>((latest, set) => !latest || set.result.revision >= latest.result.revision ? set : latest, undefined);
}

/** v0.9.106: only the latest few review sets of a run keep their statements; the others keep numbers and lines. */
function applyReviewTextBudget(run: RunRecord): void {
  const all = run.delegations.flatMap((delegation) => (delegation.reviewSets ?? []).filter(isReviewSetV1)
    .map((set) => ({ delegation, set })));
  const keep = new Set(all.sort((left, right) => right.set.review.closedAt.localeCompare(left.set.review.closedAt))
    .slice(0, REVIEW_SET_TEXT_RETAINED_PER_RUN).map((entry) => entry.set.reviewSetId));
  for (const delegation of run.delegations) {
    if (!delegation.reviewSets) continue;
    delegation.reviewSets = delegation.reviewSets.map((set) =>
      isReviewSetV1(set) && !keep.has(set.reviewSetId) && set.text !== 'not-retained' ? withoutText(set) : set);
  }
}

/** v0.9.106: the union of two copies' review sets by id; one id with two contents is a conflict, not a choice. */
function mergeReviewSets(local: readonly StoredReviewSet[] = [], external: readonly StoredReviewSet[] = []): StoredReviewSet[] {
  const merged = new Map<string, StoredReviewSet>();
  for (const set of [...local, ...external]) {
    const held = merged.get(set.reviewSetId);
    if (!held) { merged.set(set.reviewSetId, structuredClone(set)); continue; }
    if (JSON.stringify(held) !== JSON.stringify(set) && isReviewSetV1(held)) {
      const lessText = (entry: StoredReviewSet) => isReviewSetV1(entry) ? JSON.stringify(withoutText({ ...entry, conflict: undefined })) : '';
      // The same set with less text kept on one side is the same relation; any other difference is a conflict.
      if (lessText(held) !== lessText(set)) merged.set(set.reviewSetId, { ...held, conflict: true });
      else if (isReviewSetV1(set) && set.text === 'not-retained') merged.set(set.reviewSetId, structuredClone(set));
    }
  }
  return [...merged.values()].slice(-MAX_REVIEW_SETS_PER_DELEGATION);
}

/** v0.9.101 (G3, audit R5): only absolute folder spellings of bounded length; anything else is not kept. */
function sanitizePathBases(value: unknown): RunDelegation['pathBases'] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const folder = (entry: unknown) => typeof entry === 'string' && entry.length > 0 && entry.length <= 4_096
    && !/[\u0000-\u001f]/.test(entry) && path.isAbsolute(entry) ? entry : undefined;
  const contract = folder(raw.contract);
  const changes = folder(raw.changes);
  return contract || changes ? { ...(contract ? { contract } : {}), ...(changes ? { changes } : {}) } : undefined;
}

function validResultReservation(value: ResultCompletionIdentity | undefined, handle: string): boolean {
  return !!value && typeof value.coordinatorId === 'string' && value.coordinatorId.length > 0 && value.coordinatorId.length <= 500
    && value.ref?.handle === handle && Number.isSafeInteger(value.ref.revision) && value.ref.revision >= 1
    && [value.attemptId, value.settledEventId].every(text => typeof text === 'string' && text.length > 0 && text.length <= 500);
}

function normalizeDelegationResults(value: RunDelegation): Pick<RunDelegation, 'resultHistory' | 'currentResultRevision' | 'resultRecovery'> {
  const redactResult = (result: StandingResult): StandingResult => ({ ...result,
    ...(result.decision?.reason ? { decision: { ...result.decision, reason: redactEvidenceText(result.decision.reason) } } : {}) });
  // A prior refusal must not turn into a fabricated legacy result when the sanitized record is loaded again.
  if (value.resultHistory === undefined && value.resultRecovery === 'decision-scope-unknown') return { resultRecovery: 'decision-scope-unknown' };
  if (value.resultHistory !== undefined) {
    if (!Array.isArray(value.resultHistory) || value.resultHistory.length > 256) return { resultRecovery: 'decision-scope-unknown' };
    const history = value.resultHistory.map(parseStandingResult);
    if (history.some(result => !result || result.ref.handle !== value.handle)) return { resultRecovery: 'decision-scope-unknown' };
    const results = mergeStandingResults([], history as StandingResult[]).map(redactResult);
    const revision = Math.max(0, ...results.map(result => result.ref.revision));
    return { resultHistory: results,
      ...(revision > 0 ? { currentResultRevision: revision } : {}),
      ...(value.resultRecovery && ['decision-scope-unknown', 'body-unavailable', 'delivery-unknown', 'recovery-data-not-saved'].includes(value.resultRecovery)
        ? { resultRecovery: value.resultRecovery } : {}) };
  }
  if (value.state !== 'settled') return {};
  // Old same-handle rework has no revision provenance. Never attach its old acceptance to a later body.
  if (value.dispositions?.some(event => event.disposition === 'needs-rework')) return { resultRecovery: 'decision-scope-unknown' };
  const decision = value.dispositions?.at(-1);
  const result = parseStandingResult({ ref: { handle: value.handle, revision: 1 },
    attemptId: value.attemptId ?? 'legacy-unknown', settledEventId: `legacy:${value.handle}`, state: 'ready',
    delivery: value.delivery?.state ?? 'pending', deliveredVia: value.delivery?.via, legacy: true,
    ...(decision ? { decision: { value: decision.disposition, reason: decision.reason, recordedAt: decision.recordedAt } } : {}) });
  return result ? { resultHistory: [redactResult(result)], currentResultRevision: 1, resultRecovery: 'body-unavailable' }
    : { resultRecovery: 'decision-scope-unknown' };
}

/**
 * A stored link rebuilt from its two fields. A gap already recorded stays, whatever the fields say now: a link
 * that was rejected once is never accepted later. Only the shape is judged here; the run-level rules follow in
 * `withValidatedRetryLinks`, when every attempt of the run is known.
 */
function storedRetryLink(
  retryOfHandle: unknown,
  retryStage: unknown,
  retryLinkGap: unknown,
): Pick<RunDelegation, 'retryOfHandle' | 'retryStage' | 'retryLinkGap'> {
  if (isRetryLinkGap(retryLinkGap)) return { retryLinkGap };
  const parsed = parseRetryLink({ retryOfHandle, retryStage });
  if (parsed.state === 'absent') return {};
  if (parsed.state === 'rejected') return { retryLinkGap: parsed.gap };
  return { ...parsed.link };
}

/** Apply the run-level rules to a run's attempts, in place: a link that fails is removed and its reason kept. */
function withValidatedRetryLinks(delegations: RunDelegation[]): RunDelegation[] {
  const rejected = rejectedRetryLinks(delegations);
  for (const delegation of delegations) {
    const gap = rejected.get(delegation.handle);
    if (!gap) continue;
    delete delegation.retryOfHandle;
    delete delegation.retryStage;
    delegation.retryLinkGap = gap;
  }
  return delegations;
}

/**
 * The link of one attempt as two copies of the run hold it. A link is written once, so equal copies are the
 * rule. Copies that disagree are a conflict: the link is dropped in both and the attempt stands alone. Chosen by
 * value, never by which copy is local, so both windows derive the same result.
 */
function mergedRetryLink(
  local: RunDelegation,
  external: RunDelegation,
): Pick<RunDelegation, 'retryOfHandle' | 'retryStage' | 'retryLinkGap'> {
  const signature = (delegation: RunDelegation): string =>
    JSON.stringify([delegation.retryOfHandle ?? null, delegation.retryStage ?? null, delegation.retryLinkGap ?? null]);
  if (signature(local) === signature(external)) {
    return storedRetryLink(local.retryOfHandle, local.retryStage, local.retryLinkGap);
  }
  // One copy rejected the link and the other still holds it: the rejection stands, with its own reason.
  if (local.retryLinkGap && !external.retryLinkGap) return { retryLinkGap: local.retryLinkGap };
  if (external.retryLinkGap && !local.retryLinkGap) return { retryLinkGap: external.retryLinkGap };
  return { retryLinkGap: 'conflict' };
}

function sanitizeHostIdentity(value: RunHostIdentity | undefined): RunHostIdentity | undefined {
  if (!value || typeof value.hostInstanceId !== 'string' || !value.hostInstanceId.trim()
      || typeof value.epoch !== 'string' || !value.epoch.trim()) {
    return undefined;
  }
  return {
    hostInstanceId: value.hostInstanceId.trim().slice(0, 200),
    epoch: value.epoch.trim().slice(0, 200),
  };
}

function sanitizeDelegationOwner(value: RunDelegationOwner | unknown): RunDelegationOwner | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const identity = sanitizeHostIdentity({
    hostInstanceId: typeof candidate.hostInstanceId === 'string' ? candidate.hostInstanceId : '',
    epoch: typeof candidate.epoch === 'string' ? candidate.epoch : '',
  });
  if (!identity || typeof candidate.heartbeatAt !== 'string' || !Number.isFinite(Date.parse(candidate.heartbeatAt))) {
    return undefined;
  }
  return { ...identity, heartbeatAt: candidate.heartbeatAt };
}

function sameHost(owner: RunDelegationOwner | undefined, host: RunHostIdentity): boolean {
  return owner?.hostInstanceId === host.hostInstanceId && owner.epoch === host.epoch;
}

function mergeRunFromSharedSnapshot(
  local: RunRecord,
  external: RunRecord,
  host: RunHostIdentity | undefined,
): void {
  const localByHandle = new Map(local.delegations.map((delegation, index) => [delegation.handle, index]));
  for (const externalDelegation of external.delegations) {
    const localIndex = localByHandle.get(externalDelegation.handle);
    if (localIndex === undefined) {
      local.delegations.push(structuredClone(externalDelegation));
      continue;
    }
    const localDelegation = local.delegations[localIndex];
    const mergedDispositions = mergeAppendOnly(
      localDelegation.dispositions,
      externalDelegation.dispositions,
      mergeKey,
    );
    const retryLink = mergedRetryLink(localDelegation, externalDelegation);
    const reviewSets = mergeReviewSets(localDelegation.reviewSets, externalDelegation.reviewSets);
    const reviewSetsPartial = localDelegation.reviewSetsRecovery === 'partial' || externalDelegation.reviewSetsRecovery === 'partial';
    const selected = preferExternalDelegation(localDelegation, externalDelegation, host)
      ? structuredClone(externalDelegation)
      : localDelegation;
    selected.dispositions = mergedDispositions;
    if (localDelegation.agentId === externalDelegation.agentId && localDelegation.attemptId === externalDelegation.attemptId
      && (localDelegation.started === true || externalDelegation.started === true)) selected.started = true;
    // A shared snapshot written before a closure cannot resurrect its obligation or wake.
    const closures = [...(externalDelegation.pmClosures ?? []), ...(localDelegation.pmClosures ?? [])];
    const closureRank = { requested: 0, unconfirmed: 1, failed: 2, confirmed: 3 };
    if (closures.length) selected.pmClosures = [...new Map(closures.sort((a, b) => Number(a.followUpClosed) - Number(b.followUpClosed)
      || a.updatedAt.localeCompare(b.updatedAt) || closureRank[a.state] - closureRank[b.state]).map(c => [c.actionId, c])).values()];
    repairPmCancellation(selected);
    const closure = pmClosureOf(selected);
    const wakeRank = { held: 0, pending: 1, queued: 2, consumed: 3 };
    const wakes = [...new Map([...(externalDelegation.pmWakes ?? []), ...(localDelegation.pmWakes ?? [])]
      .sort((a, b) => Number(a.state === 'consumed') - Number(b.state === 'consumed')
        || Number(a.closureActionId === closure?.actionId) - Number(b.closureActionId === closure?.actionId)
        || wakeRank[a.state] - wakeRank[b.state])
      .map(w => [`${w.attempt}:${w.id}`, w])).values()];
    if (wakes.length) selected.pmWakes = wakes;
    if (closure?.state === 'failed') for (const w of selected.pmWakes ?? []) {
      if (w.attempt === pmAttempt(selected) && w.state === 'held') w.state = 'pending';
    }
    if (closure && closure.state !== 'failed') for (const w of selected.pmWakes ?? []) {
      if (w.attempt === pmAttempt(selected)) w.state = closure.followUpClosed ? 'consumed' : 'held';
    }
    if (reviewSets.length) selected.reviewSets = reviewSets; else delete selected.reviewSets;
    if (reviewSetsPartial) selected.reviewSetsRecovery = 'partial';
    const targetEffects = mergeAppendOnly(localDelegation.targetEffects ?? [], externalDelegation.targetEffects ?? [], (entry) => entry.effectId)
      .sort((left, right) => left.seq - right.seq).slice(-MAX_TARGET_EFFECTS_PER_DELEGATION);
    if (targetEffects.length) selected.targetEffects = targetEffects;
    if (localDelegation.targetEffectsTruncated || externalDelegation.targetEffectsTruncated) selected.targetEffectsTruncated = true;
    if (localDelegation.targetEffectsRecovery === 'partial' || externalDelegation.targetEffectsRecovery === 'partial') selected.targetEffectsRecovery = 'partial';
    selected.fixesFindings ??= localDelegation.fixesFindings ?? externalDelegation.fixesFindings;
    if (!selected.fixesFindings) delete selected.fixesFindings;
    const settledTimes = { ...externalDelegation.resultSettledAt, ...localDelegation.resultSettledAt };
    if (Object.keys(settledTimes).length) selected.resultSettledAt = settledTimes;
    const resultHistory = mergeStandingResults(localDelegation.resultHistory ?? [], externalDelegation.resultHistory ?? []);
    if (resultHistory.length) {
      selected.resultHistory = resultHistory;
      selected.currentResultRevision = Math.max(...resultHistory.map(result => result.ref.revision));
    }
    if (localDelegation.resultRecovery === 'decision-scope-unknown' || externalDelegation.resultRecovery === 'decision-scope-unknown') {
      selected.resultRecovery = 'decision-scope-unknown';
    }
    closeUnresolvedScopeOfEndedTask(selected);
    delete selected.retryOfHandle;
    delete selected.retryStage;
    delete selected.retryLinkGap;
    Object.assign(selected, retryLink);
    local.delegations[localIndex] = selected;
  }
  // The merged set may hold an attempt whose parent only one copy had, or lack one both expected.
  withValidatedRetryLinks(local.delegations);

  local.correlationIds = [...new Set([...local.correlationIds, ...external.correlationIds])];
  local.refusedDispatches = mergeAppendOnly(local.refusedDispatches, external.refusedDispatches, refusalKey);
  local.permissions = mergeAppendOnly(local.permissions, external.permissions, mergeKey);
  local.outcomeRepairs = mergeAppendOnly(local.outcomeRepairs, external.outcomeRepairs, mergeKey);
  local.verdicts = mergeAppendOnly(local.verdicts, external.verdicts, mergeKey);
  local.contextReceipts = mergeAppendOnly(local.contextReceipts, external.contextReceipts, mergeKey);
  local.contentReceipts = mergeAppendOnly(local.contentReceipts, external.contentReceipts, mergeKey);
  local.reviewObservations = mergeAppendOnly(local.reviewObservations, external.reviewObservations, mergeKey);
  if (local.activity !== external.activity || local.activity.some((entry, index, entries) =>
    index > 0 && entries[index - 1].timestamp.localeCompare(entry.timestamp) > 0)) {
    const activity = isDeepStrictEqual(local.activity, external.activity)
      ? local.activity.slice()
      : mergeAppendOnly(local.activity, external.activity, mergeKey, true);
    local.activity = activity
      .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
      .slice(-RUN_ACTIVITY_RETAINED_LIMIT);
  }
  local.droppedActivityItems = Math.max(local.droppedActivityItems, external.droppedActivityItems);
  local.turnOutcomes = mergeTurnOutcomes(local.turnOutcomes, external.turnOutcomes);
  // Both copies count the same stored entries they dropped, so the larger count is the merged one.
  local.droppedTurnOutcomes = Math.max(local.droppedTurnOutcomes, external.droppedTurnOutcomes);
  local.turns = mergeRunTurnEntries(local.turns, external.turns);
  local.droppedTurns = Math.max(local.droppedTurns, external.droppedTurns);

  const localOwnsRun = !!host && (local.delegations.some((delegation) => sameHost(delegation.owner, host))
    || (!!local.continuationPending && !local.continuationPending.endedAt && sameHost(local.continuationPending.owner, host)));
  // v0.9.101 (H2a): a wait for access this host still holds is its own as well.
  const localOwnsWait = !!host && awaitingAccessOpen(local) && sameHost(local.awaitingAccess!.owner, host);
  if (!localOwnsRun && !localOwnsWait && runLifecycleTimestamp(external) > runLifecycleTimestamp(local)) {
    local.status = external.status;
    local.endedAt = external.endedAt;
    local.closeoutCompletionState = external.closeoutCompletionState;
    if (external.closeoutBasis) {
      local.closeoutBasis = external.closeoutBasis;
    } else {
      delete local.closeoutBasis;
    }
    if (typeof external.closingReplyPartial === 'boolean') {
      local.closingReplyPartial = external.closingReplyPartial;
    } else {
      delete local.closingReplyPartial;
    }
    // The closing turn belongs to the closeout it was recorded with, and travels with it.
    if (external.closingTurnId) {
      local.closingTurnId = external.closingTurnId;
    } else {
      delete local.closingTurnId;
    }
  }
  // Written once by the host that created the run. A copy that lacks it takes it; copies that disagree are a
  // damaged record, and then neither is kept: the opening turn is not recorded, never chosen.
  if (local.openingTurnId && external.openingTurnId && local.openingTurnId !== external.openingTurnId) {
    delete local.openingTurnId;
  } else if (!local.openingTurnId && external.openingTurnId) {
    local.openingTurnId = external.openingTurnId;
  }
  if (!local.retryTopology && external.retryTopology) local.retryTopology = external.retryTopology;
  const continuation = mergeContinuationPending(local.continuationPending, external.continuationPending);
  if (local.status === 'open' && continuation) local.continuationPending = continuation;
  else delete local.continuationPending;
  const wait = mergeAwaitingAccess(local.awaitingAccess, external.awaitingAccess);
  if (wait) local.awaitingAccess = wait;
  else delete local.awaitingAccess;
}

function preferExternalDelegation(
  local: RunDelegation,
  external: RunDelegation,
  host: RunHostIdentity | undefined,
): boolean {
  // An actual dispatch takes precedence over a copy of its pre-admission placeholder.
  if (!!local.pmPending !== !!external.pmPending) return !external.pmPending;
  // An observer can mark a sleeping owner's row interrupted just before that owner resumes. A later
  // heartbeat from the same exact owner is proof that the observer's host-restarted conclusion is stale.
  if (activeOwnerOutlivedHostInterruption(external, local)) return true;
  if (activeOwnerOutlivedHostInterruption(local, external)) return false;
  if (host) {
    const localIsOwned = sameHost(local.owner, host);
    const externalIsOwned = sameHost(external.owner, host);
    if (localIsOwned !== externalIsOwned) return externalIsOwned;
    if (localIsOwned) {
      // Ordinarily this process's own shard is authoritative. A dispositioned interruption is the
      // exception: the coordinator decision is causally newer than the active snapshot it superseded.
      if (local.state === 'active'
          && external.state === 'interrupted'
          && external.dispositions.length !== 0) {
        return true;
      }
      return false;
    }
  }
  if (local.state !== 'active' && external.state === 'active') return false;
  if (local.state === 'active' && external.state !== 'active') return true;
  return delegationLifecycleTimestamp(external) > delegationLifecycleTimestamp(local);
}

function applyCancellation(delegation: RunDelegation, at: string, reason: string, provenance?: CoordinatorCancellationProvenance): void {
  delegation.state = 'cancelled';
  delegation.cancelledAt = at;
  delegation.cancellationReason = redactEvidenceText(reason);
  if (provenance) delegation.cancellationProvenance = { ...provenance };
}

/** Repair a worker loss recorded during an older host's cancellation before the confirmed stop arrived. */
function repairPmCancellation(delegation: RunDelegation): boolean {
  if (delegation.state !== 'interrupted') return false;
  const status = pmCancellationStatus(delegation);
  if (!status) return false;
  const closure = pmClosureOf(delegation)!;
  if (status === 'unverified') {
    delete delegation.interruption;
    delegation.state = 'active';
  } else if (closure.stop === 'stopped' || closure.stop === 'not-started') {
    delete delegation.interruption;
    applyCancellation(delegation, closure.updatedAt, 'Cancelled by the user');
  } else return false;
  return true;
}

function countsAsStoppedWork(delegation: RunDelegation): boolean {
  return delegation.state === 'cancelled' && !(delegation.pmPending && terminalDisposition(delegation) === 'superseded');
}

function activeOwnerOutlivedHostInterruption(
  active: RunDelegation,
  interrupted: RunDelegation,
): boolean {
  if (active.state !== 'active'
      || interrupted.state !== 'interrupted'
      || interrupted.interruption?.reason !== 'host-restarted'
      || interrupted.dispositions.length !== 0
      || !active.owner
      || !interrupted.owner
      || active.owner.hostInstanceId !== interrupted.owner.hostInstanceId
      || active.owner.epoch !== interrupted.owner.epoch) {
    return false;
  }
  return Date.parse(active.owner.heartbeatAt) > Date.parse(interrupted.interruption.detectedAt);
}

function delegationLifecycleTimestamp(delegation: RunDelegation): string {
  return delegation.interruption?.detectedAt
    ?? delegation.cancelledAt
    ?? delegation.settledAt
    ?? delegation.owner?.heartbeatAt
    ?? delegation.dispatchedAt;
}

function runLifecycleTimestamp(run: RunRecord): string {
  return run.endedAt
    ?? run.delegations.map(delegationLifecycleTimestamp).sort().at(-1)
    ?? run.startedAt;
}

/**
 * v0.9.106 (retest 4): the identity of a merged entry is its content, whatever the order of its keys. A record read
 * back from storage is rebuilt by its normalizer, in an order of its own, so the raw JSON of the same entry in memory
 * and on disk differed, and a merge of the two copies kept both.
 */
function mergeKey(entry: unknown): string {
  return JSON.stringify(sortedKeys(entry));
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== 'object') return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item !== undefined) sorted[key] = sortedKeys(item);
  }
  return sorted;
}

/** One refusal per dispatch: a refusal with a handle is that dispatch's, whatever else a copy of it carries. */
function refusalKey(refusal: RunRefusedDispatch): string {
  return refusal.handle ? `handle:${refusal.handle}` : mergeKey(refusal);
}

function mergeAppendOnly<T>(local: readonly T[], external: readonly T[], key: (entry: T) => string, retainLocalEntries = false): T[] {
  const result = retainLocalEntries ? local.slice() : local.map((entry) => structuredClone(entry));
  const seen = new Set(result.map(key));
  for (const entry of external) {
    const signature = key(entry);
    if (seen.has(signature)) continue;
    seen.add(signature);
    result.push(structuredClone(entry));
  }
  return result;
}

function sanitizeInterruption(value: RunDelegation['interruption'] | unknown): RunDelegation['interruption'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if ((candidate.reason !== 'host-restarted' && candidate.reason !== 'worker-lost' && candidate.reason !== 'host-stopped' && candidate.reason !== 'worker-ended') ||
      typeof candidate.lastObservedAt !== 'string' || !Number.isFinite(Date.parse(candidate.lastObservedAt)) ||
      typeof candidate.detectedAt !== 'string' || !Number.isFinite(Date.parse(candidate.detectedAt))) {
    return undefined;
  }
  const work = candidate.notStarted === true ? undefined : parseInterruptedWork(candidate.work);
  return {
    reason: candidate.reason,
    lastObservedAt: candidate.lastObservedAt,
    detectedAt: candidate.detectedAt,
    ...(candidate.notStarted === true ? { notStarted: true } : {}),
    ...(work ? { work } : {}),
  };
}

function sanitizeContinuationPending(value: unknown): RunContinuationPending | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as RunContinuationPending;
  if (typeof raw.at !== 'string') return undefined;
  const reply = raw.reply && (raw.reply.type === 'task.complete' || raw.reply.type === 'task.partial') && typeof raw.reply.at === 'string'
    ? { type: raw.reply.type, at: raw.reply.at, ...(isTurnId(raw.reply.turnId) ? { turnId: raw.reply.turnId } : {}) }
    : undefined;
  return { at: raw.at, ...(raw.owner ? { owner: raw.owner } : {}), ...(reply ? { reply } : {}),
    ...(typeof raw.endedAt === 'string' ? { endedAt: raw.endedAt } : {}) };
}

/**
 * Two copies of a run's mark. A later continuation replaces an earlier one. Of one continuation, what has happened to it
 * stays happened, whichever copy says so, so no shard order brings back one that ended or loses its reply. The newest
 * heartbeat is the lease.
 */
function mergeContinuationPending(left: RunContinuationPending | undefined, right: RunContinuationPending | undefined): RunContinuationPending | undefined {
  if (!left || !right) return left ?? right;
  if (left.at !== right.at) return left.at > right.at ? left : right;
  const owner = (left.owner?.heartbeatAt ?? '') >= (right.owner?.heartbeatAt ?? '') ? left.owner ?? right.owner : right.owner;
  const reply = left.reply ?? right.reply;
  const endedAt = left.endedAt ?? right.endedAt;
  return { at: left.at, ...(owner ? { owner } : {}), ...(reply ? { reply } : {}), ...(endedAt ? { endedAt } : {}) };
}

/** v0.9.101 (H2a): a need as the host hands it to the ledger, before bounding and redaction. */
export interface RunAccessNeedInput {
  label: string;
  path: string;
  access: 'read' | 'readwrite';
  step: 'dispatch' | 'save' | 'retry';
  shortened?: true;
  state?: 'met' | 'partial' | 'missing' | 'limit';
}

/** Bounded and redacted as every ledger text: at most RUN_ACCESS_NEEDS_LIMIT, each path cut at 1024 characters. */
function boundAccessNeeds(input: readonly RunAccessNeedInput[]): { needs: RunAccessNeed[]; omitted: number } {
  const unique: RunAccessNeed[] = [];
  for (const need of input) {
    if (!need || typeof need.path !== 'string' || typeof need.label !== 'string'
      || (need.access !== 'read' && need.access !== 'readwrite') || (need.step !== 'dispatch' && need.step !== 'save' && need.step !== 'retry')) continue;
    const same = unique.find((entry) => entry.step === need.step && entry.path === need.path);
    if (same) { if (need.access === 'readwrite') same.access = 'readwrite'; continue; }
    const state = need.state === 'met' || need.state === 'partial' || need.state === 'missing' || need.state === 'limit' ? need.state : undefined;
    unique.push({ label: need.label, path: need.path, access: need.access, step: need.step, ...(need.shortened ? { shortened: true as const } : {}),
      ...(state ? { state } : {}) });
  }
  const needs = unique.slice(0, RUN_ACCESS_NEEDS_LIMIT).map((need) => {
    const full = redactEvidenceText(need.path);
    const cut = full.length > RUN_ACCESS_PATH_CHARS;
    return {
      label: redactEvidenceText(need.label).slice(0, 200),
      path: cut ? `${full.slice(0, RUN_ACCESS_PATH_CHARS - 1)}…` : full,
      access: need.access,
      step: need.step,
      ...(cut || need.shortened ? { shortened: true as const } : {}),
      ...(need.state ? { state: need.state } : {}),
    };
  });
  return { needs, omitted: Math.max(0, unique.length - RUN_ACCESS_NEEDS_LIMIT) };
}

function sanitizeAwaitingAccess(value: unknown): RunAwaitingAccess | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as RunAwaitingAccess;
  if (typeof raw.since !== 'string' || !Array.isArray(raw.needs)) return undefined;
  const ended = raw.ended && typeof raw.ended.at === 'string'
    && ['stopped', 'abandoned', 'coordinator-gone', 'hard-limit', 'reload'].includes(raw.ended.reason) ? { at: raw.ended.at, reason: raw.ended.reason } : undefined;
  const bounded = boundAccessNeeds(raw.needs);
  const omitted = (Number.isSafeInteger(raw.omittedNeeds) && raw.omittedNeeds! > 0 ? raw.omittedNeeds! : 0) + bounded.omitted;
  return {
    since: raw.since,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : raw.since,
    ...(raw.owner ? { owner: raw.owner } : {}),
    needs: bounded.needs,
    ...(omitted ? { omittedNeeds: omitted } : {}),
    ...(Number.isSafeInteger(raw.abandoned) && raw.abandoned! > 0 ? { abandoned: raw.abandoned } : {}),
    ...(ended ? { ended } : {}),
  };
}

/** Two copies of a run's wait. An ended wait stays ended, whichever copy says so; otherwise the later update holds. */
function mergeAwaitingAccess(left: RunAwaitingAccess | undefined, right: RunAwaitingAccess | undefined): RunAwaitingAccess | undefined {
  if (!left || !right) return left ?? right;
  if (!!left.ended !== !!right.ended) return left.ended ? left : right;
  return left.updatedAt >= right.updatedAt ? left : right;
}

function sanitizeDelivery(value: RunDelegation['delivery'] | unknown): RunDelegation['delivery'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if ((candidate.state !== 'pending' && candidate.state !== 'delivered') || typeof candidate.observedAt !== 'string') {
    return undefined;
  }
  if (candidate.state === 'pending') {
    return { state: 'pending', observedAt: candidate.observedAt };
  }
  const via = candidate.via;
  return via === 'auto-wake' || via === 'collect-ready' || via === 'blocking-tool'
    ? { state: 'delivered', observedAt: candidate.observedAt, via }
    : undefined;
}

function standingResultProjection(run: RunRecord, delegation: RunDelegation) {
  const standing = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
  const closure = pmClosureOf(delegation);
  if ((!standing || standing.legacy && !delegation.resultReservation) && !closure) return undefined;
  const reservation = delegation.resultReservation;
  return projectDelegationResult({ handle: delegation.handle, lifecycle: delegation.state,
    execution: delegation.state === 'active' ? 'running' : delegation.state === 'interrupted' ? 'stopped' : 'ended',
    wait: delegation.state === 'active' ? 'waiting' : 'not-waiting', standing,
    // v0.9.102: an interrupted rework is not running; its attempt ended with the interruption.
    ...(reservation && standing && reservation.ref.revision > standing.ref.revision && delegation.state !== 'interrupted'
      && standing.decisionScopes?.at(-1)?.state !== 'suspended'
      && standing.decisionScopes?.at(-1)?.state !== 'closed' ? { reworkRunning: { revision: reservation.ref.revision, attemptId: reservation.attemptId } } : {}),
    ...(closure ? { closure } : {}),
    historical: run.status === 'closed', recovery: delegation.resultRecovery });
}

/** v0.9.102 (the PM strip): an attempt by handle and result revision; an attempt with no reservation is revision 1. */
function attemptKey(handle: string, revision: number | undefined): string {
  return `${handle}#${revision ?? 1}`;
}

/** v0.9.102 (the PM strip): the first line of a task's stored (redacted) instruction, at most 80 characters. */
function taskLabel(instruction: string | undefined): string | undefined {
  const first = (instruction ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
  if (!first) return undefined;
  const chars = [...first];
  return chars.length <= 80 ? first : `${chars.slice(0, 79).join('').trimEnd()}…`;
}

/**
 * v0.9.102 (design §4.1): the current result's identity or decision scope is not known: copies conflict, it names
 * another handle, or the decision scope could not be recovered. The projection reads it as unknown before any decision.
 */
function resultScopeUnresolved(delegation: RunDelegation): boolean {
  const standing = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
  return !!standing && standing.decisionScopes?.at(-1)?.state !== 'closed'
    && (!!standing.conflict || standing.ref.handle !== delegation.handle || delegation.resultRecovery === 'decision-scope-unknown');
}

/** v0.9.102 (design §4.1): closes the current result's decision scope. Deterministic, so copies of it merge as one. */
function closeUnresolvedResultScope(delegation: RunDelegation, cause: 'handle-superseded' | 'handle-abandoned', at: string): void {
  const standing = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
  if (!standing || !Number.isFinite(Date.parse(at))) return;
  standing.decisionScopes = [...(standing.decisionScopes ?? []),
    { state: 'closed' as const, cause, recordedAt: at, by: 'host-lifecycle' as const }].slice(-256);
}

/**
 * v0.9.102 (design §4.1): a task the coordinator's tool already ended for good (superseded by a real dispatch, or an
 * interrupted task abandoned) before its result was known to conflict, or before this version closed such results.
 * The recorded terminal decision closes it as a new one would; nothing is read from prose.
 */
function closeUnresolvedScopeOfEndedTask(delegation: RunDelegation): void {
  if (!resultScopeUnresolved(delegation)) return;
  const terminal = delegation.dispositions.find((entry) => entry.disposition === 'superseded' || entry.disposition === 'abandoned');
  if (!terminal || terminal.disposition === 'superseded' && !terminal.replacementHandle) return;
  closeUnresolvedResultScope(delegation, terminal.disposition === 'superseded' ? 'handle-superseded' : 'handle-abandoned', terminal.recordedAt);
}

/**
 * v0.9.100: a settled result with neither a confirmed hand-over nor a decision: its body is not here, or a reload cut
 * the hand-over short. A run that ends with one is not complete.
 */
function resultLost(delegation: RunDelegation): boolean {
  const standing = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision);
  return (delegation.resultRecovery === 'body-unavailable' || delegation.resultRecovery === 'delivery-unknown')
    && !!standing && !standing.legacy && !standing.decision && standing.delivery !== 'delivered';
}

/**
 * A settled result the coordinator has not been handed yet. Stop, a decision or a closed scope ends the wait. One with
 * no body in this window waits too, whether its save failed or its file could not be read: a closed run has no result
 * identity, so ending the run on an ordinary reply would make a body that is still there unreachable.
 */
function awaitsResultDelivery(run: RunRecord, delegation: RunDelegation): boolean {
  const projected = standingResultProjection(run, delegation);
  return projected?.nextAction === 'collect' || hasNoBody(projected);
}

function hasNoBody(projected: ReturnType<typeof standingResultProjection>): boolean {
  return projected?.state === 'unknown' && projected.recovery === 'body-unavailable' && projected.delivery === 'pending';
}

function delegationOutcome(delegation: RunDelegation): OutcomePresentationV1 | undefined {
  const result = delegation.resultHistory?.find(row => row.ref.revision === delegation.currentResultRevision && !row.conflict);
  return parseOutcomePresentation(delegation.outcomePresentationV1, delegation.state === 'settled' ? result?.settledEventId : undefined);
}

function projectCoordinatorTaskStatus(run: RunRecord, delegation: RunDelegation): CoordinatorTaskStatus {
  const evidenceOutcome = delegation.evidence?.outcome;
  const documentCoverage = presentDelegationEvidence(delegation).documentCoverage;
  const timedOut = evidenceOutcome === 'timed-out';
  // Terminal coordinator decisions are immutable. Prefer the first one so a legacy ledger that already
  // contains the F7-16 contradiction still reports the original truth instead of the later invalid append.
  const latestDisposition = delegation.dispositions.find((entry) =>
    entry.disposition === 'superseded' || entry.disposition === 'abandoned')
    ?? delegation.dispositions[delegation.dispositions.length - 1];
  const progress = delegation.progress;
  const activity = progress
    ? progress.toolCalls > 0
      ? `${progress.toolCalls} tool call${progress.toolCalls === 1 ? '' : 's'} observed`
      : `${progress.modelRequests} model request${progress.modelRequests === 1 ? '' : 's'} observed`
    : undefined;
  return {
    handle: delegation.handle,
    ...(delegation.toolChecks?.length ? { toolChecks: delegation.toolChecks.map(check => ({ ...check })) } : {}),
    ...(delegationOutcome(delegation) ? { executionOutcome: delegationOutcome(delegation)!.execution } : {}),
    ...(pmClosureOf(delegation) ? { pmClosure: structuredClone(pmClosureOf(delegation)!) } : {}),
    ...(delegation.pmPending ? { pmPending: delegation.pmPending } : {}),
    ...(standingResultProjection(run, delegation) ? { result: standingResultProjection(run, delegation) } : {}),
    runId: run.id,
    agentId: delegation.agentId,
    requestedAgent: delegation.requestedAgent,
    lifecycle: delegation.pmPending && delegation.state === 'active' ? 'not-started' : timedOut ? 'timed-out' : delegation.state,
    // v0.9.97: what `timed-out` hides. A wait timeout leaves the attempt active until its end is recorded.
    recordedState: delegation.state,
    dispatchedAt: delegation.dispatchedAt,
    ...(delegation.state === 'settled'
      ? { terminalAt: delegation.settledAt ?? progress?.settledAt }
      : delegation.state === 'cancelled' ? { terminalAt: delegation.cancelledAt }
        : delegation.state === 'interrupted' ? { terminalAt: delegation.interruption?.detectedAt } : {}),
    ...(delegation.state === 'cancelled' ? { cancellationReason: delegation.cancellationReason,
      ...(delegation.cancellationProvenance ? { cancellationProvenance: { ...delegation.cancellationProvenance } } : {}) } : {}),
    ...(delegation.state === 'interrupted' && delegation.interruption
      ? { interruption: structuredClone(delegation.interruption) }
      : {}),
    ...(delegation.state === 'settled'
      ? { delivery: delegation.delivery ? { ...delegation.delivery } : { state: 'not-observed' as const } }
      : {}),
    ...(progress && activity ? { progress: { observedAt: progress.lastMaterialProgressAt, activity } } : {}),
    ...(evidenceOutcome ? { evidenceOutcome } : {}),
    ...(delegation.evidence ? { completionState: delegation.evidence.completionState } : {}),
    ...(delegation.evidence?.documentReads ? { documentReads: delegation.evidence.documentReads } : {}),
    ...(documentCoverage ? { reviewDocumentCoverage: documentCoverage.summary } : {}),
    ...(typeof delegation.evidence?.requiredInputCount === 'number'
      && typeof delegation.evidence?.requiredInputReadNotObservedCount === 'number'
      ? {
          requiredInputCount: delegation.evidence.requiredInputCount,
          requiredInputReadNotObservedCount: delegation.evidence.requiredInputReadNotObservedCount,
        }
      : {}),
    ...(delegation.evidence?.contextGaps?.length
      ? { contextGaps: delegation.evidence.contextGaps.map(({ inputId, reason }) => ({ inputId, reason })) }
      : {}),
    ...(delegation.evidence?.inputGrants?.length
      ? { inputReceipts: delegation.evidence.inputGrants.map((grant) => ({
        inputId: grant.inputId,
        supplied: true,
        reachable: typeof grant.reachableAt === 'string',
        readReceipt: typeof grant.readAt === 'string' ? 'observed' as const : 'not-observed' as const,
      })) }
      : {}),
    ...(latestDisposition ? { disposition: {
      value: latestDisposition.disposition,
      ...(latestDisposition.replacementHandle ? { replacementHandle: latestDisposition.replacementHandle } : {}),
      ...(latestDisposition.resultRevision !== undefined ? { resultRevision: latestDisposition.resultRevision } : {}),
    } } : {}),
  };
}

function projectRefusedDispatchStatus(run: RunRecord, refusal: RunRefusedDispatch): CoordinatorTaskStatus {
  return {
    handle: refusal.handle!,
    runId: run.id,
    requestedAgent: refusal.requestedAgent,
    lifecycle: refusal.taskState === 'not-started' ? 'not-started' : 'policy-refused',
    terminalAt: refusal.recordedAt,
    ...(refusal.taskState === 'not-started'
      ? { refusalReason: refusal.reason }
      : { ...(refusal.policyId ? { policyId: refusal.policyId } : {}), policyReason: refusal.reason }),
  };
}

function sanitizeProgress(value: WorkerTaskProgressRecord): WorkerTaskProgressRecord {
  const safeInteger = (input: unknown): number => Math.max(0, Math.floor(Number(input) || 0));
  const outcome = value?.outcome === 'framework-evidenced-output' ? 'framework-evidenced-output' : 'no-framework-evidence';
  const backend = value?.backend === 'codex' || value?.backend === 'openai-compat' ? value.backend : 'claude';
  return {
    schemaVersion: 1,
    correlationId: typeof value?.correlationId === 'string' ? value.correlationId : '',
    agentId: typeof value?.agentId === 'string' ? value.agentId : '',
    backend,
    model: redactEvidenceText(String(value?.model ?? '')),
    startedAt: typeof value?.startedAt === 'string' ? value.startedAt : new Date(0).toISOString(),
    settledAt: typeof value?.settledAt === 'string' ? value.settledAt : new Date(0).toISOString(),
    durationMs: safeInteger(value?.durationMs),
    modelRequests: safeInteger(value?.modelRequests),
    toolCalls: safeInteger(value?.toolCalls),
    ...(typeof value?.inputTokens === 'number' && Number.isFinite(value.inputTokens) && value.inputTokens >= 0
      ? { inputTokens: Math.floor(value.inputTokens) }
      : {}),
    ...(value?.inputTokensEstimated === true ? { inputTokensEstimated: true } : {}),
    fingerprintSequence: Array.isArray(value?.fingerprintSequence)
      ? value.fingerprintSequence.filter((entry): entry is string => typeof entry === 'string' && /^[A-Za-z0-9_.-]+:[a-f0-9]{16}$/.test(entry)).slice(-1_000)
      : [],
    droppedFingerprintCount: safeInteger(value?.droppedFingerprintCount),
    materialProgressCount: safeInteger(value?.materialProgressCount),
    lastMaterialProgressAt: typeof value?.lastMaterialProgressAt === 'string' ? value.lastMaterialProgressAt : new Date(0).toISOString(),
    longestNoMaterialProgressMs: safeInteger(value?.longestNoMaterialProgressMs),
    outcome,
    hasFinalReply: value?.hasFinalReply === true,
    terminalState: value?.terminalState === 'completed' ? 'completed' : 'error-or-unresolved',
  };
}

function sanitizeEvidence(evidence: DelegationEvidenceRecord, historicalObservedAt?: string): DelegationEvidenceRecord {
  const contextGaps = Array.isArray(evidence.contextGaps)
    ? evidence.contextGaps.map(sanitizeContextGap).filter((gap): gap is TaskContextGap => !!gap)
    : [];
  const taskArtifacts = Array.isArray(evidence.taskArtifacts)
    ? evidence.taskArtifacts.map(sanitizeReadyArtifact).filter((artifact): artifact is ReadyTaskArtifact => !!artifact)
    : [];
  const inputGrants = Array.isArray(evidence.inputGrants)
    ? evidence.inputGrants.map(sanitizeInputGrant).filter((grant): grant is InputGrant => !!grant)
    : [];
  const legacy = evidence as unknown as {
    unreadRequiredInputCount?: unknown;
    outcome: DelegationOutcome | 'required-inputs-unread';
  };
  const rawRequiredInputCount = evidence.requiredInputCount;
  const rawReadNotObservedCount = evidence.requiredInputReadNotObservedCount ?? legacy.unreadRequiredInputCount;
  const requiredInputCount = typeof rawRequiredInputCount === 'number'
    && Number.isSafeInteger(rawRequiredInputCount) && rawRequiredInputCount >= 0
    ? rawRequiredInputCount
    : undefined;
  const requiredInputReadNotObservedCount = typeof rawReadNotObservedCount === 'number'
    && Number.isSafeInteger(rawReadNotObservedCount) && rawReadNotObservedCount >= 0
    && (requiredInputCount === undefined || rawReadNotObservedCount <= requiredInputCount)
    ? rawReadNotObservedCount
    : undefined;
  const receiptSnapshots = sanitizeReceiptSnapshots(evidence.receiptSnapshots);
  const responseOutcome = parseResponseOutcome(evidence.responseOutcome);
  // v0.9.94: a review's count-only evidence record, read through its own strict reader on the way in and on every
  // restore. A value that reader does not accept is left out: a reload then shows no record, never a repaired one.
  const reviewEvidence = parseReviewEvidenceState(evidence.reviewEvidence);
  const documentReads = parseTaskDocumentEvidence(evidence.documentReads ?? legacyTaskDocumentEvidence(inputGrants), redactEvidenceText);
  const reviewDocumentDelivery = parseReviewDocumentDelivery(evidence.reviewDocumentDelivery);
  const outputsObservedOnDisk = sanitizeOutputsObservedOnDisk(evidence.outputsObservedOnDisk);
  if (!receiptSnapshots.terminal && requiredInputCount !== undefined
      && requiredInputReadNotObservedCount !== undefined && historicalObservedAt) {
    receiptSnapshots.terminal = {
      requiredInputCount,
      requiredInputReadNotObservedCount,
      observedAt: historicalObservedAt,
    };
  }
  return {
    outcome: legacy.outcome === 'required-inputs-unread' ? 'required-input-read-not-observed' : legacy.outcome,
    completionState: normalizeDelegationCompletionState(evidence.completionState),
    changedFiles: Array.isArray(evidence.changedFiles) ? evidence.changedFiles.map((file) => redactEvidenceText(String(file))) : [],
    hadToolActions: evidence.hadToolActions === true,
    verification: {
      ran: evidence.verification?.ran === true,
      passed: evidence.verification?.passed === true,
    },
    unrecordedWrites: evidence.unrecordedWrites === true,
    ...(typeof evidence.refusedEffects === 'number' && Number.isSafeInteger(evidence.refusedEffects) && evidence.refusedEffects > 0
      ? { refusedEffects: evidence.refusedEffects }
      : {}),
    ...(sanitizeVerificationPlan(evidence.verificationPlan) ? { verificationPlan: sanitizeVerificationPlan(evidence.verificationPlan)! } : {}),
    ...(evidence.verificationPlanStatus === 'no-applicable-sensor' || evidence.verificationPlanStatus === 'satisfied' || evidence.verificationPlanStatus === 'not-run' || evidence.verificationPlanStatus === 'failed'
      ? { verificationPlanStatus: evidence.verificationPlanStatus }
      : {}),
    ...(Array.isArray(evidence.verificationSensors)
      ? { verificationSensors: evidence.verificationSensors.filter((sensor) =>
        sensor && typeof sensor === 'object' &&
        ['command-exit-zero', 'editor-diagnostics-clean', 'recorded-file-effect', 'run-checks'].includes(String(sensor.kind)) &&
        ['passed', 'not-run', 'failed'].includes(String(sensor.status))
      ).map((sensor) => ({
        kind: sensor.kind,
        status: sensor.status,
      })) }
      : {}),
    ...(contextGaps.length ? { contextGaps } : {}),
    ...(taskArtifacts.length ? { taskArtifacts } : {}),
    ...(inputGrants.length ? { inputGrants } : {}),
    ...(requiredInputCount === undefined || requiredInputReadNotObservedCount === undefined
      ? {}
      : { requiredInputCount, requiredInputReadNotObservedCount }),
    ...(receiptSnapshots.timeout || receiptSnapshots.terminal ? { receiptSnapshots } : {}),
    // v0.9.90 §7: kept so a reload still says "empty reply" with its attempts; it changes no outcome.
    ...(responseOutcome && responseOutcome.kind !== 'reply' ? { responseOutcome } : {}),
    ...(reviewEvidence ? { reviewEvidence } : {}),
    ...(evidence.reviewTargetChange && typeof evidence.reviewTargetChange.changedByTeammate === 'boolean'
      && typeof evidence.reviewTargetChange.inputId === 'string' && typeof evidence.reviewTargetChange.detail === 'string'
      ? { reviewTargetChange: {
        inputId: redactEvidenceText(evidence.reviewTargetChange.inputId).slice(0, 200),
        detail: redactEvidenceText(evidence.reviewTargetChange.detail).slice(0, 200),
        changedByTeammate: evidence.reviewTargetChange.changedByTeammate,
      } }
      : {}),
    ...(evidence.requiredOutputGap?.missing?.length ? {
      requiredOutputGap: {
        missing: sanitizeOutputsObservedOnDisk(evidence.requiredOutputGap.missing),
        written: Array.isArray(evidence.requiredOutputGap.written)
          ? evidence.requiredOutputGap.written.filter((file) => typeof file === 'string').slice(0, 64).map(redactEvidenceText)
          : [],
      },
    } : {}),
    ...(documentReads ? { documentReads } : {}),
    ...(reviewDocumentDelivery ? { reviewDocumentDelivery } : {}),
    // v0.9.103 (field smoke of d71485c5): kept, so a replacement's finished work counts an output a command made.
    ...(outputsObservedOnDisk.length ? { outputsObservedOnDisk } : {}),
  };
}

/** v0.9.103: required outputs observed on disk, as plain bounded id/path pairs; anything else is left out. */
function sanitizeOutputsObservedOnDisk(value: unknown): Array<{ outputId: string; path: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is { outputId: string; path: string } => !!entry && typeof entry === 'object'
    && typeof (entry as { outputId?: unknown }).outputId === 'string' && typeof (entry as { path?: unknown }).path === 'string')
    .slice(0, 64)
    .map((entry) => ({ outputId: redactEvidenceText(entry.outputId).slice(0, 200), path: redactEvidenceText(entry.path) }));
}

function sanitizeReceiptSnapshots(value: DelegationEvidenceRecord['receiptSnapshots'] | unknown): NonNullable<DelegationEvidenceRecord['receiptSnapshots']> {
  const candidate = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const normalize = (entry: unknown) => {
    if (!entry || typeof entry !== 'object') return undefined;
    const snapshot = entry as Record<string, unknown>;
    if (!Number.isSafeInteger(snapshot.requiredInputCount) || Number(snapshot.requiredInputCount) < 0
      || !Number.isSafeInteger(snapshot.requiredInputReadNotObservedCount)
      || Number(snapshot.requiredInputReadNotObservedCount) < 0
      || Number(snapshot.requiredInputReadNotObservedCount) > Number(snapshot.requiredInputCount)
      || typeof snapshot.observedAt !== 'string') return undefined;
    return {
      requiredInputCount: Number(snapshot.requiredInputCount),
      requiredInputReadNotObservedCount: Number(snapshot.requiredInputReadNotObservedCount),
      observedAt: snapshot.observedAt,
    };
  };
  const timeout = normalize(candidate.timeout);
  const terminal = normalize(candidate.terminal);
  return { ...(timeout ? { timeout } : {}), ...(terminal ? { terminal } : {}) };
}

function normalizeDelegationCompletionState(value: unknown): DelegationCompletionState {
  return value === 'complete' || value === 'partial' || value === 'not-observed' ? value : 'not-observed';
}

function isRunCloseoutCompletionState(value: unknown): value is RunCloseoutCompletionState {
  return value === 'complete' || value === 'partial';
}

/** Re-compile persisted contract data through the same strict parser instead of trusting disk rows. */
function sanitizeStoredTaskContract(value: unknown): EffectiveTaskContract | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, any>;
  const effects = raw.effects;
  if (!effects || typeof effects !== 'object') return undefined;
  const inputs = Array.isArray(raw.inputs) ? raw.inputs : undefined;
  const constraints = Array.isArray(raw.constraints) ? raw.constraints : undefined;
  if (!inputs || !constraints) return undefined;
  const proposal = {
    version: raw.version,
    objective: raw.objective,
    // v0.9.101 (the Owner named it: fix): a contract that named no deliverable is compiled with an empty one. Read back
    // as given, the strict parser refused it and a reload dropped the whole stored contract.
    expected_deliverable: raw.expectedDeliverable === '' ? undefined : raw.expectedDeliverable,
    effects: {
      read_files: effects.readFiles,
      ...(effects.writeScope ? {
        write_scope: {
          folder_access: Array.isArray(effects.writeScope.folderAccess)
            ? effects.writeScope.folderAccess.map((entry: any) => ({ path: entry?.path, permission: entry?.permission }))
            : effects.writeScope.folderAccess,
        },
      } : {}),
      expected_file_effect: effects.expectedFileEffect,
    },
    inputs: inputs.map((input: any) => ({
      input_id: input?.inputId,
      kind: input?.kind,
      purpose: input?.purpose,
      required: input?.required,
      provenance: { kind: input?.provenance?.kind, source_refs: input?.provenance?.sourceRefs },
      freshness: input?.freshness,
      ...(input?.kind === 'contentAsset' ? { asset_id: input.assetId, ...(input.wordViews ? { word_views: input.wordViews } : {}) } : {}),
      ...(input?.kind === 'workspacePath' ? { path: input.path } : {}),
      ...(input?.kind === 'upstreamArtifact' ? { artifact_id: input.artifactId } : {}),
    })),
    // v0.9.101 (G1): a version 2 contract's outputs, re-parsed by the same rules; a version 1 row has none.
    ...(raw.outputs !== undefined ? {
      outputs: Array.isArray(raw.outputs)
        ? raw.outputs.map((output: any) => ({ output_id: output?.outputId, path: output?.path, kind: output?.kind, required: output?.required }))
        : raw.outputs,
    } : {}),
    constraints: constraints.map((entry: any) => ({ text: entry?.text, basis_refs: entry?.basisRefs })),
    ...(raw.coordinatorBrief ? {
      coordinator_brief: {
        text: raw.coordinatorBrief.text,
        basis_refs: raw.coordinatorBrief.basisRefs,
      },
    } : {}),
    dependencies: raw.dependencies,
    ...(raw.review ? { review: { input_id: raw.review.inputId, ...(Array.isArray(raw.review.recheck) ? { recheck: raw.review.recheck } : {}) } } : {}),
    ...(Array.isArray(raw.fixes) ? { fixes: raw.fixes } : {}),
    // Audit R1: the stored plan is in the compiled spelling; read back as given, the parser refused it and dropped the
    // whole contract of any task that had a verification plan.
    ...(raw.verificationPlan ? {
      verification_plan: { sensors: raw.verificationPlan.sensors, none_applies: raw.verificationPlan.noneApplies },
    } : {}),
    required_capabilities: raw.requiredCapabilities,
    execution_strategy: raw.executionStrategy,
    ...(raw.delivery ? { delivery: deliveryPlanProposal(raw.delivery) } : {}),
  };
  const proposedBy = typeof raw.proposedBy === 'string' && raw.proposedBy.length <= 500 ? raw.proposedBy : '';
  const parsed = restoreStoredTaskContract(proposal, proposedBy);
  if (!parsed.contract || typeof raw.contractId !== 'string' || !/^contract-[a-z0-9-]{1,100}$/i.test(raw.contractId)) return undefined;
  if (typeof raw.compiledAt !== 'string' || !Number.isFinite(Date.parse(raw.compiledAt))) return undefined;
  return structuredClone({ ...parsed.contract, contractId: raw.contractId, compiledAt: raw.compiledAt });
}

function sanitizeContextGap(value: unknown): TaskContextGap | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.attemptId !== 'string' || typeof raw.contractId !== 'string' || typeof raw.inputId !== 'string'
    || typeof raw.purpose !== 'string' || typeof raw.reportedAt !== 'string'
    || !['missing', 'expired', 'outside-task-scope', 'unreadable'].includes(String(raw.reason))) return undefined;
  return {
    attemptId: raw.attemptId.slice(0, 150),
    contractId: raw.contractId.slice(0, 150),
    inputId: raw.inputId.slice(0, 80),
    reason: raw.reason as TaskContextGap['reason'],
    purpose: redactEvidenceText(raw.purpose).slice(0, 1_000),
    reportedAt: raw.reportedAt,
  };
}

function sanitizeReadyArtifact(value: unknown): ReadyTaskArtifact | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, any>;
  if (raw.state !== 'artifact-ready' || typeof raw.artifactId !== 'string' || typeof raw.contentAssetId !== 'string'
    || typeof raw.producerAttemptId !== 'string' || typeof raw.producerAgentId !== 'string') return undefined;
  const kinds = new Set(['contentAsset', 'workspacePath', 'upstreamArtifact']);
  return {
    artifactId: raw.artifactId.slice(0, 150),
    contentAssetId: raw.contentAssetId.slice(0, 150),
    producerAttemptId: raw.producerAttemptId.slice(0, 150),
    producerAgentId: raw.producerAgentId.slice(0, 500),
    delegableByAgentIds: Array.isArray(raw.delegableByAgentIds)
      ? raw.delegableByAgentIds.filter((id: unknown): id is string => typeof id === 'string').slice(0, 100)
      : [],
    provenance: Array.isArray(raw.provenance)
      ? raw.provenance.flatMap((entry: any) => typeof entry?.producerAttemptId === 'string'
        && typeof entry?.inputId === 'string' && kinds.has(entry?.kind)
        ? [{ producerAttemptId: entry.producerAttemptId.slice(0, 150), inputId: entry.inputId.slice(0, 80), kind: entry.kind }]
        : []).slice(0, 100)
      : [],
    state: 'artifact-ready',
    ...sanitizePartialWork(raw.partialWork),
  };
}

/** v0.9.97: the incomplete marker of partial work made from saved batches survives a reload. */
function sanitizePartialWork(value: unknown): { partialWork?: ReadyTaskArtifact['partialWork'] } {
  if (!value || typeof value !== 'object') return {};
  const raw = value as Record<string, unknown>;
  if ((raw.completeness !== 'complete' && raw.completeness !== 'incomplete') || typeof raw.finalCheck !== 'string') return {};
  return { partialWork: { completeness: raw.completeness, finalCheck: redactEvidenceText(raw.finalCheck).slice(0, 1_000) } };
}

function sanitizeInputGrant(value: unknown): InputGrant | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.attemptId !== 'string' || typeof raw.agentId !== 'string' || typeof raw.inputId !== 'string'
    || typeof raw.sourceRef !== 'string' || typeof raw.suppliedAt !== 'string'
    || (raw.kind !== 'contentAsset' && raw.kind !== 'workspacePath' && raw.kind !== 'upstreamArtifact')) return undefined;
  return {
    attemptId: raw.attemptId.slice(0, 150),
    agentId: raw.agentId.slice(0, 500),
    inputId: raw.inputId.slice(0, 80),
    kind: raw.kind,
    sourceRef: redactEvidenceText(raw.sourceRef).slice(0, 1_000),
    ...(typeof raw.resolvedContentAssetId === 'string' ? { resolvedContentAssetId: raw.resolvedContentAssetId.slice(0, 150) } : {}),
    suppliedAt: raw.suppliedAt,
    ...(typeof raw.reachableAt === 'string' ? { reachableAt: raw.reachableAt } : {}),
    ...(typeof raw.readAt === 'string' ? { readAt: raw.readAt } : {}),
    ...sanitizePartialWork(raw.partialWork),
  };
}

const REFUSAL_TASK_STATES: ReadonlySet<string> = new Set(['no-executor', 'policy-refused', 'not-started', 'needs-access']);

function isRefusalTaskState(value: unknown): value is NonNullable<RunRefusedDispatch['taskState']> {
  return typeof value === 'string' && REFUSAL_TASK_STATES.has(value);
}

/** A dispatch the host started nothing for and handed to no one else: refused by team policy, or never started. */
function refusalLeavesWorkUndone(refusal: RunRefusedDispatch): boolean {
  return refusal.taskState === 'policy-refused' || refusal.taskState === 'not-started';
}

function normalizeRefusal(value: RunRefusedDispatch): RunRefusedDispatch | undefined {
  if (!value || typeof value.requestedAgent !== 'string' || typeof value.reason !== 'string' || typeof value.recordedAt !== 'string') {
    return undefined;
  }
  const { taskState, handle, policyId, ...rest } = value;
  return {
    ...rest,
    requestedAgent: redactEvidenceText(value.requestedAgent),
    reason: redactEvidenceText(value.reason),
    ...(typeof handle === 'string' ? { handle: handle.slice(0, 240) } : {}),
    ...(isRefusalTaskState(taskState) ? { taskState } : {}),
    ...(typeof policyId === 'string' ? { policyId: redactEvidenceText(policyId) } : {}),
  };
}

function normalizeReviewObservation(value: unknown): ArtifactReviewObservation | undefined {
  const item = value as Partial<ArtifactReviewObservation>;
  if (!item || item.schemaVersion !== 1
      || typeof item.artifactId !== 'string' || typeof item.reviewInputId !== 'string'
      || typeof item.producerAttemptId !== 'string' || typeof item.reviewerAttemptId !== 'string'
      || typeof item.artifactReadAt !== 'string' || typeof item.observedAt !== 'string'
      || typeof item.sameReportedModel !== 'boolean' || typeof item.sameConfiguredRouteAndModel !== 'boolean'
      || (item.policyDecision !== 'not-selected' && item.policyDecision !== 'allowed-different-reported-model')) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    artifactId: item.artifactId.slice(0, 180),
    reviewInputId: item.reviewInputId.slice(0, 80),
    producerAttemptId: item.producerAttemptId.slice(0, 150),
    reviewerAttemptId: item.reviewerAttemptId.slice(0, 150),
    artifactReadAt: item.artifactReadAt,
    sameReportedModel: item.sameReportedModel,
    sameConfiguredRouteAndModel: item.sameConfiguredRouteAndModel,
    policyDecision: item.policyDecision,
    observedAt: item.observedAt,
  };
}

function isPermission(value: unknown): value is RunPermissionEvent {
  const item = value as RunPermissionEvent;
  return !!item && typeof item.agentId === 'string' && typeof item.recordedAt === 'string' &&
    ['command-approval', 'write-approval', 'web-access-approval', 'tool-approval', 'folder-access', 'mcp-grant', 'outward-action', 'security-setting'].includes(item.kind) &&
    (item.decision === 'allowed' || item.decision === 'denied' || item.decision === 'expired');
}

function normalizeOutcomeRepair(value: unknown): RunOutcomeRepairEvent | undefined {
  const item = value as Partial<RunOutcomeRepairEvent>;
  if (!item || typeof item.outcomeId !== 'string' || item.outcomeId.length === 0 || item.outcomeId.length > 240 ||
      typeof item.recordedAt !== 'string' ||
      (item.category !== 'consent-timeout' && item.category !== 'delegate-empty') ||
      (item.state !== 'offered' && item.state !== 'invoked' && item.state !== 'unavailable')) {
    return undefined;
  }
  return {
    outcomeId: item.outcomeId,
    category: item.category,
    state: item.state,
    recordedAt: item.recordedAt,
  };
}

/** A grant exercise and a system fail-closed outcome are not contemporaneous human decisions. */
export function isContemporaneousApprover(
  kind: RunPermissionKind,
  approverId: unknown,
): approverId is string {
  return kind !== 'mcp-grant' && isContemporaneousHumanApprover(approverId);
}

/** A human decision names a real actor now; blank and host/system actors are never converted into one. */
export function isContemporaneousHumanApprover(approverId: unknown): approverId is string {
  return typeof approverId === 'string' && approverId.trim().length > 0 && !approverId.startsWith('system:');
}

/** Latest verdict decision, including an explicit content-free reason when a stored value is withheld. */
export function latestRunVerdictResolution(
  run: Pick<RunRecord, 'verdicts' | 'verdictWithholdings'>,
): RunVerdictResolution {
  const acceptedVerdictCount = run.verdicts.reduce(
    (count, verdict) => count + (normalizeRunVerdictResolution(verdict).status === 'accepted' ? 1 : 0),
    0,
  );
  let withholding: RunVerdictWithholding | undefined;
  for (let index = (run.verdictWithholdings?.length ?? 0) - 1; index >= 0; index -= 1) {
    const candidate = run.verdictWithholdings?.[index];
    if (candidate && candidate.acceptedVerdictCount >= acceptedVerdictCount) {
      withholding = candidate;
      break;
    }
  }
  if (withholding) {
    return { status: 'withheld', reason: withholding.reason };
  }
  const latest = run.verdicts.at(-1);
  if (latest !== undefined) {
    return normalizeRunVerdictResolution(latest);
  }
  return { status: 'absent' };
}

/** Latest append-only human verdict, or undefined for the intentionally visible unjudged/withheld state. */
export function latestRunVerdict(run: Pick<RunRecord, 'verdicts' | 'verdictWithholdings'>): RunVerdictEvent | undefined {
  const resolution = latestRunVerdictResolution(run);
  return resolution.status === 'accepted' ? resolution.verdict : undefined;
}

/** Per-run north-star input: only a human acceptance counts, never a coordinator label or evidence outcome. */
export function acceptedWorkCountForRun(run: Pick<RunRecord, 'verdicts' | 'verdictWithholdings'>): number {
  const verdict = latestRunVerdict(run)?.verdict;
  return verdict === 'accepted' || verdict === 'accepted-with-exceptions' ? 1 : 0;
}

/** Period derivation is intentionally data-only; a later slice may choose how (or whether) to display it. */
export function acceptedWorkCountForPeriod(
  runs: readonly Pick<RunRecord, 'verdicts' | 'verdictWithholdings'>[],
  period: { startsAt: string; endsAt: string },
): number {
  const start = Date.parse(period.startsAt);
  const end = Date.parse(period.endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return 0;
  }
  return runs.reduce((count, run) => {
    const verdict = latestRunVerdict(run);
    const recordedAt = verdict ? Date.parse(verdict.recordedAt) : Number.NaN;
    return count + (Number.isFinite(recordedAt) && recordedAt >= start && recordedAt <= end
      ? acceptedWorkCountForRun(run)
      : 0);
  }, 0);
}

export function normalizeRunVerdictResolution(value: unknown): RunVerdictResolution {
  const item = value as Partial<RunVerdictEvent>;
  if (value === undefined) {
    return { status: 'absent' };
  }
  if (!item || !RUN_VERDICTS.has(item.verdict as RunVerdict) ||
      typeof item.recordedAt !== 'string' || typeof item.evidenceReviewedAt !== 'string') {
    return { status: 'withheld', reason: 'invalid-shape' };
  }
  if (!isContemporaneousHumanApprover(item.approverId)) {
    return { status: 'withheld', reason: 'non-human-approver' };
  }
  const unresolvedItems = sanitizeUnresolvedItems(item.unresolvedItems);
  if (item.verdict === 'accepted-with-exceptions' && unresolvedItems.length === 0) {
    return { status: 'withheld', reason: 'invalid-exceptions' };
  }
  return {
    status: 'accepted',
    verdict: { verdict: item.verdict as RunVerdict, approverId: item.approverId, recordedAt: item.recordedAt, evidenceReviewedAt: item.evidenceReviewedAt, unresolvedItems },
  };
}

export function normalizeRunVerdict(value: unknown): RunVerdictEvent | undefined {
  const resolution = normalizeRunVerdictResolution(value);
  return resolution.status === 'accepted' ? resolution.verdict : undefined;
}

export function describeRunVerdictWithholding(reason: RunVerdictWithholdingReason): string {
  switch (reason) {
    case 'non-human-approver':
      return 'A stored verdict was withheld because no contemporaneous human approver was recorded.';
    case 'invalid-exceptions':
      return 'A stored exception verdict was withheld because it contained no valid unresolved items.';
    case 'invalid-shape':
      return 'A stored verdict was withheld because it did not satisfy the durable verdict schema.';
  }
}

function sanitizeUnresolvedItems(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const items: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') { continue; }
    const item = redactEvidenceText(raw).slice(0, 400);
    if (item && !items.includes(item)) {
      items.push(item);
      if (items.length === 20) { break; }
    }
  }
  return items;
}

function sanitizeRouteReceipt(value: RunRouteReceipt | undefined): RunRouteReceipt | undefined {
  if (!value || typeof value.routeId !== 'string' || !value.routeId ||
      !['openai-compatible', 'claude-headless', 'codex-headless'].includes(value.connectionKind) ||
      typeof value.executionDomain !== 'string' || !value.executionDomain ||
      !value.privacyDomain || typeof value.privacyDomain.id !== 'string' || !value.privacyDomain.id ||
      !['known', 'unknown', 'unresolved-user-selected'].includes(value.privacyDomain.status)) {
    return undefined;
  }
  return {
    routeId: value.routeId,
    connectionKind: value.connectionKind,
    executionDomain: value.executionDomain,
    privacyDomain: { id: value.privacyDomain.id, status: value.privacyDomain.status },
  };
}

function sanitizeRoutingReceipt(value: DelegationRoutingReceipt | undefined): DelegationRoutingReceipt | undefined {
  if (!value || !['implementation', 'research-or-review', 'general'].includes(value.taskClassification)) {
    return undefined;
  }
  const requiredCapabilities = Array.isArray(value.requiredCapabilities)
    ? value.requiredCapabilities.filter((entry): entry is 'read' | 'write' | 'shell' => entry === 'read' || entry === 'write' || entry === 'shell')
    : [];
  const compatibilityFilters = Array.isArray(value.compatibilityFilters)
    ? value.compatibilityFilters.filter((entry): entry is string => typeof entry === 'string').map(redactEvidenceText).slice(0, 12)
    : [];
  return {
    taskClassification: value.taskClassification,
    requiredCapabilities: [...new Set(requiredCapabilities)],
    compatibilityFilters,
    selectionReason: redactEvidenceText(String(value.selectionReason ?? '')),
  };
}

function sanitizeRunDiffDigest(value: RunDiffDigest | undefined): RunDiffDigest | undefined {
  if (!value || value.algorithm !== 'sha256' || !isSha256(value.value) || !Array.isArray(value.files)) {
    return undefined;
  }
  const files: RunDiffFileHash[] = [];
  for (const file of value.files) {
    if (!file || typeof file.path !== 'string' || !file.path ||
        (file.beforeContentHash !== null && !isSha256(file.beforeContentHash)) ||
        (file.afterContentHash !== null && !isSha256(file.afterContentHash))) {
      return undefined;
    }
    files.push({
      path: file.path,
      beforeContentHash: file.beforeContentHash,
      afterContentHash: file.afterContentHash,
    });
  }
  const rebuilt = makeRunDiffDigest(files);
  return rebuilt.value === value.value ? rebuilt : undefined;
}

function isRunDiffDigestUnavailableReason(value: unknown): value is RunDiffDigestUnavailableReason {
  return value === 'directory-tree-content-not-observed' || value === 'file-content-not-observed' || value === 'unrecorded-write';
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeRunDiffDigest(files: readonly RunDiffFileHash[]): RunDiffDigest {
  const sorted = [...files]
    .map((file) => ({ ...file }))
    .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const canonical = sorted.map((file) => JSON.stringify([
    file.path,
    file.beforeContentHash,
    file.afterContentHash,
  ])).join('\n');
  return { algorithm: 'sha256', value: sha256(canonical), files: sorted };
}

function isContextReceipt(value: unknown): value is RunContextReceipt {
  const item = value as RunContextReceipt;
  return !!item && typeof item.agentId === 'string' && typeof item.recordedAt === 'string' && Array.isArray(item.entries);
}

function sanitizeRunContentReceipt(value: unknown): RunContentReceipt | undefined {
  const candidate = value as Partial<RunContentReceipt>;
  if (!candidate || typeof candidate.agentId !== 'string' || !candidate.agentId || typeof candidate.recordedAt !== 'string') {
    return undefined;
  }
  const content = sanitizeContentReceipt(candidate as ContentReceiptObservation);
  return content ? { agentId: candidate.agentId, recordedAt: candidate.recordedAt, ...content } : undefined;
}

function isActivity(value: unknown): value is RunActivityItem {
  const item = value as RunActivityItem;
  return !!item && typeof item.timestamp === 'string' && typeof item.from === 'string' && typeof item.to === 'string' &&
    typeof item.type === 'string' && typeof item.content === 'string';
}

const activityWithStableRedaction = new WeakSet<RunActivityItem>();

function normalizeRunActivity(activity: unknown): RunActivityItem[] {
  return Array.isArray(activity) ? activity.filter(isActivity)
    .map(entry => {
      const content = redactEvidenceText(entry.content);
      const normalized = { ...entry, content };
      if (content === entry.content) activityWithStableRedaction.add(normalized);
      return normalized;
    }).slice(-RUN_ACTIVITY_RETAINED_LIMIT) : [];
}

function sameStoredActivity(live: RunActivityItem[], stored: unknown): boolean {
  if (!Array.isArray(stored) || live.length !== stored.length) return false;
  return live.every((entry, index) => {
    const other = stored[index];
    if (!isActivity(other)) return false;
    // Match the bytes of ordinary activity rows, including their field order. Unrecognized
    // fields use the full normalizer so no stored evidence is accidentally dropped.
    const keys = Object.keys(entry) as Array<keyof RunActivityItem>;
    const otherKeys = Object.keys(other);
    return keys.length === 5 && otherKeys.length === keys.length
      && keys.every((key, at) => key === otherKeys[at] && entry[key] === other[key]);
  });
}

/** Stored turn outcome entries rebuilt one by one; an entry that fails validation is counted, not kept. */
function normalizeTurnOutcomes(value: unknown): { entries: RunTurnOutcomeEntry[]; invalid: number } {
  if (!Array.isArray(value)) return { entries: [], invalid: 0 };
  const parsed: RunTurnOutcomeEntry[] = [];
  let invalid = 0;
  for (const raw of value) {
    const entry = normalizeTurnOutcomeEntry(raw);
    if (entry) parsed.push(entry);
    else invalid++;
  }
  // Entries are folded through the same merge, so a stored duplicate id with other content becomes a conflict too.
  return { entries: mergeTurnOutcomes([], parsed), invalid };
}

function normalizeTurnOutcomeEntry(value: unknown): RunTurnOutcomeEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as { state?: unknown; receipt?: unknown; receiptId?: unknown; observedAt?: unknown };
  if (candidate.state === 'available') {
    const receipt = parseTurnOutcomeReceipt(candidate.receipt);
    return receipt ? { state: 'available', receipt } : undefined;
  }
  if (candidate.state === 'conflict'
      && typeof candidate.receiptId === 'string' && TURN_OUTCOME_RECEIPT_ID.test(candidate.receiptId)
      && typeof candidate.observedAt === 'string' && Number.isFinite(Date.parse(candidate.observedAt))
      && candidate.observedAt.length <= 40) {
    return { state: 'conflict', receiptId: candidate.receiptId, observedAt: candidate.observedAt };
  }
  return undefined;
}

const TURN_OUTCOME_RECEIPT_ID = /^turn-outcome:[A-Za-z0-9._:-]{1,128}$/;

/** The time an entry carries: a receipt's own recording time, or the time a conflict already holds. */
function entryTime(entry: RunTurnOutcomeEntry): string {
  return entry.state === 'available' ? entry.receipt.recordedAt : entry.observedAt;
}

/** The earlier of two times; equal instants are ordered by their text, so the choice never depends on order. */
function earlierTime(left: string, right: string): string {
  const difference = Date.parse(left) - Date.parse(right);
  if (difference !== 0) return difference < 0 ? left : right;
  return left <= right ? left : right;
}

function turnOutcomeEntryId(entry: RunTurnOutcomeEntry): string {
  return entry.state === 'available' ? entry.receipt.receiptId : entry.receiptId;
}

/**
 * Set-union by receipt id. Equal receipts collapse to one; unequal receipts under one id, or a conflict on either
 * side, become a conflict that stays. A conflict's time is the earliest `recordedAt` among the copies that disagree,
 * taken from the receipts themselves and never from the merging window's clock, so every window derives the same one.
 * Entries are kept in receipt-id order, so merging two copies in either direction, or merging again, gives the same
 * array. No entry is dropped: a run holds one receipt per turn of its own request.
 */
function mergeTurnOutcomes(
  local: readonly RunTurnOutcomeEntry[],
  incoming: readonly RunTurnOutcomeEntry[],
): RunTurnOutcomeEntry[] {
  const entries = local.map((entry) => structuredClone(entry));
  const index = new Map(entries.map((entry, position) => [turnOutcomeEntryId(entry), position]));
  for (const entry of incoming) {
    const id = turnOutcomeEntryId(entry);
    const at = index.get(id);
    if (at === undefined) {
      index.set(id, entries.length);
      entries.push(structuredClone(entry));
      continue;
    }
    const existing = entries[at];
    if (existing.state === 'available' && entry.state === 'available'
        && sameTurnOutcomeReceipt(existing.receipt, entry.receipt)) {
      continue;
    }
    entries[at] = { state: 'conflict', receiptId: id, observedAt: earlierTime(entryTime(existing), entryTime(entry)) };
  }
  return entries.sort((left, right) => {
    const leftId = turnOutcomeEntryId(left);
    const rightId = turnOutcomeEntryId(right);
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}
import { parseClaudeToolCheck, type ClaudeToolCheck } from './ClaudeToolCheck';

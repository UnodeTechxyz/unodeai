import { TASK_DOCUMENT_COVERAGE, TASK_DOCUMENT_READ_TITLE } from '../backend/TaskDocumentRead';
import { metadataRedirectText } from '../models/MetadataRedirectNotice';
import { randomUUID as voiceGenerationId } from 'node:crypto';
import type { VoiceInputHost } from '../media/voice/VoiceInputHost';
import { osDictationHint } from '../media/voice/platform/OsDictationPlatform';
import { VOICE_UNSUPPORTED } from '../media/voice/VoiceCaptureAdapter';
import * as path from 'node:path';
import type { AttemptCard } from '../observability/AttemptOutcomePresentation';
import { correctionFor, systemClockBias, systemClockZone, type ClockFacts } from './systemClock';
import { observeSurfaceInteraction } from './surfaceInteraction';
import { awayPmMessageTriggerId, awayShownRunId, awayShownTaskId, awayShownTurnId, type AwayPmMessage } from '../observability/AwaySummary';
import type { AwayReceipt, AwaySnapshot, AwaySummaryHost } from './AwaySummaryHost';
import { awayCardView, renderAwayCard } from './awaySummaryCard';
import { observeDisplayedClock } from './displayedClock';
import type { EffectivePolicyView } from '../settings/EffectivePolicyView';
import { sessionCostLabel } from './costLabel';
import * as vscode from 'vscode';
import { queuedStartNotice, type QueuedStart } from '../session/QueuedStart';
import { createHash, randomUUID } from 'node:crypto';
import type { ChatHistorySink } from '../history/HistoryService';
import { legacyMessageDigest } from '../history/LegacyChatProjectionBridge';
import { ReplySuggestionState, type SuggestionDismissReason, type SuggestionIdentity } from '../suggestions/ReplySuggestionState';
import type { SuggestionBudget, SuggestionOfferSkip, SuggestionOutcome } from '../suggestions/ReplySuggestionService';
import type { SuggestionSourceMessage } from '../suggestions/ReplySuggestionInput';
import { TASK_HISTORY_STYLE, taskHistoryMarkup, taskHistoryScript } from './taskHistoryView';
import {
  appendChatMessage,
  CHAT_HISTORY_LIMIT,
  ChatHistoryAttachment,
  chatHistoryKey,
  chatReplacedAtKey,
  ChatHistoryMessage,
  clampText,
  deserializeChatHistory,
  MAX_AGENT_MESSAGE_CHARS,
  ChatTurnTrigger,
  ChatVerbatim,
  serializeChatHistory,
  TurnDelegationCounts,
} from './chatHistory';
import type { TurnOutcomeReceiptV1 } from '../session/turnOutcomeReceipt';
import { presentPmLiveStrip, samePmLiveStrip, type PmLiveReminderItem, type PmLiveStrip } from '../session/PmLiveStrip';
import type { ResultRef } from '../backend/DelegationResultProjection';
import { verbatimReplyBlocks } from './verbatimReply';
import {
  ChatToolActivity,
  chatToolsKey,
  CHAT_TOOLS_LIMIT,
  deserializeToolActivities,
  humanWaitOf,
  serializeToolActivities,
  toolCardFailureKind,
  toolCardOk,
} from './chatToolHistory';
import {
  ArchivedChat,
  CHAT_ARCHIVE_KEY,
  deserializeArchives,
  makeArchiveId,
  serializeArchives,
} from './chatArchive';
import { summarizeToolUse, type ToolResultFact } from '../backend/toolSummary';
import { hasMarkdownDocumentBody, isDocumentToolCardName } from '../content/document/DocumentTool';
import { markdownDocumentCard } from '../content/document/DocumentWrite';
import { AgentBackendKind, ChatMode, CodexActPermissionProfile, ContextMeterState, type DelegationCompletionState } from '../types';
import { LiveMarkdown, MarkdownBlock, renderMarkdown } from './markdown';
import {
  fileReferenceScope, findFileLink, type ChatFileLinkReference, type FileLinkAction, type FileLinkClickResult,
  type FileNavigationRefusal,
} from './fileLinks';
import type { FileNavigationLocation } from '../host/ExecutionHostFacts';
import { buildTranscriptProjection, copyProjectionValue, sameProjectionValue, orderProjectedRows, windowProjectedRows, patchTranscriptProjection, LiveTranscriptProjection, transcriptRowId, TranscriptCommit } from './transcriptProjection';
import { createTranscriptReducer, encodeTranscript, TranscriptSnapshot, TranscriptSubscription, TranscriptDisposition, TranscriptFrame } from './transcriptProjectionProtocol';
import { WEBVIEW_TRANSCRIPT_RENDERER_SOURCE } from './transcriptRenderer';
import { WEBVIEW_LIVE_BLOCKS_SOURCE } from './liveBlocks';
import {
  DOCUMENT_FILE_EXTENSIONS, PDF_EXPORT_SOURCE_EXTENSIONS, fileActionLocationRefusal, fileNavigationLocationRefusal, isDocumentFile, offersPdfExport, pdfExportPlatform, revealInOsLabel,
} from '../host/fileActions';
import { WEBVIEW_STREAM_PACING_SOURCE } from './streamPacing';
import { ChatTranscriptAgent } from './transcriptPort';
import { TodoItem, parseTodos } from '../backend/Todos';
import { delegatedContextSources, type DelegatedContextSource, type DelegatedContextTurn, type TurnContextManifest } from '../session/TurnContextManifest';
import { csp, esc, escAttr, nonce } from './webviewSecurity';
import {
  ApprovalAttention,
  ApprovalDecisionBroker,
  ApprovalEvent,
  ApprovalQueue,
  ApprovalKind,
  ApprovalSettings,
  ApprovalRequest,
  ParticipantOutcome,
  REQUEST_LIMIT_ACTIONS,
  openRequestLimitCard,
  requestLimitSettlementOfEvent,
} from './approvals';
import {
  requestLimitSettledText,
  type OpenRequestLimitCard,
  type RequestLimitCard,
  type RequestLimitCardSettlement,
} from '../host/RequestLimitPrompt';
import { REQUESTED_SCOPE_NOT_ENFORCED } from '../backend/TaskContract';
import { DELEGATION_PROGRESS_SUMMARY_LIMIT, DELEGATION_STALLED_AFTER_MS, DelegationProgressSummary } from './orchestrationProgress';
import { UserAttachment } from '../types';
import {
  attachmentSizeLabel,
  imageFitsInline,
  isStagedAttachmentReference,
  MAX_INLINE_IMAGE_BYTES,
  userAttachmentFromStagedBytes,
  type UserAttachmentInput,
} from '../attachments';
import { COPY_MAX_BYTES, COPY_MAX_EDGE } from './imageReduction';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_CHUNKS_IN_FLIGHT, AttachmentStaging, combinedSizeWarning, isMemoryError, memoryReason } from './attachmentStaging';
import { STOPPED_BEFORE_SENDING, type UserRequestPreparation } from '../host/userRequestPreparations';
import {
  CHAT_WEBVIEW_OUTBOUND_COMMANDS,
  CHAT_WEBVIEW_PROTOCOL_LIMITS,
  ChatTurnPhase,
  ChatWebviewInboundMessage,
  ChatWebviewOutboundMessage,
  parseChatWebviewInboundMessage,
  type JobOutcomeCardAction,
  type RequestCardFileAction,
} from './chatWebviewProtocol';
import { SessionPresentationModel } from './sessionPresentation';
import { CHAT_DRAFT_LIMITS, type ChatDraftMirror, type DraftBackupResult, type SeededDraft } from './chatDraftMirror';
import type { JobOutcomeViewV1 } from '../observability/JobOutcome';
import {
  anchorEntryId,
  deserializeJobOutcomeAnchors,
  JOB_OUTCOME_ANCHOR_LIMIT,
  mergeJobOutcomeAnchors,
  sameJobOutcomeAnchors,
  type JobOutcomeAnchorEntry,
  type JobOutcomeAnchorV1,
} from '../observability/JobOutcomeAnchor';
import {
  arbitrateAccountabilityAnchors,
  jobOutcomeAccountabilityAnchor,
  requestSummaryAnchor,
} from '../observability/AccountabilityAnchor';
import type { RequestCloseoutRecordV1, RequestSummaryViewV1 } from '../observability/RequestCloseout';
import { REQUEST_CLOSEOUT_RETAINED_LIMIT } from '../observability/RequestCloseoutStore';
import { Checkpoint } from '../backend/Checkpoints';
import { ChangedFileSummary, groupChangedFilesByAgent } from './checkpointSummary';
import { describeNativeSubagent, type TurnPhaseSnapshot, type TurnTiming } from '../session/TurnTiming';
import { APPROVAL_DOCK_HYSTERESIS_PX, shouldInlineApprovalDock } from './approvalDockLayout';
import { codexApprovalGroup } from './approvals';
import { formatLocalInstant } from './localInstant';
import { parseResponseRetry, type ResponseRetry } from '../backend/ResponseRetry';
import { parseTurnInterruption, type TurnInterruptionV1 } from '../backend/TurnInterruption';
import { parseInterruptionDetail, type InterruptionDetail } from '../backend/InterruptionDetail';
import type { LiveTurnReport } from '../session/SessionManager';
import { reportProblemFields, type ReportProblemFields } from './reportProblemDraft';
import { dismissedNoticesKey, DISMISSED_NOTICE_LIMIT, noticeKeyFor, presentNotices, readDismissedNotices, type NoticePresentation } from './chatNoticePresentation';
import type { FirstUseAction, FirstUseView } from '../firstUse/FirstUseController';
import { gatewayResponseGuidance } from '../backend/gatewayErrorGuidance';
import { FIRST_USE_TEXT_LIMIT } from '../firstUse/firstUseRecord';

export { ApprovalAttention, ApprovalEvent, ApprovalKind, ApprovalSettings, ApprovalRequest, ApprovalDecision, ResolvedApprovalDecision } from './approvals';

const CHAT_TRANSIENT_ITEM_LIMIT = 40;
const SIDEBAR_RESTORE_GRACE_MS = 1_000;
export const CHAT_REASONING_LIMIT = CHAT_TRANSIENT_ITEM_LIMIT;
const CHAT_REASONING_KEY_PREFIX = 'roam.chat.reasoning.';
/** v0.9.103 (6.2): the context cards of one chat, kept beside it like its reasoning. */
const CHAT_CONTEXT_MANIFESTS_KEY_PREFIX = 'roam.chat.contextManifests.';
const CHAT_NOTICE_KEYS_PREFIX = 'roam.chat.noticeKeys.';
const CHAT_METADATA_REDIRECT_KEYS_PREFIX = 'roam.chat.metadataRedirectKeys.';
/**
 * v0.9.93: the outcome anchors of one coordinator's chat. Kept beside the transcript, never in it: an anchor is
 * not a message, so nothing that reads the conversation (history, summary, compaction, token counts) can see it.
 */
const CHAT_JOB_OUTCOMES_KEY_PREFIX = 'roam.chat.jobOutcomes.';
/** Where a Job outcome sits after its closing reply: behind the reply and behind a delegation card placed on it. */
const JOB_OUTCOME_SEQ_OFFSET = 0.7;
/**
 * Where a Request summary sits: directly behind the reply that ended its turn, before a delegation card placed on
 * that reply. Such a card belongs to a job that started after the turn had ended, and the summary is not its card.
 */
const REQUEST_SUMMARY_SEQ_OFFSET = 0.3;
/** v0.9.103: the id of a request's one card. */
const REQUEST_CARD_ID_PREFIX = 'request:';
/** v0.9.103: the one entry that holds the cards whose reply the transcript does not show. */
const EARLIER_RESULTS_ID = 'earlier-results';
/** v0.9.103 (6.2): the one line at the top of a chat whose oldest messages were dropped. */
const HISTORY_TRIMMED_ID = 'history-trimmed';
/** v0.9.103 (6.2): set once this chat dropped a message at its window, cleared with the chat. */
const CHAT_HISTORY_TRIMMED_KEY_PREFIX = 'roam.chat.historyTrimmed.';
const TRIMMED_REPLY_LIMIT = REQUEST_CLOSEOUT_RETAINED_LIMIT + JOB_OUTCOME_ANCHOR_LIMIT;
/** v0.9.103: files of a request offered to open on its card. The Changes section lists them all. */
const RESULT_ENTRY_LIMIT = 5;
/** A card that appears this long after its run closed is a restored one, and is not announced. */
const JOB_OUTCOME_ANNOUNCE_WINDOW_MS = 120_000;
/** Notice keys remembered per chat; older ones fall back to the transcript itself for dedupe. */
const CHAT_NOTICE_KEYS_KEPT = 500;
/** Settled request limit cards kept at once, across every conversation. The oldest one goes first. */
const REQUEST_LIMIT_SETTLED_KEPT = 8;
const LIVE_MARKDOWN_FRAME_MS = 16;
/** Live tail past which a frame stops being cheap (see scheduleLiveMarkdownFrame). */
const LIVE_MARKDOWN_HEAVY_TAIL = 16_384;
const LIVE_MARKDOWN_HEAVY_FRAME_MS = 150;

export interface ChatAutonomyMenu {
  selected: 'workspace' | 'review' | 'full-access';
  items: Array<{ mode: 'workspace' | 'review' | 'full-access'; label: string; description: string; refused?: boolean }>;
  limits?: ReadonlyArray<{ name: string; detail: string }>;
}

export interface ChatAgent {
  id: string;
  name: string;
  role: string;
  icon?: string;
  backend?: AgentBackendKind;
  /** Codex's Act-mode permission profile; Plan mode is always displayed as read-only. */
  codexPermissionProfile?: 'read-only' | CodexActPermissionProfile;
  codexPermissionCapReason?: string;
  /** v0.9.100 (the Owner): the input-box Autonomy menu, the only place Autonomy is shown. The host resolves the
   *  selected position and every item's explanation; the renderer never derives authority. */
  autonomyMenu?: ChatAutonomyMenu;
  effectivePolicy?: EffectivePolicyView;
  status?: string;
  pendingStart?: boolean;
  /** False means a message during a turn is queued as a follow-up, never injected mid-turn. */
  canSteer?: boolean;
  /** UI-safe session metadata for the Workbench header; never credentials, URLs, or tool payloads. */
  currentTask?: string;
  routeLabel?: string;
  /** The model the agent requests. */
  model?: string;
  /** v0.9.96: the model the running CLI reported it uses, when it reported one; never filled from `model`. */
  observedModel?: string;
  costUsd?: number;
  turns?: number;
  /** v0.9.108 S2: the session's cost basis, whether a stopped turn was partial, and turns whose usage is unknown. */
  costBasis?: 'billed' | 'api-equivalent' | 'estimated' | 'mixed';
  costPartial?: boolean;
  unknownTurns?: number;
  /** Host-made from the facts above; the header shows it as given. */
  costLabel?: string;
  costTitle?: string;
  /** Human-readable host consent instruction, distinct from an agent/tool failure. */
  consentMessage?: string;
}

export type ChatMemberPolicyDisplay = Pick<ChatAgent,
  'backend' | 'routeLabel' | 'codexPermissionProfile' | 'codexPermissionCapReason' | 'autonomyMenu' | 'effectivePolicy'>;

/** Permission wording for Chat. The cache holds no permission check or executable authority. */
export class ChatMemberPolicyCache {
  private readonly rows = new Map<string, { inputs: readonly unknown[]; display: ChatMemberPolicyDisplay }>();

  read(id: string, inputs: readonly unknown[], project: () => ChatMemberPolicyDisplay): ChatMemberPolicyDisplay {
    const row = this.rows.get(id);
    if (row && row.inputs.length === inputs.length && inputs.every((input, i) => Object.is(input, row.inputs[i]))) {
      return row.display;
    }
    const display = project();
    this.rows.set(id, { inputs, display });
    return display;
  }

  retain(memberIds: ReadonlySet<string>): void {
    for (const id of this.rows.keys()) if (!memberIds.has(id)) this.rows.delete(id);
  }
}

export interface ChatReply {
  from: string;
  fromName: string;
  text: string;
  isError: boolean;
  /** The host is continuing the same request; an empty terminal has no reply to show. */
  continuingAfterError?: true;
  interruption?: TurnInterruptionV1;
  /** Structured host observation; never inferred from reply prose. */
  completionState?: DelegationCompletionState;
  epoch?: number;
  /** Host-observed time, sent alongside rather than appended to the model's text. */
  timing?: TurnTiming;
  /** The origin bus message id of the turn this reply ends. */
  turnId?: string;
  /** Host-counted dispatch receipt for this turn, shown in the reply's footer. */
  delegationReceipt?: TurnDelegationCounts;
  /** Present only when the host itself started this turn. */
  turnTrigger?: ChatTurnTrigger;
  /** Host-published exact content in `text` (v0.9.88 §5.5); it renders verbatim. */
  verbatim?: ChatVerbatim;
  /** v0.9.90: the turn ended with an empty reply; the chat shows this host item once, never a fabricated answer. */
  emptyReply?: { noticeKey: string; text: string };
  /** v0.9.96: a host line beside a provider error that names a too-old CLI; shown once, sends nothing. */
  runtimeNotice?: { noticeKey: string; text: string };
  /** v0.9.91: the turn's outcome receipt, kept on the reply that ends it. Never shown or sent to the webview. */
  turnOutcome?: TurnOutcomeReceiptV1;
  /** v0.9.110: the root request the ending turn worked on, for a reply suggestion's accounting. Host only. */
  requestId?: string;
}

/**
 * v0.9.110: reply suggestions as the chat sees them. The chat decides when an answer may have one and which
 * composer shows it; the port decides whether one is configured and makes the single request.
 */
export interface ChatReplySuggestionPort {
  /** A model is configured. Cheap; sends nothing. */
  enabled(): boolean;
  /** The agent's own turn is running, even before its first visible event. */
  isWriting?(agentId: string): boolean;
  /** A final reply could not make an offer. The reason goes to Settings only. */
  noteSkipped?(reason: SuggestionOfferSkip): void;
  /** Changes whenever the setting changes. */
  settingsRevision(): number;
  /** The physical workspace this window has open, as one stable string; a change of its folders changes it. */
  workspaceId(): string;
  /** Pin the parent budget of the answer when it is offered; released once its suggestion is over or not made. */
  pinBudget(requestId: string): SuggestionBudget;
  suggest(request: { budget: SuggestionBudget; agentId: string; agentName: string; messages: readonly SuggestionSourceMessage[]; signal: AbortSignal }): Promise<SuggestionOutcome>;
}

/** UI-safe reason the shared conversation cannot accept a turn yet. */
export type ChatRepairState = 'no-team' | 'missing-connection' | 'missing-credential';

export interface ChatViewDeps {
  approvalCardsVisible?: (cards: readonly ApprovalRequest[]) => void;
  codexReviewEnabled?: () => boolean;
  pickApprovalReviewer?: () => Promise<void>;
  turnOffCodexReview?: () => Promise<void>;
  delegationAttemptCard?: (item: DelegationProgressSummary['items'][number], viewer: string) => AttemptCard;
  recoverDelegationAttempt?: (coordinatorId: string, handle: string, action: 'continue' | 'retry') => Promise<string | undefined>;
  openDelegationFile?: (coordinatorId: string, handle: string, reference: string) => Promise<void>;
  hasTaskTemporaryFiles?: (handle: string) => boolean;
  openTaskTemporaryFolders?: () => void;
  unavailableDelegationFile?: () => void;
  bindProblemReport?: (fields: ReportProblemFields) => () => void;
  voiceInput?: VoiceInputHost;
  osDictation?: () => ReturnType<typeof osDictationHint>;
  openVoiceSettings?: (connectionId?: string) => void;
  voiceNotice?: (kind: 'information' | 'warning', message: string) => void;
  pmTaskAction?: (coordinatorId: string, ref: string) => Promise<void>;
  readPmReminderResult?: (coordinatorId: string, ref: ResultRef) => Promise<string | undefined>;
  /** The host approval broker shared with native-modal and route approvals; a private one is used when absent. */
  approvalBroker?: ApprovalDecisionBroker;
  /** v0.9.99: where the composer's files wait between Add and Send; a private one when absent. */
  attachmentStaging?: AttachmentStaging;
  /** v0.9.110: reply suggestions; absent, the chat offers none. */
  replySuggestions?: ChatReplySuggestionPort;
  /** The webview's receipt for an attention chime (v0.9.88); logged by the host, never surfaced. */
  onAttentionResult?: (result: { id: string; audioState: string; started: boolean; surface: ChatContainer }) => void;
  /** The application-scoped `unode.attentionSound` setting (v0.9.88); off when absent. */
  attentionSoundEnabled?: () => boolean;
  listAgents: () => ChatAgent[];
  queuedStart?: (agentId: string) => QueuedStart | undefined;
  send: (agentId: string, text: string, mode: ChatMode, attachments?: UserAttachment[], turnEpoch?: number,
    history?: { historyId: string }, origin?: 'typed-send', approvalWording?: string) => void;
  /**
   * v0.9.110 (task history): records every change of a member's conversation in the canonical history. The chat key
   * stays the 50-message window 0.9.109 also reads.
   */
  history?: ChatHistorySink;
  /** Host-owned visible row origin. Never accept it from the page or imported chat. */
  visibleConversation?: (agentId: string) => string | undefined;
  handoffStatus?: (agentId: string) => { text: string; blocked: boolean } | undefined;
  handoffReviewAvailable?: (agentId: string) => boolean;
  handoffAdmissionReason?: (agentId: string) => string | undefined;
  reviewHandoff?: (agentId: string) => Promise<void>;
  /** v0.9.110 H1: the host side of the Workbench's Task history view. */
  taskHistory?: { handle(message: unknown): void };
  /**
   * v0.9.110: what the chat marks on its rows from the task history: the task a Revert can start from (a request, or
   * the message that began it), and when files of this workspace were last put back. Read only; it decides labels and
   * whether a button is shown.
   */
  recoveryMarks?: {
    revertStart(ref: { rootRequestId?: string; messageId?: string }): string | undefined;
    lastRestoreAt(): string | undefined;
  };
  /** v0.9.110: Revert to here / Revert to before this request: the same preview and confirmation as the command. */
  revertToRequest?: (agentId: string, historyId: string) => void;
  /**
   * v0.9.99: count a message as being prepared from the moment its Send was pressed, while the composer still attaches
   * its files. Stop, removal and Clear cancel it as they cancel any message being prepared.
   */
  beginPreparation?: (agentId: string) => UserRequestPreparation;
  /** Host-side audit sink for a composer post that could not begin a turn. */
  onSendRejected?: (event: ComposerSendRejection) => void;
  /** Passive report from a webview when a full-state update unexplainably omits rendered transcript content. */
  onRenderedTranscriptDisappearance?: (event: RenderedTranscriptDisappearance) => void;
  /** v0.9.103 (the clock investigation): the Chat view's own clock as it loads, logged by the host beside its own. */
  /** v0.9.104: returns Windows' bias as just read, which the page that reported corrects its own clock with. */
  onClockReport?: (view: ClockFacts) => void | Promise<number | undefined>;
  onSurfaceInteraction?: () => Promise<void>;
  away?: {
    host: AwaySummaryHost;
    pmId: () => string | undefined;
    projectId: () => string | undefined;
    windowFocused: () => boolean;
    read: (agentId: string) => (Omit<AwaySnapshot, 'pmMessage'> & { lastHumanReplyAt?: string }) | undefined;
    name: (id: string) => string;
    repeat: (agentId: string, receiptId: string) => void;
    dismissExpired: (receiptId: string) => void;
    inspect: (agentId: string, runId: string, continueWork: boolean) => void;
    canContinue: (agentId: string, runId: string) => boolean;
  };
  /** Host-owned count of settled delegation results queued behind a coordinator's active turn. */
  delegationWaitingResults?: (agentId: string) => number;
  /** Steer a running agent (G-001). Routed to the backend's interject(). */
  interject: (agentId: string, text: string, entry?: { messageId: string; ts: string }, mode?: ChatMode, attachments?: UserAttachment[]) => void;
  interrupt: (agentId: string) => void;
  /** Context the selected agent is carrying, including whether its window was measured or assumed. */
  contextMeter?: (agentId: string) => ContextMeterState | undefined;
  /** Compact on the user's instruction. The threshold-driven path is unchanged and still runs. */
  /** Resolves when the compaction has settled, so the transcript can show it running until then. */
  compactContext?: (agentId: string) => Promise<void> | void;
  onSelectAgent?: (agentId: string) => void;
  onReply: (cb: (reply: ChatReply) => void) => () => void;
  /**
   * v0.9.96: the host's saved copy of the Workbench composer's unsent text, so a Workbench that VS Code left without
   * a host can be rebuilt. Without it the Workbench keeps drafts in its page state only, as before.
   */
  draftMirror?: ChatDraftMirror;
  /** True once the window began closing: a panel that goes away then was not closed by the user. */
  shuttingDown?: () => boolean;
  /**
   * v0.9.96: the roster is restored only after the chat views are registered, and VS Code restores a Workbench and
   * the sidebar at once. True means the host calls `rosterLoaded()` once the roster is in, or `rosterNotLoaded()` if
   * it was refused or failed; until a load, no page drops a draft as belonging to a missing agent, and nothing is
   * judged or recovered. Absent means the roster is known.
   */
  waitForRoster?: boolean;
  state: vscode.Memento;
  /** Current approval settings, surfaced in the chat footer selector. */
  getApprovals: () => ApprovalSettings;
  getManagedPolicy?: () => string[];
  /** Persist an approval setting changed from the chat footer selector. */
  setApproval: (kind: ApprovalKind, value: string) => void | Promise<void>;
  setCodexPermissionProfile?: (agentId: string, profile: CodexActPermissionProfile) => void | Promise<void>;
  setAutonomy?: (agentId: string, choice: 'inherit' | 'workspace' | 'review' | 'full-access') => void | Promise<void>;
  onModeChange?: (agentId: string, mode: ChatMode) => void;
  /**
   * Host-owned UI-safe session state. The sidebar and future Workbench must share
   * this model rather than independently caching a transcript or selection.
   */
  presentation?: SessionPresentationModel;
  /** Keeps the package-level Workbench command/menu context in sync with its editor tab. */
  onWorkbenchOpenChange?: (open: boolean) => void;
  onWorkbenchVisible?: (sidebarChatVisible: boolean) => void;
  startFirstView?: () => (() => void) | undefined;
  autoOpenWorkbenchFromSidebar?: () => boolean;
  sidebarVisibilityMemory?: { previous: boolean | undefined; remember(visible: boolean): void };
  /** Identifies a local approval decision without coupling the approval event to VS Code APIs. */
  approverIdentity?: () => string;
  /** Recorded file checkpoints, for the Workbench inspector rail. Host-owned and read-only here:
   *  the rail reports what the crew changed, it does not own the checkpoint store. */
  getCheckpoints?: () => Checkpoint[];
  /** Host-only readiness check for the selected agent. It returns no credential or route detail to the webview. */
  getRepairState?: (agentId: string) => Promise<ChatRepairState | undefined>;
  /** Maps a known repair state to one explicit host-owned setup action. */
  runRepairAction?: (state: ChatRepairState, selectedAgentId: string) => void;
  /**
   * v0.9.106 (first use): the host's first-goal flow. With no agent the Chat shows its goal box instead of the no-team
   * repair card, and the page reports the goal's text and the person's actions here. Absent: the repair card stays.
   */
  firstUse?: {
    view: () => FirstUseView | undefined;
    draft: (text: string) => void;
    action: (action: FirstUseAction, offerId?: string, connectionId?: string, text?: string, roleIndex?: number, model?: string) => void;
    handoverResult: (revision: number, applied: boolean) => void;
  };
  openGatewayRepair?: (connectionId: string, page?: 'add-funds' | 'create-key') => PromiseLike<unknown> | void;
  /** Opens the exact host-resolved agent's editor; the webview never supplies the target. */
  openAgentModelSettings?: (agentId: string) => Promise<void> | void;
  /** Live host-only facts and a notice for an unavailable card action. */
  fileNavigationLocation?: () => FileNavigationLocation;
  warnFileNavigation?: (message: string, reference: string) => void;
  /**
   * Opens a host-recorded read_file target after the host re-applies this agent's read-root boundary. v0.9.102:
   * `stillShown` is asked again when a later Reveal from the notification is clicked.
   */
  openWorkspaceFile?: (agentId: string, filePath: string, stillShown?: () => boolean, action?: FileLinkAction, unavailable?: () => void) => Promise<void> | void;
  /**
   * v0.9.108 (L1): the platform the file actions are offered for: the Reveal button's words and whether Export PDF
   * exists. The running platform when absent.
   */
  platform?: NodeJS.Platform;
  /**
   * v0.9.97: opens a file link of a reply. The provider found the reply and the link again in what it keeps; the
   * host's navigation boundary reads the link again and re-checks the agent's read folders before VS Code opens it.
   */
  openFileReference?: (agentId: string, reference: ChatFileLinkReference, action?: FileLinkAction) => Promise<void> | void;
  /**
   * v0.9.97: a click named nothing this chat can open (another conversation, a trimmed reply, a forged id).
   * v0.9.102: `report` shows the refusal beside the clicked link; it returns false when that surface is gone.
   */
  fileNavigationRefused?: (reason: FileNavigationRefusal, report?: (message: string) => Promise<boolean>) => Promise<void> | void;
  /** v0.9.97: the folders a reply's relative file links are read against, recorded when the reply is written. */
  fileLinkRoots?: (agentId: string) => string[] | undefined;
  /** v0.9.97 (FOPEN-N1): the agent's read ceiling now, recorded with a reply so a link opens only within the scope the agent had when it wrote it. */
  fileLinkCeilings?: (agentId: string) => string[] | undefined;
  /** A host-derived actionable-exception lifecycle fact. The webview never emits this evidence. */
  onOutcomeRepair?: (event: ChatOutcomeRepairEvent) => void;
  /**
   * v0.9.93: the current view of one run's outcome, projected by the host from stored facts. The chat keeps only
   * the anchor: it never stores, derives or edits what the card says. `conflict` asks for the view of an anchor
   * whose copies disagreed. It is the view the evidence report is written from, so the card adds nothing to it.
   */
  jobOutcomeView?: (runId: string, anchor: 'anchored' | 'conflict') => JobOutcomeViewV1 | undefined;
  /** One explicit action on an outcome card, already checked against the actions that card offers. */
  onJobOutcomeAction?: (event: { coordinatorId: string; runId: string; action: JobOutcomeCardAction }) => void;
  /** v0.9.94: the request closeout records of one agent's top-level turns, oldest first. Read only. */
  requestCloseouts?: (agentId: string) => readonly RequestCloseoutRecordV1[];
  /** The Request summary card of one record, projected by the host each time it is asked for. */
  requestSummaryView?: (record: RequestCloseoutRecordV1) => RequestSummaryViewV1 | undefined;
  /** The agent's conversation was cleared, so its records go with it. */
  clearRequestCloseouts?: (agentId: string) => void;
  /**
   * v0.9.99: the agent's conversation was cleared, so its messages still being prepared are not sent. True when one
   * was and no turn of the agent is running: nothing else will end the running state that message's Send began.
   */
  retirePreparing?: (agentId: string) => boolean;
  /** v0.9.100: clearing the conversation also takes back a file-access notice not told yet, and the turn it would have run. */
  forgetFileAccessNotices?: (agentId: string) => void;
}

export interface ComposerSendRejection {
  clause: 'empty' | 'unknown-agent' | 'stopped' | 'unknown-intent' | 'handoff-held' | 'missing-credential' | 'admission-error';
  requestedAgentId: string;
  selectedAgentId: string;
  requestId?: string;
}

/** How the webview names a Request summary card when it reports what it had rendered: this, then the record's id. */
const REQUEST_SUMMARY_OBSERVATION_PREFIX = 'summary:';

/** Observation only: a later full-state push omitted transcript items this webview had rendered. */
export interface RenderedTranscriptDisappearance {
  source: ChatContainer;
  agentId: string;
  /** A normal FIFO trim is measured separately; this bounded log contains only unexplained omissions. */
  cause: 'unexplained';
  /** A received full-state push removed a previously rendered logical item; this is a display defect. */
  classification: 'display-bug';
  previousItemCount: number;
  nextItemCount: number;
  missing: Array<{ id: string; delivery: 'live' | 'committed' }>;
  previousTurnEpoch?: number;
  nextTurnEpoch?: number;
  epochChanged: boolean;
  observedAt: string;
  undeliveredStatePushes: number;
  lastUndeliveredSurface?: string;
}

/** Closed, content-free fact emitted by the chat host when an outcome card is created or invalidated. */
export interface ChatOutcomeRepairEvent {
  outcomeId: string;
  category: 'consent-timeout' | 'delegate-empty';
  state: 'offered' | 'invoked' | 'unavailable';
  agentId: string;
  sessionId: string;
  /** The host correlation captured when the terminal outcome occurred; never sent to a webview. */
  correlationId?: string;
  recordedAt: string;
}

interface ChatViewMessage extends ChatHistoryMessage {
  codexReviewAction?: { id: string; label: 'Turn off' };
  /**
   * v0.9.105: the host's typed fact that this turn was stopped (its outcome's delivery), so the timing line reads
   * "Stopped <time>" instead of "Finished <time>". The outcome itself stays on the host.
   */
  turnStopped?: true;
  /** View preference, never saved with conversation content. */
  notice?: NoticePresentation;
  noticeViewKey?: string;
  kind: 'message';
  blocks?: MarkdownBlock[];
  live?: boolean;
  /** Live-only, never stored in ChatHistoryMessage or used in model/portable context. */
  interruptionDetail?: InterruptionDetail;
  reportActionId?: string;
  gatewayRepair?: { id: string; text: string; label: string };
  /** Render-only: action authority remains in the host, never in saved/imported history. */
  outcomeCard?: Omit<ChatOutcomeRepairCard, 'category'>;
  /** v0.9.110, render-only: the task Revert to here starts from, on the person's message that began it. */
  revertFrom?: string;
}

interface ChatToolViewActivity extends ChatToolActivity {
  notRunReason?: string;
  commandStartedInBackground?: true;
  /** Transient render data. It is derived from the bounded receipt and is never duplicated in workspaceState. */
  detailBlocks?: MarkdownBlock[];
  detailTruncatedChars?: number;
  canOpenFile?: boolean;
  documentFilename?: string;
}

/** v0.9.91: a tool card's start or its typed result, paired by the host's turn-local call id. */
export type ChatToolEvent =
  | { phase: 'use'; callId: string; name: string; input?: unknown; epoch?: number }
  | { phase: 'result'; callId: string; name: string; outcome: ToolResultFact; summary?: string; detail?: string; diff?: string; retainedOutput?: string; humanWaitMs?: number; epoch?: number;
      documentWrite?: import('../content/document/DocumentWrite').DocumentWriteFact };

interface ChatMarker {
  kind: 'marker';
  id: string;
  ts: string;
  seq?: number;
  text: string;
}

interface ChatReasoning {
  kind: 'reasoning';
  id: string;
  ts: string;
  seq?: number;
  text: string;
  blocks?: MarkdownBlock[];
  live?: boolean;
  /**
   * v0.9.94: the turn that showed this reasoning ended with no final reply. The item stays, open and labelled as
   * work that is not a conclusion: what the person saw does not disappear, and it is not presented as an answer.
   */
  nonConclusion?: true;
}

interface ChatDelegationItem extends DelegationProgressSummary {
  kind: 'delegation';
  ts: string;
  seq?: number;
  /** Changes whenever a status/activity event changes card content, so the webview replaces its DOM node. */
  renderKey: string;
  items: Array<DelegationProgressSummary['items'][number] & {
    attemptCard?: AttemptCard; recoveryNotice?: string; recoveryPending?: boolean;
    contextSources?: DelegatedContextSource[];
    contextMissing?: string;
  }>;
}

interface DelegationParts {
  item: DelegationProgressSummary['items'][number];
  itemKey: string;
  contextId?: string;
  manifest?: TurnContextManifest;
  sources?: DelegatedContextSource[];
  contextKey: string;
  attempt?: AttemptCard;
}

interface ChatContextManifestItem {
  kind: 'contextManifest';
  id: string;
  ts: string;
  seq?: number;
  turnEpoch: number;
  manifest: TurnContextManifest;
}

interface ChatSoloSuggestionItem {
  kind: 'soloSuggestion';
  id: string;
  ts: string;
  seq?: number;
  sourceAgentId: string;
  soloAgentId: string;
  text: string;
  mode: ChatMode;
}

/**
 * v0.9.93: one run's outcome card. A host presentation item: it has no role, no text and no author, and exists
 * only in the list a webview renders.
 */
interface ChatJobOutcomeItem extends ChatResultCardParts {
  kind: 'jobOutcome';
  /** `outcome:<runId>`: the same card across updates, reloads and windows. */
  id: string;
  ts: string;
  seq?: number;
  view: JobOutcomeViewV1;
  /** Changes when what the card says changes, so the webview replaces that one node in place. */
  renderKey: string;
}

/**
 * v0.9.94: the Request summary card of one top-level turn. A host presentation item like the Job outcome card:
 * no role, no text, no author. It has the same view shape, so the webview renders both with one function.
 *
 * v0.9.103 (one request, one result): the card of one request. It shows the request's latest report, its record's
 * view, and holds the request's earlier reports in its details.
 */
interface ChatRequestSummaryItem extends ChatResultCardParts {
  kind: 'requestSummary';
  /** `request:<requestId>`: the same card across the request's reports, updates, reloads and windows. */
  id: string;
  /** The record of the report the card shows. */
  recordId: string;
  ts: string;
  seq?: number;
  view: RequestSummaryViewV1;
  /** Changes when what the card says changes, so the webview replaces that one node in place. */
  renderKey: string;
}

/**
 * v0.9.103: an earlier report of a request, in the details of the request's one card: the host's view of that report as
 * it is now. It offers no action; the card's actions belong to the result it shows.
 */
interface ChatResultReport {
  /** The record, or the Job outcome, the report is; `<record id>#<revision>` for an earlier revision of a record. */
  id: string;
  /** Which report of the request it is, from 1. */
  report: number;
  /** v0.9.103: what the report said before a later fact revised it in place, as it was stored then. */
  revised?: true;
  /** When it was recorded, in UTC. */
  recordedAt: string;
  headline: JobOutcomeViewV1['headline'];
  sections: Array<JobOutcomeViewV1['sections'][number] | RequestSummaryViewV1['sections'][number]>;
}

/** v0.9.103: a file the request wrote, offered on its card. The host finds the path again in the record; the webview names only the entry. */
interface ChatResultEntry {
  id: string;
  label: string;
  title: string;
  section: 'Changes';
  openRefusal?: string;
  /** v0.9.108 (L1): the person's other actions for this file, offered by its type and the platform. */
  actions?: ChatResultEntryAction[];
}

/** v0.9.108 (L1): Reveal, or Export PDF, beside a card's file entry. */
interface ChatResultEntryAction {
  id: RequestCardFileAction;
  label: string;
  title: string;
}

/** v0.9.103: what the one card of a request holds besides the view of the report it shows. */
interface ChatResultCardParts {
  /** The request. Absent on the Job outcome of a run that no request record of this conversation names. */
  requestId?: string;
  /** How many reports the request has made, only when more than one. The card shows the latest. */
  reports?: number;
  /** The request's earlier reports, oldest first. */
  earlier?: ChatResultReport[];
  /** Files the request wrote, to open. */
  entries?: ChatResultEntry[];
  /** The one action the card shows as its main one, by id. A card has at most one. */
  primary?: string;
  /** v0.9.110, render-only: the task Revert to before this request starts from. */
  revertFrom?: string;
  /** v0.9.110, render-only: files were put back after this report; its checks describe the files as they were. */
  notVerifiedAfterRestore?: true;
}

/**
 * v0.9.103: the cards whose reply this transcript does not show, together in one entry at its top. Such a card is
 * never put after another reply: here it stays reachable, and says that its reply is not shown and why.
 */
interface ChatEarlierResultsItem {
  kind: 'earlierResults';
  id: typeof EARLIER_RESULTS_ID;
  ts: string;
  /** First, before every item of the transcript. */
  seq: number;
  /** Oldest first. `trimmed`: the reply is older than the messages the chat keeps. `not-shown`: it is not in this chat. */
  cards: Array<(ChatRequestSummaryItem | ChatJobOutcomeItem) & { reply: 'trimmed' | 'not-shown' }>;
  renderKey: string;
}

type ChatTranscriptItem = ChatViewMessage | ChatToolViewActivity | ChatMarker | ChatReasoning | ChatDelegationItem | ChatContextManifestItem | ChatSoloSuggestionItem | ChatJobOutcomeItem | ChatRequestSummaryItem | ChatEarlierResultsItem;

/**
 * v0.9.103 (6.2, the Owner's "One line + tidy top"): the line that says the chat's oldest messages are no longer shown
 * here, and where the rest is. It is first, above the Earlier results entry.
 */
interface ChatHistoryTrimmedItem {
  kind: 'historyTrimmed';
  id: typeof HISTORY_TRIMMED_ID;
  ts: string;
  seq: number;
}

/**
 * A row the page receives. `beforeOldest`: a finished tool, reasoning, delegation, context or other row of work from
 * before the oldest message the chat still keeps. The page does not show it, so the chat starts at its oldest kept
 * message; it is still sent, so its leaving is not taken for a lost row, and it is kept, exported and recorded as before.
 */
type ChatViewRow = (ChatTranscriptItem | ChatHistoryTrimmedItem) & { beforeOldest?: true };

/** A request limit card after it settled. It states one outcome in the host's words and offers no action. */
interface ChatRequestLimitOutcome {
  approvalId: string;
  settlement: RequestLimitCardSettlement;
  title: string;
  detail: string;
}

interface ChatViewState {
  fileLinkActions: { editor: boolean; defaultApp: boolean; reveal?: string; exportPdf: boolean; documents: readonly string[]; pdfSources: readonly string[] };
  queuedStart?: ReturnType<typeof queuedStartNotice> & { busyNote?: string };
  /** Generated per provider instance; a live webview that sees it change knows the extension host restarted. */
  hostInstanceId: string;
  /** v0.9.102: the selected PM's live strip, shown above the message box; absent when it has nothing to show. */
  pmLive?: PmLiveStrip;
  pmTaskActionsEnabled?: true;
  /** v0.9.99: the latest cancellation point of this host; a Send carries the one its composer had observed. */
  stopGeneration: number;
  /**
   * v0.9.99: the bytes this window can safely hold for the files of one message at once. The composer warns when the
   * files attached to the message together exceed it; it never stops a send.
   */
  attachmentMemoryBudget: number;
  /** `unode.attentionSound`: the webview starts its audio on the first key or pointer press only when on. */
  attentionSound: boolean;
  agents: ChatAgent[];
  /** Context the selected agent carries, including the source of the guard's denominator. */
  contextMeter?: ContextMeterState;
  handoffStatus?: string;
  handoffBlocked?: boolean;
  handoffReviewAvailable?: boolean;
  selectedAgentId: string;
  runningAgentIds: string[];
  /** coordinatorId -> async delegations still in flight (PM is idle but work is out). */
  delegatingCounts: Record<string, number>;
  /** coordinatorId -> the delegations still out, so the webview can run a clock against each. */
  delegatingOut: Record<string, { agentName: string; startedAt: string }[]>;
  /** coordinatorId -> settled async results retained until its current turn reaches an idle transition. */
  waitingResultCounts: Record<string, number>;
  mode: ChatMode;
  compact: boolean;
  todos: TodoItem[];
  approvals: ApprovalSettings;
  managedPolicy?: string[];
  pendingApprovals: ApprovalRequest[];
  pendingCodexReviewIds?: string[];
  codexApprovalGroup?: string[];
  /** A bounded approval that expired stays visible as an outcome instead of returning silently to idle. */
  approvalAttention?: ApprovalAttention;
  /** Every timeout is a separate outcome; a second one on the same agent cannot overwrite the first. */
  approvalOutcomes: ApprovalAttention[];
  /** The settled request limit decisions of this conversation: the answer given, or how the wait ended. */
  requestLimitOutcomes: ChatRequestLimitOutcome[];
  /** Host-issued terminal delegation receipts. The renderer receives no task, command, or target id. */
  outcomeRepairs: ChatOutcomeRepairCard[];
  smoothStreaming: boolean;
  turnEpochs: Record<string, number>;
  /**
   * v0.9.110: per member, how many times the person's deletion in Task history took messages out of its view. A push
   * that changes it removes them on purpose; the page does not report those as lost.
   */
  /** Start time of each active turn. Transient: never restored as a fake in-progress turn. */
  turnStartedAt: Record<string, string>;
  /** The host-observed live phase of each running turn. Transient, and never derived in the view. */
  turnPhases: Record<string, ChatTurnPhase>;
  /** UX4 inspector rail. Off by default and only ever rendered in the Workbench container — the
   *  sidebar is already the narrow one, and a rail inside it would take the width twice. */
  inspectorOpen: boolean;
  /** Team edits grouped by owner. Derived from the checkpoint store; this rail owns no second copy. */
  changedFileGroups: ChangedFileGroup[];
  /** A repair card replaces an unusable conversation until its one next action is complete. */
  repair?: ChatRepairState;
  /** Host-owned wording for the visible repair card and its matching announcement. */
  repairCopy?: ChatRepairCopy;
  /** One host-composed accessibility event. Webviews use seq to avoid duplicate or restored speech. */
  announcement?: ChatAnnouncement;
  /** A host-delivered selection is applied once by each live composer and acknowledged back. */
  composerInsertion?: ComposerInsertion;
  /** v0.9.110 H1: raised each time the person opens Task history; the Workbench shows it for a new value. */
  taskHistoryRequest?: number;
  /** v0.9.96: false until the host has loaded the roster; until then no page drops a draft as a missing agent's. */
  rosterReady: boolean;
  /** v0.9.96: the roster was refused or failed to load, so no copy of unsent text is saved until a later start. */
  rosterFailed: boolean;
  /** The workspace draft copy may be unavailable; in that case an empty epoch map is legitimate. */
  draftCopy: 'available' | 'unavailable';
  /** v0.9.96: agentId -> its incarnation. A page drops a draft it made for an earlier agent of that id. */
  draftEpochs: Record<string, number>;
  /** v0.9.96: agents whose incarnation also owns drafts saved before incarnations existed (an earlier UnodeAi). */
  draftAdopts: string[];
  /** v0.9.106: the first-goal view while no agent exists, or an unsent first goal for an agent's message box. */
  firstUse?: FirstUseView;
  firstUseInWorkbench?: true;
}

/** v0.9.96: what a Workbench page learns about the host's saved copy when it starts. Never sent to the sidebar. */
type ChatDock = Pick<ChatViewState, 'pendingApprovals' | 'codexApprovalGroup' | 'approvalAttention' | 'approvalOutcomes' | 'requestLimitOutcomes' | 'outcomeRepairs'>;
type ChatLiveness = Pick<ChatViewState, 'runningAgentIds' | 'delegatingCounts' | 'delegatingOut' | 'waitingResultCounts' | 'queuedStart' | 'turnStartedAt' | 'turnPhases'>;
type ChatProjection = TranscriptSnapshot<ChatViewRow, ChatDock, ChatLiveness, { trimmed: boolean }>;
type ChatProjectionCommit = TranscriptCommit<ChatViewRow, ChatDock, ChatLiveness, { trimmed: boolean }>;
type ChatProjectionCursor = LiveTranscriptProjection<ChatViewRow, ChatDock, ChatLiveness, { trimmed: boolean }>;

interface WorkbenchDraftInit {
  surface: string;
  available: boolean;
  /** Drafts for a new page that has no state of its own. A restored page keeps its own. */
  seed: SeededDraft[];
  notice?: 'restored' | 'nothing-saved';
  draftChars: number;
  surfaceChars: number;
}

interface ChangedFileGroup {
  agentId: string;
  agentName: string;
  files: ChangedFileSummary[];
}

type OutcomeRepairAction =
  | 'configure-agent-model' | 'retry-delegation'
  | 'retry-same-route' | 'switch-route' | 'stop-request'
  /** v0.9.101 (F2): a request's item for one outside target. */
  | 'grant-path-access' | 'decline-path-access'
  /** v0.9.101 (§4.2): that item, after a grant made once its request ended, continues the request once. */
  | 'continue-request';

/** UI-safe projection of a host-owned terminal-outcome recipe. */
interface ChatOutcomeRepairCard {
  outcomeId: string;
  category: 'delegate-empty' | 'first-action-deadline' | 'compaction-deadline' | 'path-access';
  state: 'offered' | 'invoked' | 'unavailable';
  title: string;
  detail: string;
  expandedDetail?: string;
  action?: { kind: OutcomeRepairAction; label: string };
  /** A first-action deadline offers its next steps together, and the person chooses one. */
  actions?: Array<{ kind: OutcomeRepairAction; label: string }>;
}

const firstActionDeadlineDetail = (seconds: number): string =>
  `No output was received from the provider for ${seconds} seconds before it dispatched, closed or replied, so UnodeAi ended the attempt. `
  + 'Nothing was dispatched or changed, and nothing is retried for you. "Retry same route" starts this request '
  + 'again on the same route as a new request; it does not continue the ended attempt.';

interface ChatOutcomeRepairRecord extends ChatOutcomeRepairCard {
  agentId: string;
  sessionId: string;
  correlationId?: string;
  retry: () => Promise<boolean>;
  retryInFlight?: Promise<boolean>;
  declinePathAccess?: () => void;
}

/** The adapter passes this structural host event without exposing TeamTools to the renderer. */
export interface ChatDelegationEmptyOutcome {
  outcomeId: string;
  agentId: string;
  sessionId: string;
  correlationId: string;
  retry: () => Promise<boolean>;
}

/** The host's terminal fact for a coordinator attempt the first-action deadline ended (v0.9.93). */
export interface ChatFirstActionDeadline {
  /** Host-observed budget of the ended response, not elapsed turn duration. Old callers used 60s. */
  silenceBudgetMs?: number;
  deadline?: 'native-compaction';
  compactionPauseMs?: number;
  /** The ended turn. The card's id is derived from it, so one deadline has one card. */
  turnId: string;
  /** The coordinator whose attempt was ended. Its session is stopped. */
  agentId: string;
  /**
   * Submits the original top-level request again, as a new request on the agent's current route. Host-owned and
   * never rendered. Resolves to whether the request was started.
   */
  retry: () => Promise<boolean>;
}

export type ChatContainer = 'sidebar' | 'workbench';
type ChatAnnouncementPoliteness = 'assertive' | 'polite';

interface ChatAnnouncement {
  text: string;
  politeness: ChatAnnouncementPoliteness;
  /** Monotonic while this extension host lives; equal wording must still announce on a new event. */
  seq: number;
}

interface ComposerInsertion {
  agentId: string;
  text: string;
  revision: number;
}

interface ChatRepairCopy {
  title: string;
  detail: string;
  action: string;
  actionTitle?: string;
}

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = 'unode.chat';
  public static readonly workbenchViewType = 'unode.workbench';

  /**
   * The sidebar and editor tab deliberately share this provider and its host-owned presentation model.
   * They are two containers for one renderer, not two chat implementations.
   */
  private sidebarView?: vscode.WebviewView;
  private workbenchPanel?: vscode.WebviewPanel;
  private queuedStartBusyTarget?: { queuedAgentId: string; targetId: string };
  /** The text editor that handed focus to the Workbench composer, when there is one to return to. */
  private previousTextEditor?: { uri: vscode.Uri; viewColumn?: vscode.ViewColumn };
  private readonly replyDisposer: () => void;
  private readonly presentation: SessionPresentationModel;
  private liveMessages = new Map<string, ChatHistoryMessage>();
  private responseRetries = new Map<string, { epoch: number; attempt: number }>();
  /**
   * v0.9.103: the texts of the running turn's held segments, already committed to the kept chat. The turn's final reply
   * begins with them (joined by blank lines), and that part is not shown again.
   */
  private heldSegments = new Map<string, { epoch: number; texts: string[] }>();
  private interruptionDetails = new Map<string, { agentId: string; epoch: number; detail: InterruptionDetail }>();
  private readonly reportActions = new Map<string, Map<string, { turnId: string; epoch: number; id: string; open: () => void }>>();
  private readonly gatewayRepairs = new Map<string, { agentId: string; turnId: string; epoch: number; action: NonNullable<ChatViewMessage['gatewayRepair']>; open: () => void }>();
  private liveMessageMarkdown = new Map<string, LiveMarkdown>();
  private liveMessageTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // F-live-analysis: the agent's in-flight reasoning ("Analysis") for the current turn, plus finalized
  // reasoning blocks persisted with the chat stream so segmented turns survive reload.
  private liveReasoning = new Map<string, { id: string; text: string; ts: string; seq?: number }>();
  private liveReasoningMarkdown = new Map<string, LiveMarkdown>();
  private liveReasoningTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reasoningItems = new Map<string, ChatReasoning[]>();
  private toolActivities = new Map<string, ChatToolActivity[]>();
  private nextSeqs = new Map<string, number>();
  private initializedSeqs = new Set<string>();
  /** v0.9.103 (6.2): whether each chat dropped a message at its window; read from the chat's own record once. */
  private trimmedHistories = new Map<string, boolean>();
  private stableSeqs = new Map<string, number>();
  private readonly projections = new Map<string, ChatProjectionCursor>();
  private readonly generations = new Map<string, number>();
  private awayFocus?: { source: ChatContainer; page: string };
  private awayReplay?: AwayReceipt;
  private awayDetails?: { projectId: string; runs: ReadonlySet<string>; requests: ReadonlySet<string>; expired: ReadonlySet<string> };
  private readonly metadataRedirectKeys = new Map<string, { conversation?: string; keys: Set<string> }>();
  private readonly projectionPages = new Map<ChatContainer, TranscriptSubscription & { revision: number }>();
  private projectionToken = 0;
  private projectionSelection = 0;
  private projectionAgent = "";
  private readonly projectionDispositions = new Map<string, Map<string, TranscriptDisposition>>();
  // Exact observed result identities of deleted requests, including cards that temporarily reappear in Earlier results.
  private readonly deletedRequestRows = new Map<string, Set<string>>();
  private delegations: DelegationProgressSummary[] = [];
  /** v0.9.102 (the PM live strip): each PM's strip as last published. */
  private pmLive = new Map<string, PmLiveStrip>();
  private readonly pmActionsInFlight = new Set<string>();
  // C3: the agent's live checklist (latest update_todos snapshot per agent; transient, not persisted).
  private todos = new Map<string, TodoItem[]>();
  private compactionMarkers = new Map<string, ChatMarker[]>();
  /** agentId -> id of the "compacting…" marker currently shown, so it can be removed when it settles. */
  private pendingCompactions = new Map<string, string>();
  /** State pushes the webview never received. Counted, not retried — see postToWebview. */
  private undeliveredStatePushes = 0;
  private lastUndeliveredSurface?: string;
  /** Bounded passive diagnostics; this is never a second transcript or a recovery queue. */
  private renderedTranscriptDisappearances: RenderedTranscriptDisappearance[] = [];
  /** Routine FIFO trims are classified and counted, but never allowed to evict an unexplained observation. */
  private renderedTranscriptWindowTrimObservations = 0;
  /** Rejected transport shapes are observable diagnostics; parsing never grants authority. */
  private rejectedWebviewMessages = 0;
  /** Per-turn context records are host-authored; they are never reconstructed from rendered prompt text. */
  private contextManifests = new Map<string, ChatContextManifestItem[]>();
  /** Unsent routing advice. It never owns a delegation and only acts on an explicit user handoff. */
  private soloSuggestions = new Map<string, ChatSoloSuggestionItem>();
  /** coordinatorId -> the outcome anchors of its chat. The only thing kept of a card. */
  private jobOutcomeAnchors = new Map<string, JobOutcomeAnchorEntry[]>();
  /** Projected views, kept until the host says the facts behind them may have changed. Never persisted. */
  /** v0.9.94: the Request summary cards last shown, by agent and record id, to tell a changed card from the same one. */
  /** The cards as last projected, by agent and record id. A new revision, or a refresh, projects a card again. */
  /** v0.9.94: the reasoning items the running turn has shown so far, so a turn without a reply can label them. */
  private turnReasoningIds = new Map<string, string[]>();
  private modes = new Map<string, ChatMode>();
  private runningAgentIds = new Set<string>();
  /**
   * v0.9.99: Sends waiting in a composer for their files, by view and intent. One entry is one message the person sent;
   * its eventual send completes it once, and an intent without an entry is never begun afresh.
   */
  private readonly waitingSends = new Map<string, { source: string; agentId: string; preparation?: UserRequestPreparation }>();
  // Keep completed identities for this host's lifetime: deleting a pending row must not make a replay a new click.
  // Each page uses fresh click IDs; separate chat surfaces have separate namespaces. No timeout re-admits old IDs.
  private readonly endedSendIntents = new Set<string>();
  private readonly seenSendRequests = new Set<string>();
  /**
   * v0.9.99: cancellation points. A Stop of the person, a cleared conversation and a removed agent each take the next
   * generation, recorded per agent (Stop All for all of them). A Send whose composer had not yet observed a point that
   * applies to its agent when Send was pressed is not admitted, however late its click or its files reach the host.
   * Not having observed the point does not prove the click came first: when the two cross, the cancellation wins and the
   * message stays in the composer.
   */
  private stopGeneration = 0;
  private sendAdmission?: Promise<void>;
  private allCancelledAt: CancellationPoint = { generation: 0, kind: 'stop' };
  private readonly agentCancelledAt = new Map<string, CancellationPoint>();
  private turnEpochs = new Map<string, number>();
  /** v0.9.110: deliberate removals from each member's view (Task history deletion), for the page's integrity check. */
  // Kept only while an agent is genuinely running. The webview owns the ticking clock; the host sends
  // this single timestamp as evidence of when the current turn began.
  private turnStartedAt = new Map<string, string>();
  private turnPhases = new Map<string, ChatTurnPhase>();
  private agentIds = new Set<string>();
  private dismissedNotices = new Map<string, string[]>();
  private compact = false;
  /** UX4 rail. Starts closed: the Workbench must be useful without it, so it opts in, never out. */
  private inspectorOpen = false;
  /** Last host-readiness result. No secret name, key, endpoint, or route id reaches webview state. */
  private repairState: ChatRepairState | undefined;
  private repairStateAgentId = '';
  private repairStateRefreshInFlight = false;
  private repairStateRefreshPending = false;
  /** The first resolved repair is initial UI, never an announcement. Later replacements are polite. */
  private repairAnnouncementInitialized = false;
  private lastRepairForAnnouncement: ChatRepairState | undefined;
  /** Accessibility events are shared host state, not inferred independently by each webview. */
  private announcementSeq = 0;
  private announcement?: ChatAnnouncement;
  private composerInsertionSeq = 0;
  private taskHistoryRequest = 0;
  private composerInsertion?: ComposerInsertion & { container?: ChatContainer };
  /** At most one visible document receives each event; see announcementTarget(). */
  private focusedContainer?: ChatContainer;
  private readonly documentHidden = new Map<ChatContainer, string>();
  /** Subscriptions bound to concrete containers, never to shared session state. */
  private sidebarDisposables: vscode.Disposable[] = [];
  private workbenchDisposables: vscode.Disposable[] = [];
  private approvalListeners = new Set<(event: ApprovalEvent) => void>();
  /** approval id -> timeout outcome. This is deliberately not keyed by agent. */
  private approvalOutcomes = new Map<string, ApprovalAttention & { agentId: string; sessionId: string }>();
  /**
   * Request limit cards by approval id, open and settled, with the conversation each belongs to. They are
   * decisions about a running request, not permissions: the approval outcome and repair paths never see them.
   */
  private requestLimitCards = new Map<string, { agentId?: string; sessionId: string; settlement?: RequestLimitCardSettlement }>();
  /** Set by dispose. A disposed view opens no request limit card, so the decision is not left waiting on it. */
  private disposed = false;
  /** Opaque terminal-delegation receipt id -> host-owned rerun closure and UI-safe projection. */
  private outcomeRepairs = new Map<string, ChatOutcomeRepairRecord>();
  /** User-initiated navigation may scroll to a card, but never focuses its allow button. */
  private approvalToReveal?: string;
  // In-panel approval cards. The host approval broker settles them; this view renders and forwards clicks.
  private readonly approvals: ApprovalQueue;
  /** F7-13: identifies this host instance to its webviews, so a send it never received is not left pending. */
  private readonly hostInstanceId = randomUUID();
  /** v0.9.110: the one reply suggestion this chat may offer, and the answer each offer was made for. */
  private readonly suggestionState = new ReplySuggestionState(() => randomUUID());
  private suggestionOffer?: { offerId: string; budget: SuggestionBudget; agentId: string; agentName: string; turnId: string; postWhenVisible?: () => void };
  /** v0.9.110: what waits for the held posts: an offer is shown only after the state that ends the turn. */
  private afterHeldPosts: Array<() => void> = [];
  /** v0.9.96: the live Workbench page's generation. Its draft and send messages carry it; any other is stale. */
  private workbenchSurface?: string;
  /** v0.9.96: decides whether an explicit open first meets a Workbench tab this host never received. */
  private workbenchRecovery?: { interceptOpen(): boolean; changed(): void };
  /** v0.9.96: whether the live Workbench page is one VS Code restored, whose own state is the newest. */
  private workbenchSurfaceRestored = false;
  /** v0.9.96: false while the host is still restoring the roster (see `waitForRoster`). */
  private rosterKnown: boolean;
  /** v0.9.96: the live page's start report, kept until the roster is known. */
  private pendingDraftSync?: Extract<ChatWebviewInboundMessage, { command: 'draftSync' }>;
  /** v0.9.96: the roster was refused or failed to load. Nothing is forgotten, and the gate stays closed until a later start. */
  private rosterFailed = false;

  /** v0.9.99: the files each chat view handed over in pieces, held on disk until a send names them. */
  private readonly attachmentStaging: AttachmentStaging;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly deps: ChatViewDeps
  ) {
    this.attachmentStaging = deps.attachmentStaging ?? new AttachmentStaging();
    this.approvals = new ApprovalQueue(
      () => this.postState('now'),
      (event) => this.handleApprovalEvent(event),
      deps.approvalBroker,
    );
    this.presentation = deps.presentation ?? new SessionPresentationModel();
    this.rosterKnown = deps.waitForRoster !== true;
    this.replyDisposer = this.deps.onReply((reply) => this.onReply(reply));
  }

  private readonly lastVoiceAttemptIds = new Map<ChatContainer, number>();
  private readonly voiceAttempts = new Map<ChatContainer, { id: number; sessionId?: string; current(): boolean; clearPreview(): void }>();
  private readonly voiceGenerations = new Map<ChatContainer, string>();

  private voiceVisible(source: ChatContainer): boolean {
    return source === 'sidebar' ? this.sidebarView?.visible === true : this.workbenchPanel?.visible === true;
  }

  refreshVoiceAvailability(excludeGeneration?: string, surface?: ChatContainer): void {
    if (!this.deps.voiceInput) return;
    for (const [source, generation] of this.voiceGenerations) {
      if ((!surface || source === surface) && generation !== excludeGeneration && this.voiceVisible(source)) {
        void this.voiceAvailability(source, generation);
      }
    }
  }

  private readonly voiceAvailabilityRevisions = new Map<ChatContainer, number>();

  private async voiceAvailability(source: ChatContainer, generation: string): Promise<void> {
    const revision = (this.voiceAvailabilityRevisions.get(source) ?? 0) + 1;
    this.voiceAvailabilityRevisions.set(source, revision);
    const agentId = this.selectedAgentId;
    const result = await this.deps.voiceInput?.availability(this.rosterKnown ? agentId : '')
      .catch(() => ({ reason: 'Voice input is unavailable.' })) ?? { reason: VOICE_UNSUPPORTED };
    if (this.voiceAvailabilityRevisions.get(source) === revision && this.voiceGenerations.get(source) === generation && this.voiceVisible(source) && agentId === this.selectedAgentId) {
      this.postToContainer(source, { command: 'voiceAvailability', generation, revision, agentId, ...result });
    }
  }

  private cancelVoiceSurface(source: ChatContainer): void {
    this.endVoiceAttempt(source);
    const generation = this.voiceGenerations.get(source);
    if (generation) this.deps.voiceInput?.cancel(generation);
  }

  private endVoiceAttempt(source: ChatContainer): void {
    this.voiceAttempts.get(source)?.clearPreview();
    this.voiceAttempts.delete(source);
  }

  private endVoiceAttempts(): void {
    for (const source of this.voiceAttempts.keys()) this.endVoiceAttempt(source);
  }

  private get selectedAgentId(): string {
    return this.presentation.selectedAgentId;
  }

  private set selectedAgentId(agentId: string) {
    const previous = this.presentation.selectedAgentId;
    this.presentation.selectAgent(agentId);
    if (agentId !== previous) this.deps.away?.host.leave();
    // v0.9.110: every way the shown member changes (the page's menu, a host command, the roster, a removal, an import)
    // ends a suggestion offered or made for another member. Coming back later does not bring it back.
    if (agentId !== previous) { this.endVoiceAttempts(); this.deps.voiceInput?.cancel(); this.refreshVoiceAvailability(); }
    if (agentId !== previous) this.endReplySuggestionFor('switch', (live) => live !== agentId);
  }

  private sidebarStartupFinishedAt?: number;
  private sidebarHiddenSinceStartup = false;
  private readonly visibleSidebarViews = new Set<'chat' | 'team' | 'activity'>();

  finishSidebarStartup(): void {
    this.sidebarStartupFinishedAt = performance.now();
  }

  sidebarVisibilityChanged(view: 'chat' | 'team' | 'activity', visible: boolean, disposed = false): void {
    const wasVisible = this.visibleSidebarViews.size > 0;
    if (visible) this.visibleSidebarViews.add(view);
    else this.visibleSidebarViews.delete(view);
    const isVisible = this.visibleSidebarViews.size > 0;
    if (wasVisible === isVisible) return;
    const memory = this.deps.sidebarVisibilityMemory;
    // Disposal can arrive during window teardown. Only remember visibility changes in the live layout.
    if (!disposed) memory?.remember(isVisible);
    if (!isVisible) {
      this.sidebarHiddenSinceStartup = true;
      return;
    }
    if (this.sidebarStartupFinishedAt === undefined || this.workbenchPanel) return;
    // A saved visible sidebar may resolve in a later host message, even long after activation.
    // With no saved state, the first second after activation covers the usual initial view delivery.
    const restoring = !this.sidebarHiddenSinceStartup && (memory?.previous === true
      || (memory?.previous === undefined && performance.now() - this.sidebarStartupFinishedAt < SIDEBAR_RESTORE_GRACE_MS));
    if (!restoring && this.deps.autoOpenWorkbenchFromSidebar?.()) this.openWorkbench(false);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    // VS Code may resolve a new view after the old one is hidden/disposed. Session state belongs to the
    // shared presentation model, but event listeners belong to one concrete view and must not accumulate.
    this.disposeSidebarView();
    this.sidebarView = webviewView;
    const boot = () => {
      const finishFirstView = this.deps.startFirstView?.();
      webviewView.webview.html = this.getHtml(webviewView.webview, 'sidebar');
      finishFirstView?.();
    };
    let wasVisible = webviewView.visible;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    webviewView.webview.onDidReceiveMessage((msg) => this.onMessage(msg, 'sidebar'), null, this.sidebarDisposables);
    // Re-sync whenever the view becomes visible: a refresh posted while the chat was hidden/collapsed
    // may not reach the webview, which could leave a stale agent list (e.g. showing a removed agent
    // while the Team panel shows the current roster). Re-syncing on show keeps the two in lockstep.
    webviewView.onDidChangeVisibility(() => {
      if (wasVisible !== webviewView.visible) this.documentHidden.delete('sidebar');
      wasVisible = webviewView.visible;
      if (!webviewView.visible) this.clearAwayFocus('sidebar');
      if (!webviewView.visible && !this.workbenchPanel?.visible) this.noteAwayDeparture();
      this.sidebarVisibilityChanged('chat', webviewView.visible);
      if (!webviewView.visible) {
        this.cancelVoiceSurface("sidebar");
        this.pausePostsIfHidden();
      }
      if (webviewView.visible) {
        const page = this.projectionPages.get('sidebar');
        if (page) {
          page.revision = -1;
          this.refresh('now');
        } else {
          boot();
          void this.refreshRepairState();
        }
        this.refreshVoiceAvailability(undefined, 'sidebar');
      } else if (this.focusedContainer === 'sidebar') {
        this.focusedContainer = undefined;
      }
    }, null, this.sidebarDisposables);
    webviewView.onDidDispose?.(() => {
      if (this.sidebarView === webviewView) {
        this.sidebarVisibilityChanged('chat', false, true);
        this.disposeSidebarView(wasVisible);
      }
    }, null, this.sidebarDisposables);
    if (webviewView.visible !== false) boot();
    // VS Code may resolve a sidebar for the first time on a reveal after startup.
    this.sidebarVisibilityChanged('chat', webviewView.visible);
    void this.refreshRepairState();
  }

  /**
   * v0.9.103 (the Owner's field test of c51e3bb3): focus back to the chat a person's click came from, after a VS Code
   * picker that click opened has closed. Only that chat, and only while it is still shown: a closed or hidden one is
   * not opened or brought forward for it.
   */
  private takeFocusBack(source: ChatContainer | undefined): void {
    if (source === 'workbench') {
      const panel = this.workbenchPanel;
      if (panel?.visible) panel.reveal(panel.viewColumn, false);
    } else if (source === 'sidebar') {
      const view = this.sidebarView;
      if (view?.visible) view.show(false);
    }
  }

  /** Create or reveal the single Workbench editor tab. Only user-initiated callers pass false. */
  openWorkbench(preserveFocus = false): void {
    const existing = this.workbenchPanel;
    if (existing) {
      existing.reveal(existing.viewColumn, preserveFocus);
      if (existing.visible) this.deps.onWorkbenchVisible?.(this.sidebarView?.visible === true);
      this.postState('now');
      return;
    }
    // A shown Workbench tab this host never received is the old page left by an extension host restart. Recovery
    // asks the user first, instead of opening a second Workbench beside a page that still looks live.
    if (this.workbenchRecovery?.interceptOpen()) return;
    this.createWorkbenchPanel(vscode.ViewColumn.Active, false, preserveFocus);
  }

  /** v0.9.96: recovery replaces a Workbench tab this host never received with a new one in the same group. */
  openRecoveredWorkbench(viewColumn: number): void {
    if (this.disposed || this.workbenchPanel) return;
    // The agent the user last chose comes back with the composer, if it still exists. It is a preference only.
    const preferred = this.deps.draftMirror?.selectedAgentId();
    if (preferred && this.deps.listAgents().some((agent) => agent.id === preferred)) this.syncAgents(preferred);
    this.createWorkbenchPanel(viewColumn, true);
  }

  private createWorkbenchPanel(viewColumn: vscode.ViewColumn, rebuilt: boolean, preserveFocus = false): void {
    const panel = vscode.window.createWebviewPanel(
      ChatViewProvider.workbenchViewType,
      'UnodeAi Workbench',
      // v0.9.106: the fresh-install first use opens the Workbench without taking the focus from the person.
      preserveFocus ? { viewColumn, preserveFocus: true } : viewColumn,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.extensionUri] },
    );
    this.attachWorkbenchPanel(panel, { fresh: true, rebuilt });
  }

  /** v0.9.96: where the Workbench attached to this host is, for telling it from a tab this host never received. */
  liveWorkbenchPlacement(): { viewColumn: number | undefined; visible: boolean } | undefined {
    const panel = this.workbenchPanel;
    return panel ? { viewColumn: panel.viewColumn, visible: panel.visible } : undefined;
  }

  /** v0.9.96: whether a rebuilt Workbench would restore unsent text from the host's saved copy. */
  hasSavedWorkbenchDrafts(): boolean {
    return this.deps.draftMirror?.hasDrafts(new Set(this.deps.listAgents().map((agent) => agent.id))) ?? false;
  }

  setWorkbenchRecovery(recovery: { interceptOpen(): boolean; changed(): void } | undefined): void {
    this.workbenchRecovery = recovery;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** v0.9.96: whether the roster is known, so that a missing agent really is missing. */
  isRosterLoaded(): boolean {
    return this.rosterKnown;
  }

  /**
   * v0.9.96: the host restored the roster. The draft copy forgets agents that are not in it and gives the others an
   * incarnation, a start report that waited is taken now, both pages learn the roster, and recovery may judge tabs.
   */
  rosterLoaded(): void {
    if (this.rosterKnown || this.rosterFailed || this.disposed) return;
    this.rosterKnown = true;
    // v0.9.96: after a reload, the agent last chosen comes back, as after Reopen Workbench. Every choice of an existing
    // agent is saved as it is made, also one made before the roster loaded, so the saved one is the latest. A
    // preference only: an agent that no longer exists is never selected.
    const live = new Set(this.syncAgents(this.deps.draftMirror?.selectedAgentId()).map((agent) => agent.id));
    this.deps.draftMirror?.rosterLoaded(live);
    const waiting = this.pendingDraftSync;
    this.pendingDraftSync = undefined;
    if (waiting) this.onDraftMessage(waiting, 'workbench');
    this.postState('now');
    this.workbenchRecovery?.changed();
  }

  /**
   * v0.9.96: the roster was refused (a route the host would not start) or failed to load. Its agents are not
   * removed, so nothing is forgotten: page drafts, the saved copy and its incarnations stay as they are. Recovery
   * stays off, and the pages say that no copy is saved, until a later start loads the roster. Agents created in the
   * meantime do not open the gate, because a roster that was not loaded cannot tell which agents are gone.
   */
  rosterNotLoaded(): void {
    if (this.rosterKnown || this.rosterFailed || this.disposed) return;
    this.rosterFailed = true;
    this.pendingDraftSync = undefined;
    this.postState('now');
  }

  /** Native tab disposal remains the close path; this command merely invokes that native action. */
  closeWorkbench(): void {
    this.workbenchPanel?.dispose();
  }

  /** Used by the panel serializer after VS Code restores an existing editor tab. */
  restoreWorkbench(panel: vscode.WebviewPanel, savedState?: unknown): void {
    if (this.disposed) return;
    if (this.workbenchPanel && this.workbenchPanel !== panel) {
      // Never replace the Workbench this host already has. The restored tab is an older copy of the page: it shows
      // the unsent text its own state saved, for copying, and runs nothing.
      this.showOlderWorkbenchCopy(panel, savedState);
      return;
    }
    this.attachWorkbenchPanel(panel, { fresh: false, rebuilt: false });
  }

  private showOlderWorkbenchCopy(panel: vscode.WebviewPanel, savedState: unknown): void {
    panel.title = 'UnodeAi Workbench (older copy)';
    panel.webview.options = { enableScripts: false, localResourceRoots: [] };
    const names = new Map(this.deps.listAgents().map((agent) => [agent.id, agent.name] as const));
    panel.webview.html = olderWorkbenchCopyHtml(panel.webview, olderCopyDrafts(savedState), names);
  }

  /** The one approved focus toggle: editor/Workbench surface <-> its composer. */
  toggleWorkbenchComposerFocus(): void {
    const activeEditor = vscode.window.activeTextEditor;
    if (activeEditor) {
      this.previousTextEditor = { uri: activeEditor.document.uri, viewColumn: activeEditor.viewColumn };
    }
    if (!this.workbenchPanel || !this.workbenchPanel.visible) {
      this.openWorkbench(false);
    }
    this.postToWebview(this.workbenchPanel?.webview, { command: 'toggleComposerFocus' }, 'workbench');
  }

  private attachWorkbenchPanel(panel: vscode.WebviewPanel, origin: { fresh: boolean; rebuilt: boolean }): void {
    if (this.workbenchPanel && this.workbenchPanel !== panel) {
      this.disposeWorkbenchPanel();
    }
    this.workbenchPanel = panel;
    let wasVisible = panel.visible;
    // Each page of this panel is one generation: a message from an earlier page can never change the saved copy.
    const surface = this.deps.draftMirror?.beginSurface();
    const boot = () => {
      const finishFirstView = this.deps.startFirstView?.();
      panel.webview.html = this.getHtml(panel.webview, 'workbench', this.workbenchDraftInit(surface, origin));
      finishFirstView?.();
    };
    this.workbenchSurface = surface;
    this.workbenchSurfaceRestored = !origin.fresh;
    this.pendingDraftSync = undefined;
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg, 'workbench'), null, this.workbenchDisposables);
    panel.onDidChangeViewState(() => {
      if (wasVisible !== panel.visible) this.documentHidden.delete('workbench');
      wasVisible = panel.visible;
      if (!panel.visible) this.clearAwayFocus('workbench');
      if (!panel.visible && !this.sidebarView?.visible) this.noteAwayDeparture();
      if (!panel.visible) {
        this.cancelVoiceSurface("workbench");
        this.pausePostsIfHidden();
      }
      if (panel.visible) {
        this.deps.onWorkbenchVisible?.(this.sidebarView?.visible === true);
        const page = this.projectionPages.get('workbench');
        if (page) {
          page.revision = -1;
          this.refresh('now');
        } else {
          boot();
          void this.refreshRepairState();
        }
        this.refreshVoiceAvailability(undefined, 'workbench');
      } else {
        if (this.focusedContainer === 'workbench') this.focusedContainer = undefined;
        this.refreshSidebarSetup();
      }
      this.workbenchRecovery?.changed();
    }, null, this.workbenchDisposables);
    panel.onDidDispose(() => {
      if (this.workbenchPanel === panel) {
        // Closing the Workbench discards its unsent text, as it always did. A window that closes or reloads is not
        // that: VS Code keeps the page then, and so does the saved copy.
        if (!this.deps.shuttingDown?.()) this.deps.draftMirror?.clearDrafts();
        this.disposeWorkbenchPanel(wasVisible);
      }
    }, null, this.workbenchDisposables);
    if (panel.visible !== false) boot();
    this.deps.onWorkbenchOpenChange?.(true);
    if (panel.visible) {
      this.deps.onWorkbenchVisible?.(this.sidebarView?.visible === true);
      this.refreshSidebarSetup();
    }
    void this.refreshRepairState();
    this.workbenchRecovery?.changed();
  }

  private workbenchDraftInit(surface: string | undefined, origin: { fresh: boolean; rebuilt: boolean }): WorkbenchDraftInit | undefined {
    const mirror = this.deps.draftMirror;
    if (!mirror || !surface) return undefined;
    // Before the roster is known no agent can be told apart from a missing one, so nothing is seeded then.
    const seed = origin.fresh && this.rosterKnown ? mirror.seed(new Set(this.deps.listAgents().map((agent) => agent.id))) : [];
    return {
      surface,
      available: mirror.available(),
      seed,
      ...(seed.length > 0 ? { notice: 'restored' as const } : origin.rebuilt ? { notice: 'nothing-saved' as const } : {}),
      draftChars: CHAT_DRAFT_LIMITS.draftChars,
      surfaceChars: CHAT_DRAFT_LIMITS.surfaceChars,
    };
  }

  private disposeSidebarView(wasVisible = this.sidebarView?.visible): void {
    this.clearAwayFocus('sidebar');
    this.projectionPages.delete('sidebar');
    this.documentHidden.delete('sidebar');
    this.cancelVoiceSurface("sidebar");
    this.voiceGenerations.delete("sidebar");
    this.sidebarDisposables.forEach((disposable) => disposable.dispose());
    this.sidebarDisposables = [];
    // v0.9.99: the page that held these files is gone, and so are its unsent files and the Sends that waited for them.
    this.attachmentStaging.discardScope('sidebar');
    this.endWaitingSends('sidebar');
    this.endReplySuggestion('disposed', { view: 'sidebar' });
    if (this.focusedContainer === 'sidebar') {
      this.focusedContainer = undefined;
    }
    this.sidebarView = undefined;
    this.pausePostsIfHidden();
    if (wasVisible && !this.workbenchPanel?.visible) this.noteAwayDeparture();
  }

  private disposeWorkbenchPanel(wasVisible = this.workbenchPanel?.visible): void {
    this.clearAwayFocus('workbench');
    this.projectionPages.delete('workbench');
    this.documentHidden.delete('workbench');
    this.cancelVoiceSurface("workbench");
    this.voiceGenerations.delete("workbench");
    this.workbenchDisposables.forEach((disposable) => disposable.dispose());
    this.workbenchDisposables = [];
    this.attachmentStaging.discardScope('workbench');
    this.endWaitingSends('workbench');
    this.endReplySuggestion('disposed', { view: 'workbench' });
    if (this.focusedContainer === 'workbench') {
      this.focusedContainer = undefined;
    }
    if (this.workbenchSurface) this.deps.draftMirror?.endSurface(this.workbenchSurface);
    this.workbenchSurface = undefined;
    this.workbenchPanel = undefined;
    this.pausePostsIfHidden();
    if (wasVisible && !this.sidebarView?.visible) this.noteAwayDeparture();
    this.deps.onWorkbenchOpenChange?.(false);
    this.refreshSidebarSetup();
    this.workbenchRecovery?.changed();
  }

  private refreshSidebarSetup(): void {
    if (!this.disposed && this.sidebarView?.visible && this.deps.firstUse?.view()?.active) this.postState('now');
  }

  private postToVisible(message: ChatWebviewOutboundMessage): void {
    if (this.sidebarView?.visible) {
      this.postToWebview(this.sidebarView.webview, message, 'sidebar');
    }
    if (this.workbenchPanel?.visible) {
      this.postToWebview(this.workbenchPanel.webview, message, 'workbench');
    }
  }

  /** Reply only to the composer that posted a turn. A hidden/stale sibling must never clear its draft. */
  private postToContainer(source: ChatContainer | undefined, message: ChatWebviewOutboundMessage): void {
    if (source === 'sidebar') {
      this.postToWebview(this.sidebarView?.webview, message, 'sidebar');
    } else if (source === 'workbench') {
      this.postToWebview(this.workbenchPanel?.webview, message, 'workbench');
    }
  }

  /**
   * One accessibility event belongs to one document. When both containers are visible, send it to the
   * one the user is working in; otherwise prefer the Workbench, then the sidebar. If neither is visible,
   * preserve the host event in state but deliberately do not replay it when a container reopens.
   */
  private announcementTarget(visible = (source: ChatContainer) => this.voiceVisible(source)): ChatContainer | undefined {
    if (this.focusedContainer && visible(this.focusedContainer)) return this.focusedContainer;
    if (visible('workbench')) return 'workbench';
    return visible('sidebar') ? 'sidebar' : undefined;
  }

  private chatSurfaceVisible(source: ChatContainer): boolean {
    const hiddenPage = this.documentHidden.get(source);
    return this.voiceVisible(source) && (!hiddenPage || hiddenPage !== this.projectionPages.get(source)?.page);
  }

  private chatDeliveryTarget(): ChatContainer | undefined {
    return this.announcementTarget(source => this.chatSurfaceVisible(source));
  }

  importChatContainer(): ChatContainer {
    return this.announcementTarget() ?? 'sidebar';
  }

  /**
   * Play the attention chime in exactly one visible chat container (v0.9.88 §5.11): the one the user is working
   * in, else any visible one, by the accessibility-announcement rule. A hidden container never plays, because the
   * playback probe could not show that one can. `container` is only for the Test-mode playback probe. Returns
   * the container asked to play, or undefined when no chat view can (the caller logs the miss).
   */
  playAttention(id: string, options: { container?: ChatContainer } = {}): ChatContainer | undefined {
    const target = options.container ?? this.announcementTarget();
    if (!target || (target === 'workbench' ? !this.workbenchPanel : !this.sidebarView)) {
      return undefined;
    }
    this.postToContainer(target, { command: 'attention', id });
    return target;
  }

  private revealApprovalSurface(): void {
    try {
      // Keep an already-open sidebar current without undoing the user's collapse. The status-bar signal and
      // attention chime advertise a background approval; only the user's explicit alert action expands/focuses
      // its card. The Workbench editor tab is likewise never revealed by background work.
      if (this.sidebarView?.visible) {
        this.sidebarView.show?.(true);
      }
    } catch {
      /* Best-effort reveal: the queue remains fail-closed if VS Code cannot show a container. */
    }
  }

  private focusPreviousEditor(): void {
    const previous = this.previousTextEditor;
    if (!previous) {
      void vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      return;
    }
    void vscode.workspace.openTextDocument(previous.uri).then(
      (document) => vscode.window.showTextDocument(document, { viewColumn: previous.viewColumn, preserveFocus: false }),
      () => vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup'),
    );
  }

  refresh(urgency: 'ordinary' | 'now' = 'ordinary'): void {
    const agents = this.syncAgents();
    if (!this.chatDeliveryTarget()) this.observeHiddenRepair(agents);
    this.postState(urgency);
    void this.refreshRepairState();
  }

  /** Refresh readiness without making live transcript updates depend on SecretStorage timing. */
  private async refreshRepairState(): Promise<void> {
    if (!this.deps.getRepairState) return;
    if (this.repairStateRefreshInFlight) {
      this.repairStateRefreshPending = true;
      return;
    }
    this.repairStateRefreshInFlight = true;
    this.repairStateRefreshPending = false;
    const agentId = this.selectedAgentId;
    try {
      const state = await this.deps.getRepairState(agentId);
      // Selection can change while SecretStorage resolves. Do not paint agent A's readiness over agent B.
      if (agentId !== this.selectedAgentId || this.repairStateRefreshPending) {
        return;
      }
      const next = isChatRepairState(state) ? state : undefined;
      if (next !== this.repairState || (next === 'missing-credential' && agentId !== this.repairStateAgentId)) {
        const hiddenAgents = !this.chatDeliveryTarget() ? this.deps.listAgents() : undefined;
        if (hiddenAgents && !this.repairAnnouncementInitialized) this.observeHiddenRepair(hiddenAgents);
        this.repairState = next;
        this.repairStateAgentId = agentId;
        if (hiddenAgents) this.observeHiddenRepair(hiddenAgents);
        this.postState('now');
      }
    } catch {
      // A readiness check must not turn an otherwise usable transcript into an opaque error.
      // Backend execution remains fail-closed at its existing route and credential boundaries.
    } finally {
      this.repairStateRefreshInFlight = false;
      if (agentId !== this.selectedAgentId || this.repairStateRefreshPending) {
        void this.refreshRepairState();
      }
    }
  }

  /** Per-coordinator count of delegations still working. Drives the 'delegating — N out' composer hint. */
  private delegatingCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const s of this.delegations) {
      if (s.working > 0) { counts[s.coordinatorId] = (counts[s.coordinatorId] ?? 0) + s.working; }
    }
    return counts;
  }

  setDelegationProgress(summaries: DelegationProgressSummary[]): void {
    const hasFiles = this.deps.hasTaskTemporaryFiles;
    this.delegations = hasFiles ? summaries.map(summary => ({ ...summary, items: summary.items.map(item => ({
      ...item, temporaryFolderHasFiles: item.status !== 'working' && hasFiles(item.id),
    })) })) : summaries;
    this.postState();
  }

  selectAgent(agentId: string): void {
    this.syncAgents(agentId);
    if (agentId && this.agentIds.has(agentId)) this.deps.draftMirror?.setSelected(agentId);
    this.postState('now');
    void this.refreshRepairState();
  }

  /** Subscribe a host surface (status bar, badge, roster) to approval lifecycle events. */
  onApprovalEvent(listener: (event: ApprovalEvent) => void): vscode.Disposable {
    this.approvalListeners.add(listener);
    return { dispose: () => this.approvalListeners.delete(listener) };
  }

  pendingApprovalCount(): number {
    return this.approvals.pendingCount();
  }

  /** State for a compact roster row. Viewing it never changes or clears the underlying queue. */
  approvalAttentionForAgent(agentId: string): ApprovalAttention | undefined {
    const pending = this.approvals.list().find((approval) => approval.agentId === agentId);
    if (pending) {
      return {
        state: 'waiting',
        approvalId: pending.id,
        actionSummary: approvalSummary(pending),
        kind: pending.kind,
      };
    }
    return this.approvalOutcomesForAgent(agentId).at(-1);
  }

  private approvalOutcomesForAgent(agentId: string): ApprovalAttention[] {
    return [...this.approvalOutcomes.values()]
      .filter((outcome) => outcome.agentId === agentId)
      .map(({ agentId: _agentId, sessionId: _sessionId, ...outcome }) => outcome);
  }

  /**
   * Receive the terminal receipt before any renderer sees it. The original task and rerun closure remain
   * host-owned; state contains an opaque id and one bounded next action only.
   */
  recordDelegationEmptyOutcome(event: ChatDelegationEmptyOutcome): void {
    if (this.outcomeRepairs.has(event.outcomeId)) return;
    const targetAvailable = this.deps.listAgents().some((agent) => agent.id === event.agentId);
    const canConfigure = targetAvailable && this.outcomeSessionReachable(event.sessionId) && !!this.deps.openAgentModelSettings;
    const record: ChatOutcomeRepairRecord = {
      outcomeId: event.outcomeId,
      category: 'delegate-empty',
      state: canConfigure ? 'offered' : 'unavailable',
      agentId: event.agentId,
      sessionId: event.sessionId,
      correlationId: event.correlationId,
      title: 'Delegation blocked — no usable reply',
      detail: canConfigure
        ? 'This agent returned no usable reply after the existing retry path. Update its model, then retry the same delegation.'
        : 'This delegation cannot be repaired because the agent or its host action is no longer available.',
      ...(canConfigure ? { action: { kind: 'configure-agent-model' as const, label: 'Edit agent model' } } : {}),
      retry: event.retry,
    };
    this.outcomeRepairs.set(event.outcomeId, record);
    this.emitOutcomeRepair(record, record.state);
    this.postOutcomeRepairState(record, true);
  }

  /**
   * The first-action deadline ended a coordinator's attempt. One card offers the next steps and takes none of them:
   * the request and its resubmission stay host-owned, and state carries an opaque id and labels only. It records
   * nothing in the run ledger, because the attempt belongs to no run.
   */
  recordFirstActionDeadline(event: ChatFirstActionDeadline): void {
    const compaction = event.deadline === 'native-compaction';
    const category = compaction ? 'compaction-deadline' : 'first-action-deadline';
    const outcomeId = `${category}:${event.turnId}`;
    if (this.outcomeRepairs.has(outcomeId)) return;
    const seconds = event.silenceBudgetMs === 180_000 ? 180 : 60;
    const record: ChatOutcomeRepairRecord = {
      outcomeId,
      category,
      state: 'offered',
      agentId: event.agentId,
      sessionId: event.agentId,
      title: compaction ? 'Context compaction did not finish within 300 seconds' : `No provider output for ${seconds} seconds`,
      detail: compaction
        ? 'The cumulative native-compaction pause budget was reached; human approval waits were excluded. This attempt was stopped; no work was automatically retried.'
          + ` Observed compaction pause: ${Math.floor((event.compactionPauseMs ?? 300_000) / 1000)} seconds.`
        : firstActionDeadlineDetail(seconds),
      actions: [
        { kind: 'retry-same-route', label: 'Retry same route' },
        ...(this.deps.openAgentModelSettings ? [{ kind: 'switch-route' as const, label: 'Switch route' }] : []),
        { kind: 'stop-request', label: 'Stop' },
      ],
      retry: event.retry,
    };
    this.outcomeRepairs.set(outcomeId, record);
    this.postOutcomeRepairState(record, true);
  }

  /**
   * v0.9.101 (F2): a request's one item for an outside target, created once and then kept current. Its Grant access
   * calls the same handler as the target's notice, and the item says when a grant holds the target, so nobody has to
   * answer an older notice to find out. The handler stays in the host; state carries an opaque id and labels only.
   */
  showPathAccessItem(agentId: string, item: {
    id: string; title: string; detail: string; expandedDetail?: string; actionable: boolean;
    grant(viewCurrent: () => boolean): void | Promise<boolean>; continueRequest?(): void; decline?(): void;
  }): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) return;
    const primary = this.outcomeRepairs.get(item.id);
    const viewerId = `${item.id}:${agentId}`;
    const outcomeId = this.outcomeRepairs.has(viewerId) || (primary && primary.sessionId !== agentId) ? viewerId : item.id;
    const existing = this.outcomeRepairs.get(outcomeId);
    const record: ChatOutcomeRepairRecord = existing ?? {
      outcomeId, category: 'path-access', state: 'offered', agentId, sessionId: agentId, title: '', detail: '',
      retry: async () => false,
    };
    // v0.9.101 (§4.2): a granted item may offer Continue instead; the host's handler decides again when it is chosen.
    const continueRequest = !item.actionable ? item.continueRequest : undefined;
    record.state = item.actionable || continueRequest ? 'offered' : 'invoked';
    record.title = item.title;
    record.detail = item.detail;
    record.expandedDetail = item.expandedDetail;
    record.declinePathAccess = item.decline;
    record.action = item.actionable ? { kind: 'grant-path-access', label: 'Grant access' }
      : continueRequest ? { kind: 'continue-request', label: 'Continue' } : undefined;
    record.actions = item.actionable && item.decline && record.action
      ? [record.action, { kind: 'decline-path-access', label: 'Decline' }] : undefined;
    const viewCurrent = this.captureScopeDecision(agentId);
    record.retry = continueRequest ? async () => { continueRequest(); return true; }
      : async () => (await item.grant(viewCurrent)) === true;
    this.outcomeRepairs.set(outcomeId, record);
    this.postOutcomeRepairState(record, !existing);
  }

  /** Persist the bounded result in the existing transcript. Closures/actions are deliberately not serialized. */
  private postOutcomeRepairState(record: ChatOutcomeRepairRecord, create = false): void {
    const noticeKey = `outcome-repair/${record.outcomeId}`;
    const text = `${record.title}\n\n${record.detail}`;
    const history = this.loadHistory(record.sessionId);
    const index = history.findIndex((message) => message.noticeKey === noticeKey);
    if (index >= 0) {
      if (history[index].text !== text) this.patchHistoryMessage(record.sessionId, history[index], { text });
    } else if (create) {
      this.append(record.sessionId, {
        role: 'agent', text, ts: new Date().toISOString(), fromName: 'UnodeAi', runtimeNotice: true, noticeKey,
      });
    }
    this.postState('now');
  }

  private clearOutcomeRepairsForAgent(agentId: string): void {
    for (const [id, record] of this.outcomeRepairs) {
      if (record.sessionId === agentId) this.outcomeRepairs.delete(id);
    }
  }

  private transcriptOutcomeCard(agentId: string, message: ChatHistoryMessage): ChatViewMessage['outcomeCard'] {
    if (!message.runtimeNotice || !message.noticeKey) return undefined;
    if (message.noticeKey.startsWith('outcome-repair/')) {
      const record = this.outcomeRepairs.get(message.noticeKey.slice('outcome-repair/'.length));
      if (record?.sessionId === agentId) {
        const { agentId: _agent, sessionId: _session, correlationId: _correlation, retry: _retry,
          retryInFlight: _flight, category: _category, declinePathAccess: _decline, ...card } = record;
        return card;
      }
    } else if (!message.noticeKey.startsWith('request-limit/') && !message.noticeKey.startsWith('approval-expired/')) {
      return undefined;
    }
    // Reload/import retains the result, but cannot recreate a request closure or permission to retry it.
    const [title, ...paragraphs] = message.text.split('\n\n');
    return { outcomeId: message.noticeKey, state: 'unavailable', title, detail: paragraphs.join('\n\n') };
  }

  /** Derive placement from the host notice identity, not from imported content or a second history store. */
  private outcomeNoticeSeq(agentId: string, message: ChatTranscriptItem): number | undefined {
    if (!('role' in message)) return undefined;
    const prefix = ['outcome-repair/first-action-deadline:', 'outcome-repair/compaction-deadline:']
      .find(value => message.noticeKey?.startsWith(value));
    if (!message.runtimeNotice || !prefix) return undefined;
    const turnId = message.noticeKey!.slice(prefix.length);
    const terminal = this.loadHistory(agentId).find(item => item.turnId === turnId && item.turnFinal);
    return terminal ? this.sequenceOf(agentId, terminal) + 0.1 : undefined;
  }

  /** The person chose one of a deadline card's next steps. A rendered offer is never authority. */
  private async runFirstActionDeadlineAction(record: ChatOutcomeRepairRecord, kind: OutcomeRepairAction): Promise<void> {
    if (!record.actions?.some((action) => action.kind === kind)) return;
    // The coordinator's session is stopped by design, so only its presence on the roster is required.
    const agentAvailable = this.selectedAgentId === record.sessionId
      && this.deps.listAgents().some((agent) => agent.id === record.agentId);
    if (!agentAvailable) {
      this.markOutcomeRepairUnavailable(record);
      return;
    }
    if (kind === 'stop-request') {
      record.state = 'invoked';
      record.detail = record.category === 'compaction-deadline'
        ? 'Stopped. The request was not started again. Work already recorded by this attempt is retained.'
        : 'Stopped. Nothing was dispatched or changed, and the request was not started again.';
      record.actions = undefined;
      this.postOutcomeRepairState(record);
      return;
    }
    if (kind === 'switch-route') {
      if (!this.deps.openAgentModelSettings) {
        this.markOutcomeRepairUnavailable(record);
        return;
      }
      record.state = 'invoked';
      record.detail = 'Agent Builder was opened for this agent. Nothing was switched for you: after changing its '
        + 'route or model, start this request again here.';
      record.actions = [
        { kind: 'retry-same-route', label: 'Start this request again' },
        { kind: 'stop-request', label: 'Stop' },
      ];
      this.postOutcomeRepairState(record);
      await this.deps.openAgentModelSettings(record.agentId);
      return;
    }
    if (kind !== 'retry-same-route') return;
    if (record.retryInFlight) {
      await record.retryInFlight;
      return;
    }
    record.state = 'invoked';
    record.detail = 'This request was started again on the agent\'s current route, as a new request.';
    record.actions = undefined;
    this.postOutcomeRepairState(record);
    const retry = record.retry();
    record.retryInFlight = retry;
    if (!(await retry)) this.markOutcomeRepairUnavailable(record);
  }

  private outcomeRepairsForAgent(agentId: string): ChatOutcomeRepairCard[] {
    return [...this.outcomeRepairs.values()]
      // A delegate-empty terminal appears in the coordinator's transcript. Its repair targets a teammate,
      // but it must be rendered beside the PM result that actually got blocked.
      .filter((record) => record.sessionId === agentId)
      .map(({ agentId: _agentId, sessionId: _sessionId, correlationId: _correlationId, retry: _retry, retryInFlight: _retryInFlight, ...card }) => card);
  }

  /** Re-check both target identity and host reachability at click time; a rendered offer is never authority. */
  private async runOutcomeRepair(outcomeId: string, kind: OutcomeRepairAction, source?: ChatContainer): Promise<void> {
    const record = this.outcomeRepairs.get(outcomeId);
    const fileAccessAction = kind === 'grant-path-access' || kind === 'decline-path-access';
    const unavailableAccess = 'This file access choice is no longer available. Check the current access card.';
    if (!record || !this.loadHistory(record.sessionId).some((message) => message.noticeKey === `outcome-repair/${outcomeId}`)) {
      if (fileAccessAction && this.selectedAgentId) this.postRuntimeNotice(this.selectedAgentId, unavailableAccess);
      return;
    }
    if (record.category === 'first-action-deadline' || record.category === 'compaction-deadline') {
      await this.runFirstActionDeadlineAction(record, kind);
      return;
    }
    // The item's Grant access is the notice's: the one handler looks at the grants again when it runs.
    if (record.category === 'path-access') {
      if (this.selectedAgentId !== record.sessionId) {
        if (fileAccessAction && this.selectedAgentId) this.postRuntimeNotice(this.selectedAgentId, unavailableAccess);
        return;
      }
      if (kind === 'decline-path-access' && record.declinePathAccess) { record.declinePathAccess(); return; }
      if (record.action?.kind !== kind) {
        this.postRuntimeNotice(record.sessionId, unavailableAccess);
        return;
      }
      // v0.9.103 (the Owner's field test of c51e3bb3): the access picker takes focus, and VS Code does not give it back to
      // the chat when it closes, so Tab did nothing there. Once the person's choice is over, the chat their click came
      // from takes focus back; the page's kept place then puts it on the card again (restorePendingTranscriptFocus).
      if (await record.retry() && kind === 'grant-path-access') this.takeFocusBack(source);
      return;
    }
    const targetAvailable = this.selectedAgentId === record.sessionId
      && this.deps.listAgents().some((agent) => agent.id === record.agentId)
      && this.outcomeSessionReachable(record.sessionId);
    if (!targetAvailable) {
      this.markOutcomeRepairUnavailable(record);
      return;
    }
    if (kind === 'retry-delegation' && record.retryInFlight) {
      await record.retryInFlight;
      return;
    }
    if (record.action?.kind !== kind) return;

    if (kind === 'configure-agent-model') {
      if (!this.deps.openAgentModelSettings) {
        this.markOutcomeRepairUnavailable(record);
        return;
      }
      record.state = 'invoked';
      record.detail = 'The Agent Builder was opened for this exact agent. After changing its model, retry the same delegation.';
      record.action = { kind: 'retry-delegation', label: 'Retry delegation' };
      this.emitOutcomeRepair(record, 'invoked');
      this.postOutcomeRepairState(record);
      await this.deps.openAgentModelSettings(record.agentId);
      return;
    }

    record.state = 'invoked';
    record.detail = 'A new delegation attempt has started through the normal admission path.';
    record.action = undefined;
    this.emitOutcomeRepair(record, 'invoked');
    this.postOutcomeRepairState(record);
    const retry = record.retry();
    record.retryInFlight = retry;
    const started = await retry;
    if (!started) this.markOutcomeRepairUnavailable(record);
  }

  private markOutcomeRepairUnavailable(record: ChatOutcomeRepairRecord): void {
    if (record.state === 'unavailable' && !record.action && !record.actions) return;
    record.state = 'unavailable';
    record.action = undefined;
    record.actions = undefined;
    if (record.category === 'first-action-deadline' || record.category === 'compaction-deadline') {
      record.detail = record.category === 'compaction-deadline'
        ? 'This request is not available to start again here. This does not undo any work already recorded.'
        : 'This request can no longer be started again from here, because the agent is not available. Nothing was dispatched or changed.';
      this.postOutcomeRepairState(record);
      return;
    }
    record.detail = 'This repair is no longer available because the agent or its original dispatch is no longer reachable.';
    this.emitOutcomeRepair(record, 'unavailable');
    this.postOutcomeRepairState(record);
  }

  private emitOutcomeRepair(record: ChatOutcomeRepairRecord, state: ChatOutcomeRepairEvent['state']): void {
    // A deadline's attempt belongs to no run, so its card leaves nothing in the run ledger; nor does an access item.
    if (record.category === 'first-action-deadline' || record.category === 'compaction-deadline' || record.category === 'path-access') return;
    this.deps.onOutcomeRepair?.({
      outcomeId: record.outcomeId,
      category: record.category,
      state,
      agentId: record.agentId,
      sessionId: record.sessionId,
      ...(record.correlationId ? { correlationId: record.correlationId } : {}),
      recordedAt: new Date().toISOString(),
    });
  }

  /** An idle coordinator can receive the fresh asynchronous result; a stopped/error one cannot. */
  private outcomeSessionReachable(sessionId: string): boolean {
    const session = this.deps.listAgents().find((agent) => agent.id === sessionId);
    return !!session && session.status !== 'stopped' && session.status !== 'error';
  }

  /** User-initiated path from the status bar or highlighted Team row to the one inline decision card. */
  focusPendingApproval(agentId?: string): void {
    const approval = agentId
      ? this.approvals.list().find((item) => item.agentId === agentId)
      : this.approvals.list()[0];
    const hostConsentAgentId = !approval && !agentId
      ? this.deps.listAgents().find((agent) => agent.status === 'consent_required')?.id
      : undefined;
    const targetAgentId = approval?.agentId || agentId || hostConsentAgentId;
    if (targetAgentId) {
      this.selectAgent(targetAgentId);
    }
    this.approvalToReveal = approval?.id || 'consent-required';
    // This is user-initiated, unlike requestApproval(), so moving to the decision is expected.
    this.openWorkbench(false);
    this.postToVisible({ command: 'focusApproval', id: this.approvalToReveal });
  }

  /** True when the chat webview is available to host an approval card (else the caller falls back). */
  canPromptApproval(): boolean {
    return !!this.sidebarView || !!this.workbenchPanel;
  }

  /**
   * Ask the user to approve a pending action inside the chat panel (styled card) instead of a native
   * modal. Refreshes an already-visible sidebar without expanding one the user collapsed, renders the card,
   * and resolves when the user chooses. The caller should only use this when `canPromptApproval()` is true;
   * otherwise fall back to a native prompt so the agent never deadlocks without an attached webview.
   */
  requestApproval(req: Omit<ApprovalRequest, 'id'>, timeoutMs?: number): Promise<ParticipantOutcome> {
    return this.openApproval(req, timeoutMs).outcome;
  }

  /** Same card, also returning its broker id so a caller can let other sessions join it. */
  openApproval(req: Omit<ApprovalRequest, 'id'>, timeoutMs?: number, signal?: AbortSignal): { approvalId: string; outcome: Promise<ParticipantOutcome> } {
    this.revealApprovalSurface();
    return this.approvals.open(req, timeoutMs, signal);
  }

  /**
   * Open the decision card of a reached request limit (v0.9.94). It needs no attached webview: the card waits in
   * the queue and is rendered whenever a chat container is shown. A disposed view opens none and throws.
   */
  openRequestLimitCard(card: RequestLimitCard): OpenRequestLimitCard {
    if (this.disposed) {
      throw new Error('The chat view is disposed.');
    }
    this.revealApprovalSurface();
    return openRequestLimitCard(this.approvals.broker, card);
  }

  /** True while a chat container is on screen, so a card that opens now is in front of the person. */
  isShowing(): boolean {
    return this.announcementTarget() !== undefined;
  }

  private currentTurnEpoch(agentId: string): number {
    return this.turnEpochs.get(agentId) ?? 0;
  }

  private bumpTurnEpoch(agentId: string, requested?: number, postState = false): number {
    const current = this.currentTurnEpoch(agentId);
    const requestedEpoch = normalizeEpoch(requested);
    const next = Math.max(current + 1, requestedEpoch ?? 0);
    this.turnEpochs.set(agentId, next);
    this.responseRetries.delete(agentId);
    // Timeout cards belong to the denied turn. A later turn is new work, never a revived approval, so it
    // clears only this agent's expired-card observations.
    for (const [outcomeId, outcome] of this.approvalOutcomes) {
      if (outcome.agentId === agentId) this.approvalOutcomes.delete(outcomeId);
    }
    // A settled request limit card goes the same way. One that is still open stays: its request is still held.
    for (const [cardId, card] of this.requestLimitCards) {
      if (card.settlement && card.agentId === agentId) this.requestLimitCards.delete(cardId);
    }
    this.turnStartedAt.delete(agentId);
    this.turnPhases.delete(agentId);
    this.clearLiveMarkdown(agentId);
    if (postState && agentId === this.selectedAgentId) {
      this.postState();
    }
    return next;
  }

  private markRunning(agentId: string): boolean {
    const started = !this.runningAgentIds.has(agentId);
    if (started) {
      this.dismissReplySuggestionForNewTurn(agentId);
      this.turnStartedAt.set(agentId, new Date().toISOString());
      this.turnReasoningIds.delete(agentId);
    }
    this.runningAgentIds.add(agentId);
    return started;
  }

  private markStopped(agentId: string): void {
    this.runningAgentIds.delete(agentId);
    this.turnStartedAt.delete(agentId);
    this.turnPhases.delete(agentId);
    this.closeOpenToolCards(agentId);
  }

  /**
   * v0.9.99 (field run): a call that reported no result when its turn ended (Stop mid-call, or a turn that ended
   * without one) is closed then, as an unknown outcome. It stops counting as running, and its time never reaches a
   * later turn's progress line. Whether the tool ran is not known, so the card does not say it failed or succeeded.
   * A result that still arrives for it in the same turn replaces it (finishPendingTool).
   */
  private closeOpenToolCards(agentId: string): void {
    const current = this.toolActivities.get(agentId);
    if (!current?.some((card) => card.phase === 'use')) return;
    const next = current.map((card) => {
      if (card.phase !== 'use') return card;
      const done: ChatToolActivity = {
        ...card,
        phase: 'result',
        summary: 'No result: the turn ended before this call reported one.',
        outcome: { status: 'failed', failureKind: 'outcome_unknown', observedBy: 'host' },
        closedAtTurnEnd: true,
      };
      return done;
    });
    this.toolActivities.set(agentId, next);
  }

  private queueAnnouncement(text: string, politeness: ChatAnnouncementPoliteness): void {
    const safeText = text.trim();
    if (!safeText) {
      return;
    }
    this.announcement = {
      text: safeText,
      politeness,
      seq: ++this.announcementSeq,
    };
  }

  private queueTurnStarted(agentId: string): void {
    this.queueAnnouncement(`${this.agentName(agentId)} started a reply.`, 'polite');
  }

  private queueTurnOutcome(agentId: string, isError: boolean, fromName?: string): void {
    const name = fromName || this.agentName(agentId);
    this.queueAnnouncement(
      isError ? `${name} could not finish its reply.` : `${name} finished its reply.`,
      'polite',
    );
  }

  private acceptEventEpoch(agentId: string, epoch?: number): number | undefined {
    const incoming = normalizeEpoch(epoch);
    if (incoming === undefined) {
      return this.currentTurnEpoch(agentId);
    }
    const current = this.currentTurnEpoch(agentId);
    if (incoming < current) {
      return undefined;
    }
    if (incoming > current) {
      this.closeOpenToolCards(agentId);
      this.turnEpochs.set(agentId, incoming);
      this.responseRetries.delete(agentId);
      this.runningAgentIds.delete(agentId);
      this.turnStartedAt.delete(agentId);
      this.turnPhases.delete(agentId);
      // Commit what the previous turn already put on screen before moving on. Discarding it here is how a
      // completed reply vanished in front of the user: SessionManager bumps the epoch when ANY message
      // reaches the session — a delegate's result waking a PM is enough — so the new turn's first event
      // arrives while the old turn is still streaming. Clearing wiped the rendered text, and the old turn's
      // final reply then arrived with the lower epoch and was refused by this same function, so nothing
      // ever put it back. Reported from the field 2026-08-10: "streams line by line, flashes once, all gone."
      this.flushLiveMessage(agentId);
      this.clearLiveMarkdown(agentId);
      if (agentId === this.selectedAgentId) {
        this.postState();
      }
    }
    return incoming;
  }

  /**
   * v0.9.92: the live phase of an agent's turn as the host observed it, or its end. This view shows the phase it
   * is given and derives none: silence after a request is a wait for the provider because the host says so, not
   * because no text has arrived here.
   */
  setTurnPhase(agentId: string, phase: TurnPhaseSnapshot | undefined, epoch?: number): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    // A phase of an earlier turn, or the end of one, says nothing about the turn that is running now.
    if (this.acceptEventEpoch(agentId, epoch) === undefined) {
      return;
    }
    const previous = this.turnPhases.get(agentId);
    const decisionOrStopChanged = Boolean(previous?.approvalPending) !== Boolean(phase?.approvalPending)
      || Boolean(previous?.accessPending) !== Boolean(phase?.accessPending)
      || Boolean(previous?.providerStopping) !== Boolean(phase?.providerStopping);
    if (!phase) {
      if (this.turnPhases.delete(agentId) && agentId === this.selectedAgentId) {
        this.postState(decisionOrStopChanged ? 'now' : 'ordinary');
      }
      return;
    }
    const turnPhase: ChatTurnPhase = { ...phase, provider: this.providerLabel(agentId) };
    this.turnPhases.set(agentId, turnPhase);
    // A turn the host started on its own has no user send to mark it running; its first phase does.
    if (this.markRunning(agentId)) {
      this.queueTurnStarted(agentId);
      this.postState();
      return;
    }
    if (agentId === this.selectedAgentId) {
      this.postState(decisionOrStopChanged ? 'now' : 'ordinary');
    }
  }

  /** The name the live line gives the provider this agent is waiting for. */
  private providerLabel(agentId: string): string {
    const agent = this.deps.listAgents().find((candidate) => candidate.id === agentId);
    if (agent?.backend === 'claude') return 'Claude';
    if (agent?.backend === 'codex') return 'Codex';
    return agent?.routeLabel?.trim().slice(0, 40) || 'the provider';
  }

  appendDelta(agentId: string, delta: string, epoch?: number): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || delta.length === 0) {
      return;
    }
    const acceptedEpoch = this.acceptEventEpoch(agentId, epoch);
    if (acceptedEpoch === undefined) {
      return;
    }
    // Announce the boundary before adding a live markdown tail. A full state render after the tail exists
    // would parse it immediately and defeat the one-frame streaming budget below.
    const started = this.markRunning(agentId);
    if (started) {
      this.queueTurnStarted(agentId);
      this.postState();
    }
    const live = this.liveMessages.get(agentId) ?? {
      role: 'agent',
      text: '',
      ts: new Date().toISOString(),
      seq: this.allocateSeq(agentId),
      // Carried so a segment flushed mid-turn and the final reply that repeats it share a turn identity.
      // Without it deduplicateFinalReply cannot tell this turn's double-emit from a later deliberate resend,
      // and whichever way it guesses, one of the two is wrong.
      turnEpoch: acceptedEpoch,
      handoffConversation: this.deps.visibleConversation?.(agentId),
      fromName: this.agentName(agentId),
      ...this.fileLinkRootsNow(agentId),
      ...this.fileLinkCeilingsNow(agentId),
    };
    // Once a live reply has its disclosure suffix it is terminally capped; rebuilding the suffix for
    // every later delta would itself grow the live transcript.
    if (live.text.length > MAX_AGENT_MESSAGE_CHARS) {
      return;
    }
    const bounded = clampText(`${live.text}${delta}`, MAX_AGENT_MESSAGE_CHARS, 'agent message')!;
    const added = bounded.slice(live.text.length);
    if (!added) {
      return;
    }
    live.text = bounded;
    this.liveMessages.set(agentId, live);
    const markdown = this.liveMessageMarkdown.get(agentId) ?? this.replyMarkdown(live);
    this.liveMessageMarkdown.set(agentId, markdown);
    markdown.push(added);
    this.scheduleLiveMarkdownFrame(agentId, 'message', acceptedEpoch);
  }

  recordInterruptionDetail(agentId: string, turnId: string, epoch: number, raw?: InterruptionDetail, report?: LiveTurnReport): void {
    this.syncAgents();
    const detail = parseInterruptionDetail(raw);
    if ((!detail && !report) || this.disposed || !this.agentIds.has(agentId) || typeof turnId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(turnId)
      || this.acceptEventEpoch(agentId, epoch) === undefined) return;
    const key = JSON.stringify([agentId, turnId]);
    const http = report?.http;
    const connection = report?.connection;
    const guidance = http && gatewayResponseGuidance(http.status, http.code);
    if (this.deps.openGatewayRepair && http && guidance && connection?.id && connection.label && !this.gatewayRepairs.has(key)) {
      const id = connection.id;
      const topUp = id === 'unode' && http.status === 403 && http.code === 'insufficient_user_quota';
      const rejected = http.status === 401 && ['invalid_api_key', 'token_disabled', 'token_expired'].includes(http.code ?? '');
      const keyQuota = http.code === 'pre_consume_token_quota_failed' || http.code === 'token_quota_exhausted';
      const keyPage = id === 'unode' && keyQuota;
      const page = topUp ? 'add-funds' : keyPage ? 'create-key' : undefined;
      const action = {
        id: randomUUID(),
        text: rejected ? `${connection.label} rejected the key.` : topUp ? `${connection.label} reports insufficient account funds.`
          : keyQuota ? `This ${connection.label} key has too little quota left. Raise its limit or use another key.` : guidance,
        label: rejected ? 'Replace key' : topUp ? 'Add funds' : keyPage ? 'Open key page' : 'Open provider settings',
      };
      this.gatewayRepairs.set(key, { agentId, turnId, epoch, action, open: () => { void this.deps.openGatewayRepair?.(id, page); } });
      if (this.gatewayRepairs.size > CHAT_HISTORY_LIMIT) this.gatewayRepairs.delete(this.gatewayRepairs.keys().next().value!);
    }
    if (report && this.deps.bindProblemReport) {
      let actions = this.reportActions.get(agentId);
      if (!actions) this.reportActions.set(agentId, actions = new Map());
      if (!actions.has(turnId)) {
        const open = this.deps.bindProblemReport(reportProblemFields(report));
        actions.set(turnId, { turnId, epoch, id: randomUUID(), open });
        if (actions.size > CHAT_HISTORY_LIMIT) actions.delete(actions.keys().next().value!);
      }
    }
    if (!detail) return;
    if (this.interruptionDetails.has(key)) return; // First valid terminal detail is immutable.
    this.interruptionDetails.set(key, { agentId, epoch, detail });
    while (this.interruptionDetails.size > CHAT_HISTORY_LIMIT) this.interruptionDetails.delete(this.interruptionDetails.keys().next().value!);
    if (agentId === this.selectedAgentId) this.postState();
  }

  private clearInterruptionDetails(agentId: string): void {
    for (const [key, item] of this.interruptionDetails) if (item.agentId === agentId) this.interruptionDetails.delete(key);
    this.reportActions.delete(agentId);
    for (const [key, item] of this.gatewayRepairs) if (item.agentId === agentId) this.gatewayRepairs.delete(key);
  }

  /** Keep the abandoned attempt separate before the next attempt emits any text. No model-history write. */
  sealRetriedResponse(agentId: string, raw: ResponseRetry, epoch: number): void {
    this.syncAgents();
    const retry = parseResponseRetry(raw);
    if (!retry || !this.agentIds.has(agentId) || epoch !== this.currentTurnEpoch(agentId)
      || !this.runningAgentIds.has(agentId)) return;
    const seen = this.responseRetries.get(agentId);
    if (seen?.epoch === epoch && seen.attempt >= retry.attempt) return;
    this.responseRetries.set(agentId, { epoch, attempt: retry.attempt });
    const live = this.liveMessages.get(agentId);
    if (live) live.incompleteReply = retry;
    this.flushLiveMessage(agentId);
    this.finalizeReasoning(agentId);
    this.markReasoningWithoutConclusion(agentId);
    if (agentId === this.selectedAgentId) this.postState();
  }

  /**
   * v0.9.103: a segment of the running turn was held for a message the person sent; its prose is final. It is committed
   * to the kept chat now, at the same boundary a tool call commits streamed text at, and the turn keeps running. `text`
   * is that segment's part of the turn's final reply, which is therefore not shown a second time (see `onReply`).
   */
  commitHeldSegment(agentId: string, text: string, epoch: number): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || epoch !== this.currentTurnEpoch(agentId)) return;
    this.finalizeReasoning(agentId);
    this.flushLiveMessage(agentId);
    const held = this.heldSegments.get(agentId);
    const texts = held?.epoch === epoch ? held.texts : [];
    if (text.trim()) texts.push(text);
    this.heldSegments.set(agentId, { epoch, texts });
    if (agentId === this.selectedAgentId) this.postState();
  }

  /** Stream the agent's reasoning/"thinking" for the current turn into a live Analysis card. */
  appendReasoning(agentId: string, delta: string, epoch?: number): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || delta.length === 0) {
      return;
    }
    const acceptedEpoch = this.acceptEventEpoch(agentId, epoch);
    if (acceptedEpoch === undefined) {
      return;
    }
    const currentText = this.liveReasoning.get(agentId)?.text ?? '';
    const readableDelta = boundedReasoningDelta(currentText, delta);
    // Some reasoning gateways stream hundreds of blank lines (and occasionally indentation-only
    // fragments) before a word. Rendering those bytes produced a multi-screen empty Analysis card even
    // though they conveyed nothing. Preserve paragraph structure, but do not create a card from whitespace
    // alone and never retain more than one blank line between reasoning fragments.
    if (!readableDelta) {
      return;
    }
    // Keep the start announcement outside the live markdown update for the same pacing reason as replies.
    const started = this.markRunning(agentId);
    if (started) {
      this.queueTurnStarted(agentId);
      this.postState();
    }
    const live = this.liveReasoning.get(agentId) ?? {
      id: `reason-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      text: '',
      ts: new Date().toISOString(),
      seq: this.allocateSeq(agentId),
    };
    live.text += readableDelta;
    this.liveReasoning.set(agentId, live);
    const markdown = this.liveReasoningMarkdown.get(agentId) ?? new LiveMarkdown();
    this.liveReasoningMarkdown.set(agentId, markdown);
    markdown.push(readableDelta);
    this.scheduleLiveMarkdownFrame(agentId, 'reasoning', acceptedEpoch);
  }

  /** Move the current turn's live reasoning into the finalized (collapsed) transcript on turn end. */
  private finalizeReasoning(agentId: string): ChatReasoning | undefined {
    const live = this.liveReasoning.get(agentId);
    if (!live) {
      return undefined;
    }
    const blocks = this.flushLiveMarkdownFrame(agentId, 'reasoning', true);
    this.liveReasoning.delete(agentId);
    const markdown = this.liveReasoningMarkdown.get(agentId);
    this.liveReasoningMarkdown.delete(agentId);
    if (!live.text.trim()) {
      return undefined;
    }
    const items = this.loadReasoning(agentId);
    const item: ChatReasoning = {
      kind: 'reasoning' as const,
      id: live.id,
      ts: live.ts,
      seq: live.seq ?? this.allocateSeq(agentId),
      text: live.text,
      blocks: blocks ?? markdown?.finish() ?? renderMarkdown(live.text),
    };
    items.push(item);
    this.turnReasoningIds.set(agentId, [...(this.turnReasoningIds.get(agentId) ?? []), item.id]);
    this.reasoningItems.set(agentId, trimTransientItems(items));
    void this.deps.state.update(chatReasoningKey(agentId), serializeReasoningItems(this.reasoningItems.get(agentId) ?? []));
    return item;
  }

  /**
   * v0.9.94: the turn ended with no final reply. The reasoning it showed while it ran is kept and labelled as work
   * that is not a conclusion. Its text is not copied anywhere and is not turned into a reply.
   */
  private markReasoningWithoutConclusion(agentId: string): void {
    const shown = new Set(this.turnReasoningIds.get(agentId) ?? []);
    if (shown.size === 0) return;
    const items = this.loadReasoning(agentId);
    let changed = false;
    for (const item of items) {
      if (!shown.has(item.id) || item.nonConclusion) continue;
      item.nonConclusion = true;
      changed = true;
    }
    if (changed) void this.deps.state.update(chatReasoningKey(agentId), serializeReasoningItems(items));
  }

  private flushLiveMessage(agentId: string): ChatViewMessage | undefined {
    const live = this.liveMessages.get(agentId);
    if (!live) {
      return undefined;
    }
    const blocks = this.flushLiveMarkdownFrame(agentId, 'message', true);
    this.liveMessages.delete(agentId);
    const markdown = this.liveMessageMarkdown.get(agentId);
    this.liveMessageMarkdown.delete(agentId);
    if (!live.text.trim()) {
      return undefined;
    }
    this.append(agentId, live);
    return {
      ...withoutFileLinkRoots(live),
      kind: 'message',
      blocks: blocks ?? markdown?.finish() ?? renderMarkdown(live.text, { fileReferences: live.seq }),
    };
  }

  appendToolActivity(agentId: string, event: ChatToolEvent): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    // A tool result's detail/diff was UNBOUNDED, and currentState() re-serializes the whole transcript on
    // every state push — so one multi-megabyte result (a big file read, a binary blob) is copied again on
    // every subsequent update, and persisted. Cap it at the source: the card shows a summary anyway, and a
    // detail nobody can read is not worth an OOM in a shared extension host.
    event = capToolPayload(event);
    const acceptedEpoch = this.acceptEventEpoch(agentId, event.epoch);
    if (acceptedEpoch === undefined) {
      return;
    }
    // C3: update_todos isn't a transcript card — it (re)sets the pinned checklist. Capture the
    // snapshot from the call input and suppress both phases from the tool-card stream.
    if (event.name === 'update_todos') {
      if (event.phase === 'use') {
        this.todos.set(agentId, parseTodos(event.input));
        const started = this.markRunning(agentId);
        if (started) {
          this.queueTurnStarted(agentId);
        }
        if (started || agentId === this.selectedAgentId) {
          this.postState();
        }
      }
      return;
    }
    if (event.phase === 'use') {
      this.finalizeReasoning(agentId);
      this.flushLiveMessage(agentId);
    }
    const current = this.loadTools(agentId);
    const { next } = event.phase === 'result'
      ? finishPendingTool(current, event, acceptedEpoch)
      : (() => {
          const started = this.ensureSeq(agentId, toolActivityFromEvent(event, acceptedEpoch));
          return { next: [...current, started] };
        })();
    for (const item of next) {
      this.ensureSeq(agentId, item);
    }
    const trimmed = trimTransientItems(next, CHAT_TOOLS_LIMIT);
    this.toolActivities.set(agentId, trimmed);
    if (event.phase === 'use' && agentId === this.selectedAgentId) this.toolStartAwaitingPost = true;
    // Durable tool cards (0.6.13): persist on finalize so diffs/output survive a reload. We persist
    // only on 'result' (pending cards are filtered out by serializeToolActivities), which also keeps
    // the write frequency to one per completed tool rather than one per phase.
    if (event.phase === 'result') {
      void this.deps.state.update(chatToolsKey(agentId), serializeToolActivities(trimmed));
    }
    const started = this.markRunning(agentId);
    if (started) {
      this.queueTurnStarted(agentId);
    }
    if (agentId === this.selectedAgentId || started) this.postState();
  }

  /** An agent reported the size of its context. The meter reads it from the session; the view redraws. */
  setContext(agentId: string): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    if (agentId === this.selectedAgentId) {
      this.postState();
    }
  }

  /** Add the disclosure card beside the user turn it describes. It is a record, not prompt text. */
  setContextManifest(agentId: string, manifest: TurnContextManifest, epoch: number, delegation?: DelegatedContextTurn): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    const turnEpoch = normalizeEpoch(epoch);
    if (turnEpoch === undefined) {
      return;
    }
    const current = this.loadContextManifests(agentId);
    // A delegated receipt follows its host-generated handle. Other turns keep their window-scoped identity.
    const id = delegation ? delegationContextId(delegation.coordinatorId, agentId, delegation.handle)
      : `context-${agentId}-${this.hostInstanceId}-${turnEpoch}`;
    if (current.some((item) => item.id === id)) {
      return;
    }
    // The newest user message of that turn number: an older one is from an earlier window.
    const userTurn = newestUserTurn(this.loadHistory(agentId), turnEpoch);
    current.push({
      kind: 'contextManifest',
      id,
      ts: userTurn?.ts ?? new Date().toISOString(),
      // A fractional sequence keeps the card immediately after its user turn while never altering that turn.
      seq: userTurn?.seq !== undefined ? userTurn.seq + 0.01 : this.allocateSeq(agentId),
      turnEpoch,
      manifest,
    });
    const kept = trimTransientItems(current, CHAT_HISTORY_LIMIT);
    this.contextManifests.set(agentId, kept);
    // v0.9.103 (6.2): kept with the chat, so a reload shows the card beside its turn again.
    void this.deps.state.update(chatContextManifestsKey(agentId), kept);
    if (agentId === this.selectedAgentId || delegation?.coordinatorId === this.selectedAgentId) {
      this.postState();
    }
  }

  private loadContextManifests(agentId: string): ChatContextManifestItem[] {
    const cached = this.contextManifests.get(agentId);
    if (cached) return cached;
    const restored = deserializeContextManifests(this.deps.state.get(chatContextManifestsKey(agentId)));
    this.contextManifests.set(agentId, restored);
    return restored;
  }

  private clearContextManifests(agentId: string): void {
    this.contextManifests.set(agentId, []);
    void this.deps.state.update(chatContextManifestsKey(agentId), undefined);
  }

  /**
   * Say that a compaction started, before anything is known about how it ends.
   *
   * Compaction calls a summarizer model, so it can run for many seconds. Until now the transcript said
   * nothing for that whole time and then printed a result — the same silence that made an unlabelled
   * control read as broken. A user who pressed a button is owed an acknowledgement immediately, not an
   * outcome eventually. (Owner, 2026-08-11.)
   */
  beginCompaction(agentId: string): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || this.pendingCompactions.has(agentId)) {
      return;
    }
    const id = `compacting-${Date.now()}`;
    const markers = this.compactionMarkers.get(agentId) ?? [];
    markers.push({
      kind: 'marker',
      id,
      ts: new Date().toISOString(),
      seq: this.allocateSeq(agentId),
      text: 'Compacting older turns into a summary…',
    });
    this.compactionMarkers.set(agentId, trimTransientItems(markers));
    this.pendingCompactions.set(agentId, id);
    if (agentId === this.selectedAgentId) {
      this.postState();
    }
  }

  /** Remove the in-progress marker. Always runs, including when the compaction failed or threw. */
  endCompaction(agentId: string): void {
    const id = this.pendingCompactions.get(agentId);
    if (!id) {
      return;
    }
    this.pendingCompactions.delete(agentId);
    const markers = (this.compactionMarkers.get(agentId) ?? []).filter((marker) => marker.id !== id);
    this.compactionMarkers.set(agentId, markers);
    if (agentId === this.selectedAgentId) {
      this.postState();
    }
  }

  /**
   * Run a compaction the user asked for, from any surface.
   *
   * Both the composer button and the palette command land here, so the transcript behaves identically
   * whichever one is used — the same reason the outcome sentence lives in one function.
   */
  async runCompaction(agentId: string): Promise<void> {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    this.beginCompaction(agentId);
    try {
      await this.deps.compactContext?.(agentId);
    } finally {
      this.endCompaction(agentId);
    }
  }

  /**
   * v0.9.90: show one compaction receipt in the agent's chat, once per operation across reloads and state
   * pushes. The summary, when the route exposes one, is attached collapsed; it is context, never evidence.
   */
  postCompactionReceipt(agentId: string, receiptId: string, text: string, summary: string | undefined, conversation?: string): boolean {
    return this.postRuntimeNoticeOnce(agentId, `compaction:${receiptId}`, text, {
      ...(summary?.trim() ? { compactionSummary: summary } : {}),
      handoffConversation: conversation,
    });
  }

  /**
   * Say, in the transcript, that the agent just learned its own ceiling.
   *
   * Silently shrinking the window would leave the user watching compaction fire for reasons they cannot
   * see. This marker is the difference between "the tool changed its mind" and "the provider refused a
   * request this size, so the tool believes it now".
   */
  appendContextWindowMarker(agentId: string, model: string, tokens: number): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    const markers = this.compactionMarkers.get(agentId) ?? [];
    markers.push({
      kind: 'marker',
      id: `ctxwindow-${Date.now()}-${markers.length}`,
      ts: new Date().toISOString(),
      seq: this.allocateSeq(agentId),
      text: `${model} refused a request for size. UnodeAi will use about ${tokens.toLocaleString()} tokens as the `
        + 'compaction window for this model and connection in this session.',
    });
    this.compactionMarkers.set(agentId, trimTransientItems(markers));
    if (agentId === this.selectedAgentId) {
      this.postState();
    }
  }

  /** Display name of the currently selected agent (for confirmation prompts), or undefined if none. */
  getSelectedAgentName(): string | undefined {
    return this.selectedAgentId ? this.agentName(this.selectedAgentId) : undefined;
  }

  /** Id of the currently selected chat agent (for the ⚡ Solo/team toggle), or undefined if none. */
  getSelectedAgentId(): string | undefined {
    return this.selectedAgentId || undefined;
  }

  /** The existing chat mode, shared with the host's effective autonomy projection. */
  getAgentMode(agentId: string): ChatMode {
    return this.currentMode(agentId);
  }

  /**
   * Put user-selected editor text into the currently selected conversation without sending a turn.
   * A state-carried revision survives opening a new Workbench webview; the webview acknowledges it so a
   * later refresh never re-inserts text the user has already sent or edited.
   */
  insertIntoSelectedComposer(text: string): boolean {
    this.syncAgents();
    const agentId = this.selectedAgentId;
    if (!agentId || !this.agentIds.has(agentId) || !text.trim()) {
      return false;
    }
    this.composerInsertion = { agentId, text, revision: ++this.composerInsertionSeq };
    this.openWorkbench(false);
    this.postState('now');
    return true;
  }

  /** v0.9.110 H1 (design §5): Task history opens in the Workbench, the existing container, not a page of its own. */
  openTaskHistory(): void {
    this.syncAgents();
    this.taskHistoryRequest++;
    this.openWorkbench(false);
    this.postState('now');
  }

  /** v0.9.110 H1: an answer of the Task history controller, to the Workbench that shows the view. */
  postTaskHistory(message: unknown): void {
    this.postToContainer('workbench', { command: 'taskHistory', message });
  }

  /**
   * v0.9.110 H1: messages deleted from the task history leave the conversation this chat shows (by id, or by content
   * digest for a message written back by 0.9.109 without its id). Nothing else changes.
   */
  removeHistoryMessages(agentId: string, messageIds: ReadonlySet<string>, digests: ReadonlySet<string>, deletedRequestIds: ReadonlySet<string>): void {
    if (!this.presentation.hasTranscript(agentId) && this.deps.state.get(chatHistoryKey(agentId)) === undefined) return;
    const history = this.loadHistory(agentId);
    const kept = history.filter((message) => !(message.messageId && messageIds.has(message.messageId)) && !digests.has(legacyMessageDigest(message)));
    if (kept.length === history.length && !deletedRequestIds.size) return;
    const removed = history.filter(message => !kept.includes(message));
    for (const message of removed) this.noteProjectionDisposition(agentId, { id: "msg:" + message.seq, kind: "deleted" });
    const requestIds = new Set(removed.flatMap(message => message.requestId ? [message.requestId] : []));
    const turnIds = new Set(removed.flatMap(message => message.turnId ? [message.turnId] : []));
    const outcomeIds = new Set<string>(this.loadJobOutcomeAnchors(agentId).filter(entry => {
      const turnId = entry.state === 'anchored' ? entry.anchor.afterTurnId : entry.afterTurnId;
      return !!turnId && turnIds.has(turnId);
    }).map(anchorEntryId));
    const prior = this.projections.get(agentId)?.snapshot();
    for (const row of this.projectionRowsIncludingEarlier(prior?.orderedItems.map(item => item.row) ?? [])) {
      if ((row.kind === 'requestSummary' || row.kind === 'jobOutcome') && row.requestId && deletedRequestIds.has(row.requestId)) {
        let ids = this.deletedRequestRows.get(agentId);
        if (!ids) this.deletedRequestRows.set(agentId, ids = new Set());
        ids.add(transcriptRowId(row));
      }
      if ((row.kind === 'requestSummary' || row.kind === 'jobOutcome') && row.requestId && requestIds.has(row.requestId)
        || row.kind === 'requestSummary' && turnIds.has(row.view.terminalTurnId)
        || row.kind === 'jobOutcome' && outcomeIds.has(row.id)) {
        this.noteProjectionDisposition(agentId, { id: transcriptRowId(row), kind: 'deleted' });
      }
    }
    if (removed.length) {
      this.presentation.replaceTranscript(agentId, kept);
      this.writeProjection(agentId, serializeChatHistory(kept));
    }
    if (agentId === this.selectedAgentId) this.postState('now');
  }

  /**
   * v0.9.106 (first use): put text into one agent's message box, on the person's own action ("Move to message box").
   * Like an editor selection, it is added to what the box holds and never sent.
   */
  insertIntoComposer(agentId: string, text: string, container?: ChatContainer): boolean {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || !text.trim()) return false;
    this.selectAgent(agentId);
    this.composerInsertion = { agentId, text, revision: ++this.composerInsertionSeq, container };
    if (container === 'workbench') {
      if (this.workbenchPanel?.visible) this.takeFocusBack(container);
      else this.openWorkbench(false);
    } else if (container === 'sidebar') {
      if (this.sidebarView) this.sidebarView.show(false);
      else void vscode.commands.executeCommand('unode.chat.focus').then(undefined, () => undefined);
    }
    this.postState('now');
    return true;
  }

  /**
   * v0.9.106 (first use): admit the first goal as the receiver's task through the same steps as Send: the user message
   * is added to its conversation, it is marked running, and the host's send starts the turn. Called only by a start
   * button's start, once, after its agents were created. True, or the reason it was refused.
   */
  admitFirstUseTask(agentId: string, text: string, requestId: string): true | string {
    this.syncAgents();
    const goal = text.trim();
    if (!goal) return 'Your goal is empty. It was not sent.';
    if (!this.agentIds.has(agentId)) return UNKNOWN_AGENT_REASON;
    const handoffHold = this.deps.handoffAdmissionReason?.(agentId);
    if (handoffHold) return handoffHold;
    if (this.runningAgentIds.has(agentId)) return 'The agent is already working. Your goal is in its message box; send it when you want.';
    if (agentId !== this.selectedAgentId) {
      this.selectedAgentId = agentId;
      this.deps.draftMirror?.setSelected(agentId);
      this.loadHistory(agentId);
      this.deps.onSelectAgent?.(agentId);
    }
    const turnEpoch = this.bumpTurnEpoch(agentId);
    this.modes.set(agentId, 'act');
    // The request identity is stored with the user message, in the same write that records the admission; a reload
    // finds the admission by it.
    const task = newTaskRef();
    this.append(agentId, { role: 'user', text: goal, ts: new Date().toISOString(), turnEpoch, requestId }, task);
    if (this.markRunning(agentId)) {
      this.queueTurnStarted(agentId);
    }
    this.deps.send(agentId, goal, 'act', [], turnEpoch, task);
    this.postState('now');
    return true;
  }

  /**
   * v0.9.106 (first use): the conversation holds the user message a start admitted under `requestId`. By identity only:
   * the same text typed by the person is a different request. A message trimmed out of the conversation window reads
   * as not admitted, which hands the goal back unsent and never sends it again by itself.
   */
  hasAdmittedRequest(agentId: string, requestId: string): boolean {
    if (!requestId) return false;
    return this.loadHistory(agentId).some((message) => message.role === 'user' && message.requestId === requestId);
  }

  /** v0.9.106 (first use): the visible chat page a hand-over goes to: the Workbench when it is shown, else the sidebar. */
  handoverContainer(): ChatContainer | undefined {
    if (this.workbenchPanel?.visible) return 'workbench';
    if (this.sidebarView?.visible) return 'sidebar';
    return undefined;
  }

  /** Focus the current step of the first-use page that was just shown. */
  focusFirstUse(container: ChatContainer): void {
    this.postToContainer(container, { command: 'focusFirstUse' });
  }

  /**
   * v0.9.99: the attachments a send names, as the turn carries them. A staged file is read from this view's own copy;
   * the bytes the host received decide its size. A file that cannot be taken is left out and named in `notes`, for
   * that file alone; the rest of the message goes. An image too large for one model request goes, and is named too.
   */
  private admitComposerAttachments(scope: string, inputs: readonly UserAttachmentInput[], parseErrors: readonly string[], pmComposer: boolean): {
    attachments: UserAttachment[];
    notes: string[];
  } {
    const attachments: UserAttachment[] = [];
    const notes = parseErrors.map((error) => `${error.replace(/\.$/, '')}; it was not sent.`);
    let copyBudget = this.attachmentStaging.memoryBudget();
    for (const input of inputs) {
      if (!isStagedAttachmentReference(input)) {
        attachments.push(input);
        continue;
      }
      const taken = this.attachmentStaging.take(scope, input.uploadId, copyBudget);
      if (!taken.ok) {
        notes.push(`${input.name} was not sent: ${taken.reason}.`);
        continue;
      }
      try {
        const attachment = userAttachmentFromStagedBytes(input, taken.bytes, pmComposer);
        attachments.push(taken.reducedImage ? { ...attachment, reducedImage: taken.reducedImage } : attachment);
        copyBudget -= taken.reducedImage?.size ?? 0;
      } catch (error) {
        notes.push(`${input.name} was not sent: ${isMemoryError(error)
          ? memoryReason(taken.bytes.byteLength, this.attachmentStaging.memoryBudget())
          : 'UnodeAi could not read its copy of it. Attach it again'}.`);
      }
    }
    // v0.9.99: files that together exceed what this window can safely hold at once still go; the record says so.
    const budget = this.attachmentStaging.memoryBudget();
    const together = attachments.reduce((sum, attachment) => sum + (attachment.size ?? 0), 0);
    if (attachments.length > 1 && together > budget) {
      notes.push(combinedSizeWarning('The files of this message', together, budget));
    }
    for (const image of attachments) {
      if (image.kind !== 'image' || imageFitsInline(image)) continue;
      if (image.imageOmission) {
        notes.push(image.name + ' was left out of the model request because ' + image.imageOmission + '.');
        continue;
      }
      notes.push(`${image.name} (${attachmentSizeLabel(image.size ?? 0)}) was attached and exceeds the ${attachmentSizeLabel(MAX_INLINE_IMAGE_BYTES)} inline image limit. `
        + 'The agent did not see the image itself. With Write access, the agent can save the file to the workspace to work on it.');
    }
    return { attachments, notes };
  }

  /** Post a UnodeAi notice into an agent's chat transcript (in-panel, not an OS toast). Clears the
   *  agent's "running" state, because a notice is posted in PLACE of a turn — otherwise the composer
   *  would stay stuck on "Stop" with the input disabled (no turn_complete will ever arrive). */
  postNotice(agentId: string, text: string): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    this.markStopped(agentId);
    this.finalizeReasoning(agentId);
    // The notice follows whatever the turn already showed; it never replaces it (field finding F5).
    this.flushLiveMessage(agentId);
    this.clearLiveMarkdown(agentId);
    this.append(agentId, {
      role: 'agent', text, ts: new Date().toISOString(), fromName: 'UnodeAi', runtimeNotice: true,
    });
    if (agentId === this.selectedAgentId) {
      this.postState('now');
    }
  }

  /** Capture the initiating transcript before metadata awaits; never target the selected chat. */
  captureMetadataRedirect(agentId: string): import('../models/MetadataRedirectNotice').MetadataRedirectReporter {
    const generation = this.generations.get(agentId) ?? 0;
    const conversation = this.deps.visibleConversation?.(agentId);
    return (connectionId, notice) => {
      this.syncAgents();
      if (!this.agentIds.has(agentId) || generation !== (this.generations.get(agentId) ?? 0)
        || conversation !== this.deps.visibleConversation?.(agentId)) return;
      const prefix = 'metadata-redirect:' + connectionId + '/';
      const text = metadataRedirectText(notice);
      const history = this.loadHistory(agentId);
      let slots = this.metadataRedirectKeys.get(agentId);
      if (!slots || slots.conversation !== conversation) {
        const saved = this.deps.state.get<{ conversation?: string; connectionIds?: unknown }>(CHAT_METADATA_REDIRECT_KEYS_PREFIX + agentId);
        const ids = saved?.conversation === conversation && Array.isArray(saved?.connectionIds)
          ? saved.connectionIds.filter((id): id is string => typeof id === 'string') : [];
        slots = { conversation, keys: new Set(ids) };
        this.metadataRedirectKeys.set(agentId, slots);
      }
      const existing = history.find(item => item.noticeKey?.startsWith(prefix) && item.handoffConversation === conversation);
      const remember = (): void => {
        if (slots.keys.has(connectionId)) return;
        slots.keys.add(connectionId);
        void this.deps.state.update(CHAT_METADATA_REDIRECT_KEYS_PREFIX + agentId, { conversation, connectionIds: [...slots.keys] });
      };
      if (!existing) {
        // A FIFO-trimmed notice is still a notice this conversation already received.
        if (slots.keys.has(connectionId)) return;
        const noticeKey = prefix + randomUUID();
        remember();
        this.append(agentId, { role: 'agent', text, ts: new Date().toISOString(), fromName: 'UnodeAi', runtimeNotice: true, noticeKey });
      } else {
        remember();
        if (existing.text === text || !this.patchHistoryMessage(agentId, existing, { text })) return;
      }
      if (agentId === this.selectedAgentId) this.postState();
    };
  }

  /** Append a host-observed runtime event without ending the active turn. */
  postRuntimeNotice(agentId: string, text: string, liveDetail?: string, urgency: 'ordinary' | 'now' = 'ordinary'): boolean {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) return false;
    const noticeKey = `runtime:${randomUUID()}`;
    if (liveDetail) this.liveRuntimeDetails.set(agentId, { noticeKey, text: liveDetail });
    this.append(agentId, { role: 'agent', text, ts: new Date().toISOString(), fromName: 'UnodeAi', runtimeNotice: true,
      noticeKey });
    if (agentId === this.selectedAgentId) this.postState(urgency);
    return true;
  }

  private readonly liveRuntimeDetails = new Map<string, { noticeKey: string; text: string }>();
  private readonly pendingCodexReviews = new Map<string, { agentId: string; choose: () => void }>();

  offerCodexReviewChoice(agentId: string, choose: () => void): () => void {
    const id = randomUUID();
    this.pendingCodexReviews.set(id, { agentId, choose });
    this.postState('now');
    return () => { if (this.pendingCodexReviews.delete(id)) this.postState('now'); };
  }

  postCodexReviewReceipt(agentId: string, receipt: import('../backend/CodexReview').CodexReviewReceipt,
    activity?: import('../backend/CodexReview').CodexReviewActivity): void {
    const key = 'codex-review:' + receipt.usageUnitId;
    if (!activity) {
      this.postRuntimeNoticeOnce(agentId, key, 'Automatic review allowed this command.', {
        codexReview: { kind: 'receipt', receipt },
      });
      return;
    }
    const message = this.loadHistory(agentId).find(item => item.noticeKey === key);
    if (message && this.patchHistoryMessage(agentId, message, {
      codexReview: { kind: 'receipt', receipt, activityId: activity.callId, exitCode: activity.exitCode },
    })) this.postState();
  }

  /**
   * v0.9.89: append a host notice exactly once per `noticeKey`, across reloads and state pushes. It never ends
   * or marks the active turn stopped and never enters model context. Returns false when it was already shown
   * or the agent's chat no longer exists.
   */
  postRuntimeNoticeOnce(
    agentId: string,
    noticeKey: string,
    text: string,
    extra?: Pick<ChatHistoryMessage, 'compactionSummary' | 'handoffConversation' | 'codexReview'>,
    urgency: 'ordinary' | 'now' = 'ordinary',
  ): boolean {
    this.syncAgents();
    if (!this.agentIds.has(agentId) || !noticeKey || !text.trim()) return false;
    const stateKey = `${CHAT_NOTICE_KEYS_PREFIX}${agentId}`;
    const shown = this.deps.state.get<unknown>(stateKey);
    const keys = Array.isArray(shown) ? shown.filter((key): key is string => typeof key === 'string') : [];
    if (keys.includes(noticeKey) || this.loadHistory(agentId).some((message) => message.noticeKey === noticeKey)) {
      return false;
    }
    void this.deps.state.update(stateKey, [...keys, noticeKey].slice(-CHAT_NOTICE_KEYS_KEPT));
    this.append(agentId, {
      role: 'agent', text, ts: new Date().toISOString(), fromName: 'UnodeAi', runtimeNotice: true, noticeKey, ...extra,
    });
    if (agentId === this.selectedAgentId) this.postState(urgency);
    return true;
  }

  exportSelected(): { agent: ChatTranscriptAgent; messages: ChatHistoryMessage[] } | undefined {
    const agents = this.syncAgents();
    const agent = agents.find((a) => a.id === this.selectedAgentId);
    if (!agent) {
      return undefined;
    }
    return {
      agent: { id: agent.id, name: agent.name, role: agent.role },
      // v0.9.97: the folders a reply's links are read against describe this computer, not the conversation.
      messages: serializeChatHistory(this.loadHistory(agent.id)).map(withoutFileLinkRoots),
    };
  }

  hasChatMessages(agentId: string): boolean {
    this.syncAgents();
    return this.agentIds.has(agentId) && this.loadHistory(agentId).length > 0;
  }

  /** `dropped`: the import left out older messages (the import file's own reading); otherwise judged by its length. */
  /** v0.9.104 (L4): the ids of this agent's request records and Job outcome entries, as resultCards names them. */
  private currentResultIds(agentId: string): string[] {
    let records: readonly RequestCloseoutRecordV1[] = [];
    if (this.deps.requestCloseouts) {
      try { records = this.deps.requestCloseouts(agentId); } catch { records = []; }
    }
    return [...new Set([...records.map((record) => record.recordId as string), ...this.loadJobOutcomeAnchors(agentId).map(anchorEntryId)])];
  }

  /** v0.9.104 (L4): the result ids this chat had when an import last replaced it. */
  private replacedResultIds(agentId: string): ReadonlySet<string> {
    const stored = this.deps.state.get(chatReplacedAtKey(agentId));
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : []);
  }

  importToSelected(messages: ChatHistoryMessage[], dropped = false, reason: 'import' | 'archive-restore' = 'import'): boolean {
    this.syncAgents();
    return this.importToAgent(this.selectedAgentId, messages, dropped, reason);
  }

  importToAgent(agentId: string, messages: ChatHistoryMessage[], dropped = false, reason: 'import' | 'archive-restore' = 'import'): boolean {
    const agent = this.syncAgents().find((a) => a.id === agentId);
    if (!agent) {
      return false;
    }
    this.bumpTurnEpoch(agent.id);
    this.endReplySuggestion('clear', { agentId: agent.id });
    // v0.9.104 (L4): the results this chat has now are not waiting for a reply in it from here on.
    void this.deps.state.update(chatReplacedAtKey(agent.id), this.currentResultIds(agent.id));
    this.clearInterruptionDetails(agent.id);
    this.clearOutcomeRepairsForAgent(agent.id);
    // v0.9.103 (Codex's audit of a499ced2, finding 3): the page keeps each rendered message under its sequence. Imported
    // messages are numbered after every sequence this chat has used, in the import's order, so none can take the number
    // of a message it replaces and be shown as that old message.
    const previous = this.loadHistory(agent.id);
    const floor = Math.max(this.nextSeqs.get(agent.id) ?? 0,
      ...previous.map((message) => (typeof message.seq === 'number' && Number.isFinite(message.seq) ? message.seq + 1 : 0)));
    // v0.9.110: an imported message is new in this workspace's history, whatever id its file carried.
    const renumbered = messages.map((message, index) => ({ ...message, handoffConversation: undefined, seq: floor + index, messageId: randomUUID() }));
    // An imported reply's folders were another computer's: its links are read against this workspace instead.
    const next = serializeChatHistory(renumbered.map(withoutFileLinkRoots));
    this.presentation.replaceTranscript(agent.id, next);
    this.clearLiveMarkdown(agent.id);
    this.reasoningItems.delete(agent.id);
    this.toolActivities.delete(agent.id);
    this.todos.delete(agent.id);
    this.compactionMarkers.delete(agent.id);
    // v0.9.103 (6.2): the cards described the turns that were replaced.
    this.clearContextManifests(agent.id);
    void this.deps.state.update(trimmedReplyTurnsKey(agent.id), undefined);
    this.markHistoryTrimmed(agent.id, dropped || messages.length > CHAT_HISTORY_LIMIT);
    this.resetTranscriptProjection(agent.id);
    this.absorbLegacyAdditions(agent.id);
    this.deps.history?.viewReplaced(agent.id, reason, next);
    this.writeProjection(agent.id, next);
    void this.deps.state.update(chatToolsKey(agent.id), undefined);
    void this.deps.state.update(chatReasoningKey(agent.id), undefined);
    // v0.9.103 (6.2): the imported rows bring their own sequences. A row added later is numbered after every one of
    // them, and after every number this chat gave before, so it never lands above the imported conversation.
    const given = this.nextSeqs.get(agent.id) ?? 0;
    this.initializedSeqs.delete(agent.id);
    this.initializeSeqs(agent.id);
    this.nextSeqs.set(agent.id, Math.max(given, this.nextSeqs.get(agent.id) ?? 0));
    this.postState('now');
    return true;
  }

  setCompact(compact = !this.compact): boolean {
    this.compact = compact;
    this.postState('now');
    return this.compact;
  }

  /** One-click clear of the CURRENTLY selected agent's chat transcript (keeps it selected). */
  clearSelectedAgent(): void {
    const agentId = this.selectedAgentId;
    if (!agentId) {
      return;
    }
    this.wipeAgentView(agentId);
    this.postState('now');
  }

  /**
   * Archive the CURRENTLY selected agent's transcript: save it to the durable archive store, then
   * wipe it from the live panel (like clear, but recoverable via "View Archived Chats"). Returns the
   * number of messages archived (0 when there's nothing to archive / no selection).
   */
  archiveSelectedAgent(): number {
    const agentId = this.selectedAgentId;
    if (!agentId) {
      return 0;
    }
    const messages = this.loadHistory(agentId);
    if (messages.length === 0) {
      return 0;
    }
    const agent = this.syncAgents().find((a) => a.id === agentId);
    const entry: ArchivedChat = {
      id: makeArchiveId(),
      agentId,
      agentName: agent?.name ?? this.agentName(agentId),
      role: agent?.role,
      archivedAt: new Date().toISOString(),
      messages: serializeChatHistory(messages),
    };
    const list = deserializeArchives(this.deps.state.get(CHAT_ARCHIVE_KEY));
    void this.deps.state.update(CHAT_ARCHIVE_KEY, serializeArchives([entry, ...list]));
    this.wipeAgentView(agentId, 'archive');
    this.postState('now');
    return messages.length;
  }

  /** v0.9.110 (Delete all): every archived chat of this workspace is removed. Returns how many there were. */
  async deleteAllArchivedChats(): Promise<number> {
    const count = deserializeArchives(this.deps.state.get(CHAT_ARCHIVE_KEY)).length;
    // Awaited, and written even when none is listed, so deleting again also stores a removal whose write failed.
    await this.deps.state.update(CHAT_ARCHIVE_KEY, undefined);
    return count;
  }

  /** Archived chats (newest first), for the picker. */
  listArchivedChats(): ArchivedChat[] {
    return deserializeArchives(this.deps.state.get(CHAT_ARCHIVE_KEY));
  }

  /** Messages currently held for an agent (used to confirm before a restore would replace them). */
  getMessageCount(agentId: string): number {
    return this.loadHistory(agentId).length;
  }

  /**
   * Restore an archived chat back into its agent and select it. Removes the entry from the archive
   * (it's now live again). Fails if the agent is no longer in the team, or the id is unknown.
   */
  restoreArchive(id: string): { ok: boolean; reason?: 'not-found' | 'agent-gone' } {
    const list = this.listArchivedChats();
    const entry = list.find((a) => a.id === id);
    if (!entry) {
      return { ok: false, reason: 'not-found' };
    }
    this.syncAgents();
    if (!this.agentIds.has(entry.agentId)) {
      return { ok: false, reason: 'agent-gone' };
    }
    this.selectedAgentId = entry.agentId;
    // v0.9.96: a choice the user made, saved like one made in the agent menu (see rosterLoaded).
    this.deps.draftMirror?.setSelected(entry.agentId);
    this.deps.onSelectAgent?.(entry.agentId);
    this.importToSelected(entry.messages, false, 'archive-restore'); // sets history + posts state
    void this.deps.state.update(CHAT_ARCHIVE_KEY, serializeArchives(list.filter((a) => a.id !== id)));
    return { ok: true };
  }

  /**
   * v0.9.99: a Stop of the person ends the Sends waiting in either composer for their files, for these agents or all,
   * also one whose click has not reached the host yet. The composer keeps their text and files.
   */
  stopWaitingSends(agentIds: readonly string[] | 'all'): void {
    if (agentIds === 'all' || agentIds.includes(this.selectedAgentId)) { this.deps.voiceInput?.cancel(); this.endVoiceAttempts(); }
    const stopGeneration = this.cancellationPoint(agentIds, 'stop');
    const message: ChatWebviewOutboundMessage = agentIds === 'all'
      ? { command: 'sendWaitingStopped', all: true, stopGeneration }
      : { command: 'sendWaitingStopped', agentIds: [...agentIds], stopGeneration };
    this.postToContainer('sidebar', message);
    this.postToContainer('workbench', message);
  }

  private cancellationPoint(agentIds: readonly string[] | 'all', kind: CancellationKind): number {
    const point = { generation: ++this.stopGeneration, kind };
    if (agentIds === 'all') this.allCancelledAt = point;
    else for (const agentId of agentIds) this.agentCancelledAt.set(agentId, point);
    // v0.9.110: a Stop, a clear or a removal ends the suggestion of those agents, and a late one is not shown.
    const reason: SuggestionDismissReason = kind === 'stop' ? 'stop' : 'clear';
    if (agentIds === 'all') this.endReplySuggestion(reason);
    else for (const agentId of agentIds) this.endReplySuggestion(reason, { agentId });
    this.withdrawRequestContinues(agentIds);
    return point.generation;
  }

  /**
   * v0.9.101 (§4.2): a Stop, a cleared chat or a removed agent withdraws a Continue its access items still offer. Only
   * a request the person sends again goes on; the host's handler would refuse the click anyway.
   */
  private withdrawRequestContinues(agentIds: readonly string[] | 'all'): void {
    for (const record of this.outcomeRepairs.values()) {
      if (record.category !== 'path-access' || record.action?.kind !== 'continue-request') continue;
      if (agentIds !== 'all' && !agentIds.includes(record.sessionId)) continue;
      record.state = 'invoked';
      record.action = undefined;
      record.retry = async () => false;
      record.detail = `${record.detail.split('\n\n')[0]}\n\nContinue was withdrawn: the agent was stopped, or its conversation was cleared. To go on, send your request again.`;
      this.postOutcomeRepairState(record);
    }
  }

  /** The latest cancellation point of this agent that the composer had not observed when Send was pressed. */
  private crossedCancellation(agentId: string, stopSeen: number): CancellationPoint | undefined {
    const own = this.agentCancelledAt.get(agentId);
    const latest = own && own.generation > this.allCancelledAt.generation ? own : this.allCancelledAt;
    return latest.generation > stopSeen ? latest : undefined;
  }

  /** A pending scope choice observes the same Stop/Clear/removal points as a pending composer Send. */
  captureScopeDecision(agentId: string): () => boolean {
    this.syncAgents();
    const observed = this.stopGeneration;
    return () => this.agentIds.has(agentId) && !this.crossedCancellation(agentId, observed);
  }

  /** Consume the waiting intent and check cancellation immediately before admission. */
  private composerSendRefusal(source: ChatContainer | undefined, agentId: string, intentId: string | undefined, stopSeen: number | undefined)
    : { clause: ComposerSendRejection['clause']; reason: string } | undefined {
    // Every cancellation of a held intent (a Stop, a clear, a removal) is also a cancellation point, so the point
    // decides; the intent's own entry only proves it is held and is ended here, once.
    let held: { preparation?: UserRequestPreparation } | undefined;
    if (intentId !== undefined) {
      const key = waitingSendKey(source, intentId);
      held = this.waitingSends.get(key);
      this.endWaitingSend(key);
    }
    const crossed = stopSeen === undefined ? undefined : this.crossedCancellation(agentId, stopSeen);
    if (crossed) return { clause: 'stopped', reason: CANCELLED_BEFORE_SENDING[crossed.kind] };
    if (intentId !== undefined && (!held || stopSeen === undefined)) return { clause: 'unknown-intent', reason: INTENT_NOT_HELD };
    return undefined;
  }

  private endWaitingSend(key: string): void {
    this.endedSendIntents.add(key);
    this.waitingSends.get(key)?.preparation?.end();
    this.waitingSends.delete(key);
  }

  private endWaitingSends(source: ChatContainer): void {
    for (const [key, waiting] of [...this.waitingSends]) {
      if (waiting.source === source) this.endWaitingSend(key);
    }
  }

  /** Drop every in-memory + persisted trace of an agent's live transcript (shared by clear/archive). */
  private wipeAgentView(agentId: string, reason: 'clear' | 'archive' = 'clear'): void {
    this.deps.voiceInput?.cancel();
    this.endVoiceAttempts();
    this.clearInterruptionDetails(agentId);
    this.clearOutcomeRepairsForAgent(agentId);
    // Keep the bumped epoch for clear/archive: stale in-flight frames from the just-wiped turn must
    // stay fenced even though the agent remains on the team.
    this.bumpTurnEpoch(agentId);
    this.presentation.clearTranscript(agentId);
    this.clearLiveMarkdown(agentId);
    this.reasoningItems.delete(agentId);
    this.toolActivities.delete(agentId);
    this.todos.delete(agentId);
    this.compactionMarkers.delete(agentId);
    void this.deps.state.update(trimmedReplyTurnsKey(agentId), undefined);
    this.clearContextManifests(agentId);
    this.markHistoryTrimmed(agentId, false);
    this.clearSoloSuggestionsForAgent(agentId);
    this.resetTranscriptProjection(agentId);
    this.clearJobOutcomeAnchors(agentId);
    this.clearRequestSummaries(agentId);
    // v0.9.110: the conversation leaves the view; it stays readable in the task history.
    this.absorbLegacyAdditions(agentId);
    this.deps.history?.viewReplaced(agentId, reason, []);
    this.writeProjection(agentId, undefined);
    void this.deps.state.update(chatReplacedAtKey(agentId), undefined);
    void this.deps.state.update(chatToolsKey(agentId), undefined);
    void this.deps.state.update(chatReasoningKey(agentId), undefined);
    try {
      if (this.deps.retirePreparing?.(agentId)) this.markStopped(agentId);
    } catch { /* clearing a conversation never fails on a message still being prepared */ }
    try { this.deps.forgetFileAccessNotices?.(agentId); } catch { /* nor on a notice not told yet */ }
    // v0.9.99: a message to this conversation that its composer sent before it observed the clear is not sent late.
    this.cancellationPoint([agentId], 'clear');
  }

  clearAgent(agentId: string): void {
    if (agentId === this.selectedAgentId) { this.deps.voiceInput?.cancel(); this.endVoiceAttempts(); }
    if (agentId === this.delegationPartsAgent) {
      this.delegationParts.clear();
      this.delegationPartsAgent = undefined;
    }
    // v0.9.99: a message to the removed agent is not sent late, also not to a later agent with the same id.
    this.cancellationPoint([agentId], 'removed');
    this.clearInterruptionDetails(agentId);
    this.clearOutcomeRepairsForAgent(agentId);
    // The agent is gone: its saved draft goes, and a later agent with the same id cannot inherit it.
    this.deps.draftMirror?.removeAgent(agentId);
    this.bumpTurnEpoch(agentId);
    this.turnEpochs.delete(agentId);
    this.responseRetries.delete(agentId);
    this.presentation.clearTranscript(agentId);
    this.clearLiveMarkdown(agentId);
    this.reasoningItems.delete(agentId);
    this.toolActivities.delete(agentId);
    this.todos.delete(agentId);
    this.compactionMarkers.delete(agentId);
    void this.deps.state.update(trimmedReplyTurnsKey(agentId), undefined);
    this.clearContextManifests(agentId);
    this.markHistoryTrimmed(agentId, false);
    this.clearSoloSuggestionsForAgent(agentId);
    this.markStopped(agentId);
    this.resetTranscriptProjection(agentId);
    this.clearJobOutcomeAnchors(agentId);
    this.clearRequestSummaries(agentId);
    this.absorbLegacyAdditions(agentId);
    this.deps.history?.viewReplaced(agentId, 'agent-removed', []);
    this.writeProjection(agentId, undefined);
    void this.deps.state.update(chatReplacedAtKey(agentId), undefined);
    void this.deps.state.update(chatToolsKey(agentId), undefined);
    void this.deps.state.update(chatReasoningKey(agentId), undefined);
    if (this.selectedAgentId === agentId) {
      this.selectedAgentId = '';
    }
    this.refresh();
  }

  dispose(): void {
    this.interruptionDetails.clear();
    this.reportActions.clear();
    this.gatewayRepairs.clear();
    this.disposed = true;
    clearTimeout(this.statePostTimer);
    this.statePostTimer = undefined;
    this.pendingStatePost = undefined;
    this.attachmentStaging.dispose();
    this.replyDisposer();
    // Release any in-flight approval waiters as a deny so a torn-down panel never hangs the agent.
    this.approvals.denyAll();
    for (const timer of this.liveMessageTimers.values()) {
      clearTimeout(timer);
    }
    for (const timer of this.liveReasoningTimers.values()) {
      clearTimeout(timer);
    }
    this.liveMessageTimers.clear();
    this.liveReasoningTimers.clear();
    this.disposeSidebarView();
    this.disposeWorkbenchPanel();
  }

  private onMessage(raw: unknown, source?: ChatContainer): void {
    const parsed = parseChatWebviewInboundMessage(raw);
    if (!parsed.ok) {
      this.recordRejectedWebviewMessage(parsed.reason);
      return;
    }
    const previous = this.handlingPageMessage;
    this.handlingPageMessage = true;
    try {
      this.dispatchPageMessage(parsed.message, source);
    } finally {
      this.handlingPageMessage = previous;
    }
  }

  private dispatchPageMessage(msg: ChatWebviewInboundMessage, source?: ChatContainer): void {
    if (msg.command === 'chatPageVisibility') {
      const page = source && this.projectionPages.get(source);
      if (!source || !page || page.page !== msg.page) return;
      const wasVisible = this.chatSurfaceVisible(source);
      if (msg.hidden) {
        this.documentHidden.set(source, msg.page);
        this.pausePostsIfHidden();
      } else {
        this.documentHidden.delete(source);
        if (!wasVisible && this.chatSurfaceVisible(source)) {
          page.revision = -1;
          this.postState('now');
        }
      }
      return;
    }
    if (msg.command.startsWith('firstUse') && 'page' in msg
      && (!source || this.projectionPages.get(source)?.page !== msg.page || !this.voiceVisible(source))) return;
    if (msg.command === 'firstUseOpenFolder' || msg.command === 'firstUseManageTrust') {
      const workspace = this.deps.firstUse?.view()?.workspace;
      if (msg.command === 'firstUseOpenFolder' && workspace === 'folder') void vscode.commands.executeCommand('workbench.action.files.openFolder');
      if (msg.command === 'firstUseManageTrust' && workspace === 'trust') void vscode.commands.executeCommand('workbench.trust.manage');
      return;
    }
    if (msg.command === 'repairLiveError') {
      if (!source || this.projectionPages.get(source)?.page !== msg.page || !this.voiceVisible(source)) return;
      const action = [...this.gatewayRepairs.values()].find(item => item.action.id === msg.id && item.agentId === this.selectedAgentId);
      if (action && this.loadHistory(action.agentId).some(item => item.isError && item.interruption
        && item.turnId === action.turnId && item.turnEpoch === action.epoch)) action.open();
      return;
    }
    if (msg.command === 'firstUseShowSidebar' || msg.command === 'firstUseOpenSettings') {
      if (this.deps.firstUse?.view()?.readyStrip) {
        void vscode.commands.executeCommand(msg.command === 'firstUseShowSidebar' ? 'unode.showTeamPanel' : 'unode.openSettings');
      }
      return;
    }
    if (msg.command === 'firstUseShowWorkbench') {
      if (source === 'sidebar' && this.deps.firstUse?.view()?.active) {
        this.openWorkbench(false);
        this.focusFirstUse('workbench');
      }
      return;
    }
    if (msg.command === 'reportLiveError') {
      if (!source || this.projectionPages.get(source)?.page !== msg.page || !this.voiceVisible(source)) return;
      const actions = this.reportActions.get(this.selectedAgentId);
      const action = actions && [...actions.values()].find(item => item.id === msg.id);
      if (action && this.loadHistory(this.selectedAgentId).some(item => item.interruption
        && item.turnId === action.turnId && item.turnEpoch === action.epoch)) action.open();
      return;
    }
    if (msg.command === 'copyChatText') {
      // The page already holds this projected text. The clipboard service writes
      // on the VS Code client, not into an embedded webview's clipboard context.
      // Never read the clipboard, open paths, or resolve any additional content.
      if (!source) return;
      const reply = (ok: boolean) => {
        this.postToContainer(source, { command: 'copyChatTextResult', page: msg.page, id: msg.id, ok });
      };
      // A click can arrive after the view loses visibility. Page identity, rather than visibility,
      // identifies its sender. A replacement page ignores acknowledgements for the previous page.
      if (this.projectionPages.get(source)?.page !== msg.page) {
        reply(false);
        return;
      }
      void (async () => {
        try {
          await vscode.env.clipboard.writeText(msg.text);
        } catch {
          reply(false);
          return;
        }
        reply(true);
      })();
      return;
    }
    if (msg.command === 'voiceKeySettings' || msg.command === 'voiceStart' || msg.command === 'voiceVisible' || msg.command === 'voiceHeartbeat'
      || msg.command === 'voiceStop' || msg.command === 'voiceTranscribe' || msg.command === 'voiceCancel') {
      if (!source || this.voiceGenerations.get(source) !== msg.generation || !this.voiceVisible(source)) return;
      const voice = this.deps.voiceInput;
      if (msg.command === 'voiceKeySettings') {
        const agentId = this.selectedAgentId;
        void voice?.availability(agentId).catch(() => undefined).then(availability => {
          if (this.voiceGenerations.get(source) !== msg.generation || !this.voiceVisible(source) || this.selectedAgentId !== agentId) return;
          if (availability?.keySettingsConnection) this.deps.openVoiceSettings?.(availability.keySettingsConnection);
          else void this.voiceAvailability(source, msg.generation);
        });
        return;
      }
      if (msg.command === 'voiceVisible' && !msg.sessionId) { void this.voiceAvailability(source, msg.generation); return; }
      if (!voice) return;
      if (msg.command === 'voiceStart') {
        if (msg.agentId !== this.selectedAgentId || msg.attempt <= (this.lastVoiceAttemptIds.get(source) ?? 0) || this.voiceAttempts.get(source)?.current()) return;
        this.lastVoiceAttemptIds.set(source, msg.attempt);
        this.endVoiceAttempt(source);
        const agentId = this.selectedAgentId;
        let lastPreview = -Infinity;
        let previewTimer: ReturnType<typeof setTimeout> | undefined;
        let pendingPreview: { id: string; text: string } | undefined;
        const attempt = {
          id: msg.attempt, sessionId: undefined as string | undefined, current: () => current(),
          clearPreview: () => {
            clearTimeout(previewTimer);
            previewTimer = undefined;
            pendingPreview = undefined;
          },
        };
        const epoch = this.deps.draftMirror?.epochsFor(new Set([agentId]))[agentId];
        const current = () => this.voiceAttempts.get(source) === attempt && this.voiceVisible(source) && this.voiceGenerations.get(source) === msg.generation
          && this.rosterKnown && this.selectedAgentId === agentId && this.deps.listAgents().some(agent => agent.id === agentId)
          && this.deps.draftMirror?.epochsFor(new Set([agentId]))[agentId] === epoch;
        const flushPreview = () => {
          const preview = pendingPreview;
          attempt.clearPreview();
          if (!preview || !current() || preview.id !== attempt.sessionId) return;
          lastPreview = performance.now();
          this.postToContainer(source, { command: 'voicePreview', generation: msg.generation, agentId, attempt: msg.attempt,
            sessionId: preview.id, text: preview.text });
        };
        this.voiceAttempts.set(source, attempt);
        void voice.start({ generation: msg.generation, agentId, current, update: update => {
          if (!current() || update.generation !== msg.generation || (attempt.sessionId && update.sessionId !== attempt.sessionId)) return;
          attempt.sessionId = update.sessionId;
          const { text, ...state } = update;
          if (['complete', 'error', 'idle'].includes(state.state)) this.endVoiceAttempt(source);
          if (text !== undefined && state.state === 'complete') this.postToContainer(source, { command: 'voiceResult', agentId, attempt: msg.attempt, ...state, text });
          else this.postToContainer(source, { command: 'voiceState', agentId, attempt: msg.attempt, ...state });
          if (state.state === 'error' || (state.state === 'complete' && !text)) this.deps.voiceNotice?.(state.state === 'error' ? 'warning' : 'information', state.status);
        }, preview: (id, text) => {
          if (!current() || id !== attempt.sessionId) return;
          pendingPreview = { id, text };
          const remaining = 250 - (performance.now() - lastPreview);
          if (remaining <= 0) flushPreview();
          else previewTimer ??= setTimeout(flushPreview, Math.ceil(remaining));
        } }).then(outcome => {
          if (!current() || outcome === 'starting') return;
          this.endVoiceAttempt(source);
          const hint = outcome === 'os-dictation' ? (this.deps.osDictation?.() ?? osDictationHint()) : undefined;
          const status = hint?.message ?? (outcome === 'needs-setup' ? 'Choose Voice input: Unode realtime, OS dictation, or Off.'
            : outcome === 'off' ? 'Voice input is Off.' : outcome === 'busy' ? 'Voice input is busy.' : 'Voice input is unavailable.');
          this.postToContainer(source, { command: 'voiceGuide', generation: msg.generation, agentId, attempt: msg.attempt, status, focus: hint?.supported === true });
          if (outcome === 'needs-setup' || outcome === 'off' || (hint && !hint.supported)) this.deps.openVoiceSettings?.();
          else this.deps.voiceNotice?.('information', status);
        }).catch(() => {
          if (!current()) return;
          this.endVoiceAttempt(source);
          this.postToContainer(source, { command: 'voiceGuide', generation: msg.generation, agentId, attempt: msg.attempt, status: 'Voice input is unavailable.', focus: false });
          this.deps.voiceNotice?.('warning', 'Voice input is unavailable.');
        });
      } else if (msg.command === 'voiceCancel' && !msg.sessionId) {
        const attempt = this.voiceAttempts.get(source);
        if (attempt && attempt.id === msg.attempt && attempt.current()) { voice.cancel(msg.generation, undefined, 'user'); this.endVoiceAttempt(source); }
      } else if (msg.sessionId) {
        const attempt = this.voiceAttempts.get(source);
        if (!attempt?.current() || attempt.sessionId !== msg.sessionId) return;
        if (msg.command === 'voiceVisible') voice.visible(msg.generation, msg.sessionId);
        else if (msg.command === 'voiceHeartbeat') voice.heartbeat(msg.generation, msg.sessionId);
        else if (msg.command === 'voiceStop') voice.stop(msg.generation, msg.sessionId);
        else if (msg.command === 'voiceTranscribe') return; // Legacy after-Stop route stays dormant.
        else { attempt.clearPreview(); voice.cancel(msg.generation, msg.sessionId, 'user'); }
      }
      return;
    }
    if (msg.command === 'send' || msg.command === 'sendWaiting' || msg.command === 'interrupt') { this.deps.voiceInput?.cancel(); this.endVoiceAttempts(); }
    if (msg.command === 'stopIdleForQueuedStart' || msg.command === 'openConcurrentAgentSetting') {
      const queued = source && this.deps.queuedStart?.(this.selectedAgentId);
      if (queued) {
        if (msg.command === 'openConcurrentAgentSetting') {
          void vscode.commands.executeCommand('workbench.action.openSettings', '@id:unode.maxConcurrentAgents');
        } else if (queued.idleAgents.some(({ id }) => id === msg.agentId)) {
          void vscode.commands.executeCommand('unode.agentStop', msg.agentId);
        } else {
          this.queuedStartBusyTarget = { queuedAgentId: this.selectedAgentId, targetId: msg.agentId };
          this.postState();
        }
      }
      return;
    }
    // v0.9.110: the composer's side of a reply suggestion. Ids are the host's own; nothing here sends a message.
    if (msg.command === 'replySuggestionStart') {
      if (source) this.startReplySuggestion(msg.offerId, msg.composerRevision, source);
      return;
    }
    if (msg.command === 'replySuggestionAccepted') {
      if (source) this.suggestionState.accepted(msg.opId, source, msg.composerRevision);
      return;
    }
    if (msg.command === 'replySuggestionDismiss') {
      if (source) this.endReplySuggestion(msg.reason, { view: source }, false);
      return;
    }
    if (msg.command === 'taskHistory') {
      // Only the Workbench shows Task history.
      if (source === 'workbench') this.deps.taskHistory?.handle(msg.message);
      return;
    }
    if (msg.command === 'dismissNotice') {
      this.dismissNotice(msg.agentId, msg.noticeKey);
      return;
    }
    if (msg.command === 'pickApprovalReviewer') {
      if (source && this.projectionPages.get(source)?.page === msg.page) {
        void this.deps.pickApprovalReviewer?.().catch(() => undefined);
      }
      return;
    }
    if (msg.command === 'codexReviewAction') {
      if (!source || this.projectionPages.get(source)?.page !== msg.page || !this.deps.codexReviewEnabled?.()) return;
      const choice = this.pendingCodexReviews.get(msg.id);
      if (choice && choice.agentId === this.selectedAgentId) choice.choose();
      else if (this.selectedAgentId && this.loadHistory(this.selectedAgentId).some(item => item.noticeKey === msg.id && item.codexReview)) {
        void this.deps.turnOffCodexReview?.();
      }
      return;
    }
    if (msg.command === 'attachmentPreflight') {
      const facts = this.attachmentStaging.preflight(attachmentScope(source), msg.uploadId);
      this.postToContainer(source, { command: 'attachmentPreflightResult', uploadId: msg.uploadId, facts });
      return;
    }
    if (msg.command === 'attachmentChunk') {
      // v0.9.99: one piece of a file the composer is attaching. Each view's uploads are its own.
      const bytes = Buffer.from(msg.data, 'base64');
      const kept = msg.copy ? this.attachmentStaging.appendCopy(attachmentScope(source), msg.uploadId, msg.index, msg.total, bytes, msg.copy)
        : this.attachmentStaging.append(attachmentScope(source), msg.uploadId, msg.index, msg.total, bytes);
      this.postToContainer(source, kept.ok
        ? { command: 'attachmentChunkAck', uploadId: msg.uploadId, index: msg.index, ...(msg.copy ? { copy: true as const } : {}), received: kept.received }
        : { command: 'attachmentChunkAck', uploadId: msg.uploadId, index: msg.index, ...(msg.copy ? { copy: true as const } : {}), error: kept.reason });
      return;
    }
    if (msg.command === 'attachmentDiscard') {
      this.attachmentStaging.discard(attachmentScope(source), msg.uploadId);
      return;
    }
    if (msg.command === 'sendWaiting') {
      // v0.9.99: the host takes the message from this click: it is being prepared, and a Stop of the person ends it.
      this.syncAgents();
      const key = waitingSendKey(source, msg.intentId);
      // A repeated notice of the same intent changes nothing.
      if (this.waitingSends.has(key) || this.endedSendIntents.has(key)) return;
      // A click whose composer had not observed a cancellation point of its agent is not taken late; the composer stops
      // waiting and keeps the message.
      const crossed = msg.stopSeen === undefined ? undefined : this.crossedCancellation(msg.agentId, msg.stopSeen);
      const refusal = !this.agentIds.has(msg.agentId) ? UNKNOWN_AGENT_REASON
        : crossed ? CANCELLED_BEFORE_SENDING[crossed.kind]
        : msg.stopSeen === undefined ? INTENT_NOT_HELD
        : undefined;
      if (refusal) {
        this.postToContainer(source, { command: 'sendWaitingStopped', intentId: msg.intentId, reason: refusal });
        return;
      }
      const preparation = this.deps.beginPreparation?.(msg.agentId);
      this.waitingSends.set(key, { source: attachmentScope(source), agentId: msg.agentId, preparation });
      preparation?.signal.addEventListener('abort', () => {
        this.postToContainer(source, { command: 'sendWaitingStopped', intentId: msg.intentId });
      }, { once: true });
      return;
    }
    if (msg.command === 'sendWaitingEnd') {
      this.endWaitingSend(waitingSendKey(source, msg.intentId));
      return;
    }
    if (msg.command === 'transcriptSnapshotRequest') {
      if (source && this.chatSurfaceVisible(source)
        && this.projectionPages.get(source)?.page === msg.page && msg.selection <= this.projectionSelection) {
        this.projectionPages.get(source)!.revision = -1;
        this.postState();
      }
      return;
    }
    if (msg.command === 'renderedTranscriptItemsMissing') {
      this.recordRenderedTranscriptDisappearance(msg, source);
      return;
    }
    if (msg.command === 'surfaceInteraction') {
      void this.deps.onSurfaceInteraction?.().catch(() => undefined);
      return;
    }
    if (msg.command === 'awayFocus' || msg.command === 'awayInteraction' || msg.command === 'awayApplied' || msg.command === 'awayAction') {
      this.onAwayMessage(msg, source);
      return;
    }
    if (msg.command === 'clockReport') {
      if (!source || !(source === 'sidebar' ? this.sidebarView?.visible : this.workbenchPanel?.visible)) return;
      const read = this.deps.onClockReport?.({ zone: msg.zone, locale: msg.locale, offsetMinutes: msg.offsetMinutes, runtime: msg.runtime });
      if (read && typeof read.then === 'function') {
        void read.then((windowsBias) => {
          if (typeof windowsBias === 'number') this.postToContainer(source, { command: 'systemClock', windowsBias });
        }, () => undefined);
      }
      return;
    }
    if (msg.command === 'draftEdit' || msg.command === 'draftSync') {
      this.onDraftMessage(msg, source);
      return;
    }
    if (msg.command === 'attentionResult') {
      if (source) {
        this.deps.onAttentionResult?.({ id: msg.id, audioState: msg.audioState, started: msg.started, surface: source });
      }
      return;
    }
    if (msg.command === 'accessibilityFocus') {
      if (!source) {
        return;
      }
      if (msg.focused === true) {
        this.focusedContainer = source;
        const sibling = source === 'sidebar' ? 'workbench' : 'sidebar';
        // v0.9.110: working in the other chat container ends a suggestion bound to this one's sibling. It is not made
        // again for the container now in use.
        this.endReplySuggestionFor('switch', undefined, sibling);
      } else if (msg.focused === false && this.focusedContainer === source) {
        this.focusedContainer = undefined;
      }
      return;
    }
    if (msg.command === 'focusEditor') {
      this.focusPreviousEditor();
      return;
    }
    // v0.9.97: the Workbench's Edit history close button or Escape. The inspector is a Workbench surface, so only that
    // page may ask. The host command keeps the shown state, the saved state and the title-bar context together.
    if (msg.command === 'closeInspector') {
      if (source === 'workbench') {
        void vscode.commands.executeCommand('unode.hideWorkbenchInspector');
      }
      return;
    }
    if (msg.command === 'composerInsertionApplied') {
      if (msg.revision === this.composerInsertion?.revision &&
          (!this.composerInsertion.container || this.composerInsertion.container === source)) {
        this.composerInsertion = undefined;
      }
      return;
    }
    // v0.9.102 (the PM strip): Review Delivered Work on a decision the person owes runs the existing command.
    if (msg.command === 'reviewHandoff') {
      const agentId = this.selectedAgentId;
      if (agentId && this.agentIds.has(agentId)) void this.deps.reviewHandoff?.(agentId).catch(() => this.postRuntimeNotice(agentId, 'Conversation review could not be completed. Try again.')).finally(() => this.postState('now'));
      return;
    }
    if (msg.command === 'pmLiveReview') {
      void vscode.commands.executeCommand('unode.reviewRun');
      return;
    }
    // v0.9.102 (the PM strip): Show all lists every open reminder of the selected PM, each with its own Ask the PM.
    if (msg.command === 'pmTaskAction') {
      if (source && this.selectedAgentId) void this.runPmTaskAction(this.selectedAgentId, msg.ref);
      return;
    }
    if (msg.command === 'pmLiveShowAll') {
      void this.showAllPmReminders();
      return;
    }
    if (msg.command === 'pmLiveOpenResult') {
      if (source && this.selectedAgentId) void this.openPmReminderResult(this.selectedAgentId, msg.ref);
      return;
    }
    if (msg.command === 'chatCommand') {
      // The Workbench editor tab has no view title bar of its own, so these buttons live in the webview.
      // A webview may therefore NAME a command, which means the host must decide which names exist: the
      // allowlist is the boundary, and anything outside it is dropped rather than executed.
      const target = WORKBENCH_CHAT_COMMANDS.has(msg.target) ? msg.target : undefined;
      if (target === 'unode.importChat' && source) {
        void vscode.commands.executeCommand(target, source);
      } else if (target) {
        void vscode.commands.executeCommand(target);
      }
      return;
    }
    // v0.9.106 (first use): the goal box's text and actions. The host decides everything; the page names an action only.
    if (msg.command === 'firstUseDraft') {
      this.deps.firstUse?.draft(msg.text);
      return;
    }
    if (msg.command === 'firstUseAction') {
      this.deps.firstUse?.action(msg.action, msg.offerId, msg.connectionId, msg.text, msg.roleIndex, msg.model);
      return;
    }
    if (msg.command === 'firstUseHandover') {
      this.deps.firstUse?.handoverResult(msg.revision, msg.applied);
      return;
    }
    // v0.9.106 (setup guide, the Owner's Q1): the link under the first-task screen opens the guide, and nothing else.
    if (msg.command === 'firstUseSetupGuide') {
      if (this.deps.firstUse?.view()?.active) void vscode.commands.executeCommand('unode.setupGuide');
      return;
    }
    if (msg.command === 'repairAction') {
      if (msg.kind === 'configure-agent-model' || msg.kind === 'retry-delegation'
        || msg.kind === 'retry-same-route' || msg.kind === 'switch-route' || msg.kind === 'stop-request'
        || msg.kind === 'grant-path-access' || msg.kind === 'decline-path-access' || msg.kind === 'continue-request') {
        void this.runOutcomeRepair(msg.outcomeId, msg.kind, source);
      } else {
        this.deps.runRepairAction?.(msg.kind, this.selectedAgentId);
      }
      return;
    }
    if (msg.command === 'openTaskTemporaryFolders') {
      if (this.delegations.some(summary => summary.items.some(item => item.id === msg.handle && item.temporaryFolderHasFiles
        && (item.agentId === this.selectedAgentId || item.coordinatorId === this.selectedAgentId)))) this.deps.openTaskTemporaryFolders?.();
      return;
    }
    if (msg.command === 'openDelegationFile') {
      const viewer = this.selectedAgentId;
      const item = viewer && this.delegations.flatMap(summary => summary.items)
        .find(row => row.id === msg.handle && (row.coordinatorId === viewer || row.agentId === viewer));
      if (item && this.deps.openDelegationFile) {
        void this.deps.openDelegationFile(item.coordinatorId, item.id, msg.reference).catch(() => this.deps.unavailableDelegationFile?.());
      } else this.deps.unavailableDelegationFile?.();
      return;
    }
    if (msg.command === 'recoverDelegationAttempt') {
      const coordinatorId = this.selectedAgentId;
      if (!coordinatorId) return;
      const item = this.delegations.flatMap(summary => summary.items)
        .find(item => item.coordinatorId === coordinatorId && item.id === msg.handle);
      const unavailable = msg.action === 'retry' ? 'Could not start a new attempt.' : 'Could not continue this task.';
      if (!item || !this.deps.recoverDelegationAttempt) {
        this.postRuntimeNotice(coordinatorId, `${unavailable} The original attempt is no longer available here.`);
        return;
      }
      const key = `${coordinatorId}\0${item.id}`;
      if (this.pendingRecoveries.has(key)) return;
      this.pendingRecoveries.add(key);
      this.recoveryNotices.delete(key);
      this.postRuntimeNotice(coordinatorId, msg.action === 'retry' ? 'Starting a new attempt…' : 'Continuing task…');
      void this.deps.recoverDelegationAttempt(coordinatorId, item.id, msg.action)
        .catch(() => `${unavailable} Check the current task details.`)
        .then(notice => {
          this.pendingRecoveries.delete(key);
          const current = notice && this.delegations.flatMap(summary => summary.items)
            .find(row => row.coordinatorId === coordinatorId && row.id === item.id);
          if (notice && current && !current.replacementHandle) {
            const card = this.deps.delegationAttemptCard?.(current, coordinatorId);
            this.recoveryNotices.set(key, { text: notice, state: this.recoveryNoticeState(current, card) });
          }
          if (this.recoveryNotices.size > 512) this.recoveryNotices.delete(this.recoveryNotices.keys().next().value!);
          this.postState('now');
        });
      return;
    }
    // The webview supplies only opaque host-issued ids. It never supplies a path: resolve the path from
    // the durable tool receipt, then let the extension re-apply the selected agent's physical read roots.
    if (msg.command === 'openToolFile') {
      if (!this.agentIds.has(msg.agentId) || msg.agentId !== this.selectedAgentId) {
        this.deps.fileNavigationRefused?.('not-shown');
        return;
      }
      const receiptPath = (agentId: string, toolId: string) => {
        const tool = this.loadTools(agentId).find((candidate) =>
          candidate.id === toolId && candidate.phase === 'result' && toolCardOk(candidate) !== false
        );
        return tool ? readFilePathFromActivity(tool) : undefined;
      };
      const filePath = receiptPath(msg.agentId, msg.toolId);
      if (filePath) {
        const { agentId, toolId } = msg;
        // v0.9.102: asked again when a later Reveal from the notification is clicked.
        const stillShown = () => this.agentIds.has(agentId) && agentId === this.selectedAgentId && receiptPath(agentId, toolId) === filePath;
        const isDocument = this.loadTools(agentId).some(tool => tool.id === toolId && tool.documentCard?.state === 'saved');
        const unavailable = isDocument ? () => {
          if (!stillShown()) return;
          this.toolActivities.set(agentId, this.loadTools(agentId).map(tool => tool.id === toolId
            ? { ...tool, documentUnavailable: true } : tool));
          this.postState('now');
        } : undefined;
        if (!unavailable) void this.deps.openWorkspaceFile?.(agentId, filePath, stillShown);
        else {
          const open = this.deps.openWorkspaceFile;
          const warn = () => {
            if (stillShown()) this.deps.warnFileNavigation?.('UnodeAi could not open the saved document. Open the saved file from your file manager.', filePath);
          };
          if (open) void Promise.resolve().then(() => open(agentId, filePath, stillShown, undefined, unavailable)).catch(warn);
          else warn();
        }
      } else {
        this.deps.fileNavigationRefused?.('unknown-receipt');
      }
      return;
    }
    // v0.9.97: a file link in a reply names only the id the host gave it. The host finds the reply and the link
    // again in what it keeps; the webview supplies no path, folder, URI or command.
    if (msg.command === 'openFileReference' || msg.command === 'revealFileReference' || msg.command === 'exportFileReferencePdf') {
      this.openFileReference(msg.agentId, msg.referenceId, source, msg.command === 'revealFileReference' ? 'reveal'
        : msg.command === 'exportFileReferencePdf' ? 'export-pdf' : 'open');
      return;
    }
    // Rail actions carry only a checkpoint id; the host resolves it against its own store, so a
    // webview cannot name a path to open or overwrite.
    if (msg.command === 'openCheckpointDiff' || msg.command === 'restoreCheckpoint') {
      vscode.commands.executeCommand(
        msg.command === 'openCheckpointDiff' ? 'unode.showCheckpointDiff' : 'unode.restoreCheckpointById',
        msg.checkpointId,
      );
      return;
    }
    if (msg.command === 'selectAgent') {
      if (this.agentIds.has(msg.agentId)) {
        if (msg.agentId !== this.selectedAgentId) this.endReplySuggestion('switch');
        this.selectedAgentId = msg.agentId;
        this.deps.draftMirror?.setSelected(msg.agentId);
        this.loadHistory(msg.agentId);
        this.deps.onSelectAgent?.(msg.agentId);
        this.postState();
        void this.refreshRepairState();
      }
      return;
    }
    if (msg.command === 'setMode') {
      if (this.agentIds.has(msg.agentId)) {
        this.modes.set(msg.agentId, msg.mode);
        this.deps.onModeChange?.(msg.agentId, msg.mode);
        this.postState();
      }
      return;
    }
    if (msg.command === 'send') {
      const admission = this.handleComposerSend(msg, source);
      if (this.deps.getRepairState) this.sendAdmission = admission;
      const release = () => { if (this.sendAdmission === admission) this.sendAdmission = undefined; };
      void admission.then(release, release);
      return;
    }
    if (msg.command === 'jobOutcomeAction') {
      this.runJobOutcomeAction(msg.outcomeId, msg.action);
      return;
    }
    // v0.9.103: a file a request wrote, from its card. The webview names the record and the entry; the host finds the
    // path in the record of a card it shows, and opens it through the same boundary as a file a tool read.
    // v0.9.110: Revert to here / Revert to before this request, for the conversation the chat shows. The host's Revert
    // reads the task again, previews it and asks before any file is changed.
    if (msg.command === 'revertToRequest') {
      if (this.agentIds.has(msg.agentId) && msg.agentId === this.selectedAgentId) this.deps.revertToRequest?.(msg.agentId, msg.historyId);
      return;
    }
    if (msg.command === 'requestCardOpen') {
      if (!this.agentIds.has(msg.agentId) || msg.agentId !== this.selectedAgentId) {
        this.deps.fileNavigationRefused?.('not-shown');
        return;
      }
      const { agentId, recordId, entry } = msg;
      const filePath = this.resultEntryPath(agentId, recordId, entry);
      if (!filePath) {
        this.deps.fileNavigationRefused?.('unknown-receipt');
        return;
      }
      const refusal = fileActionLocationRefusal(this.fileNavigationLocation(), 'open', filePath);
      if (refusal) { this.deps.warnFileNavigation?.(refusal, filePath); return; }
      void this.deps.openWorkspaceFile?.(agentId, filePath, () => this.agentIds.has(agentId)
        && agentId === this.selectedAgentId && this.resultEntryPath(agentId, recordId, entry) === filePath);
      return;
    }
    // v0.9.108 (L1): Reveal or Export PDF beside a card's file. The card must offer that action for that entry now; the
    // host then checks the file through the same boundary as Open, and Export PDF runs the agent's own export.
    if (msg.command === 'requestCardFileAction') {
      if (!this.agentIds.has(msg.agentId) || msg.agentId !== this.selectedAgentId) {
        this.deps.fileNavigationRefused?.('not-shown');
        return;
      }
      const { agentId, recordId, entry, action } = msg;
      const filePath = this.resultEntryPath(agentId, recordId, entry, action);
      if (!filePath) {
        this.deps.fileNavigationRefused?.('unknown-receipt');
        return;
      }
      const refusal = fileActionLocationRefusal(this.fileNavigationLocation(), action, filePath);
      if (refusal) { this.deps.warnFileNavigation?.(refusal, filePath); return; }
      void this.deps.openWorkspaceFile?.(agentId, filePath, () => this.agentIds.has(agentId)
        && agentId === this.selectedAgentId && this.resultEntryPath(agentId, recordId, entry, action) === filePath, action);
      return;
    }
    if (msg.command === 'handoffToSolo') {
      const suggestion = this.soloSuggestions.get(msg.id);
      if (!suggestion || !this.agentIds.has(suggestion.soloAgentId)) {
        return;
      }
      this.soloSuggestions.delete(msg.id);
      const soloEpoch = this.bumpTurnEpoch(suggestion.soloAgentId);
      const task = newTaskRef();
      this.append(suggestion.soloAgentId, {
        role: 'user',
        text: suggestion.text,
        ts: new Date().toISOString(),
        turnEpoch: soloEpoch,
      }, task);
      if (this.markRunning(suggestion.soloAgentId)) {
        this.queueTurnStarted(suggestion.soloAgentId);
      }
      // This is a user handoff: no TeamTools call, no PM delegation, and no interruption of the PM turn.
      this.deps.send(suggestion.soloAgentId, suggestion.text, suggestion.mode, [], soloEpoch, task);
      this.selectedAgentId = suggestion.soloAgentId;
      this.deps.draftMirror?.setSelected(suggestion.soloAgentId);
      this.deps.onSelectAgent?.(suggestion.soloAgentId);
      this.postState();
      return;
    }
    if (msg.command === 'compactContext') {
      const agentId = this.selectedAgentId;
      if (agentId && this.agentIds.has(agentId)) {
        void this.runCompaction(agentId);
      }
      return;
    }
    if (msg.command === 'interrupt') {
      if (this.agentIds.has(msg.agentId) && this.runningAgentIds.has(msg.agentId)) {
        // Keep what the stopped turn already put on screen (v0.9.89 field finding F5). The epoch bump below
        // discards live text, and a stopped turn never delivers a final reply that would put it back.
        this.finalizeReasoning(msg.agentId);
        this.flushLiveMessage(msg.agentId);
        this.bumpTurnEpoch(msg.agentId);
        this.deps.interrupt(msg.agentId);
        if (this.runningAgentIds.has(msg.agentId)) {
          this.postNotice(msg.agentId, 'Stopped by user.');
        }
      }
      return;
    }
    if (msg.command === 'approvalDecision') {
      const request = this.approvals.list().find((pending) => pending.id === msg.id);
      if (request?.codexCommand && (!source || this.projectionPages.get(source)?.page !== msg.page)) return;
      this.approvals.resolve(msg.id, {
        action: msg.action ?? 'deny',
        note: msg.note?.trim() || undefined,
      }, this.deps.approverIdentity?.() || 'local-user');
      return;
    }
    if (msg.command === 'setAutonomy') {
      if (msg.agentId !== this.selectedAgentId || !this.agentIds.has(msg.agentId)) {
        this.postState();
        return;
      }
      void Promise.resolve(this.deps.setAutonomy?.(msg.agentId, msg.choice))
        .catch(() => undefined)
        .finally(() => this.postState('now'));
      return;
    }
    if (msg.command === 'setApproval') {
      if (msg.value) {
        // The setting write is asynchronous (it round-trips through VS Code configuration). Posting state
        // before it lands echoes the OLD value back, and renderApprovalBar() snaps the <select> back to it,
        // so the user's first change looks like it did nothing. Wait for the write, then echo the truth --
        // including when the write fails, because this control states live authority.
        void Promise.resolve(this.deps.setApproval(msg.kind, msg.value))
          .catch(() => undefined)
          .finally(() => this.postState('now'));
      }
      return;
    }
    if (msg.command === 'setCodexPermissionProfile') {
      const agent = this.deps.listAgents().find((candidate) => candidate.id === msg.agentId);
      if (
        agent?.backend !== 'codex'
        || msg.agentId !== this.selectedAgentId
        || normalizeChatMode(this.modes.get(msg.agentId)) !== 'act'
        || agent.codexPermissionCapReason
      ) {
        // A refused change must still re-sync the control, or it keeps showing the choice that was refused.
        this.postState();
        return;
      }
      void Promise.resolve(this.deps.setCodexPermissionProfile?.(msg.agentId, msg.profile))
        .catch(() => undefined)
        .finally(() => this.postState('now'));
      return;
    }
  }

  private async handleComposerSend(
    msg: Extract<ChatWebviewInboundMessage, { command: 'send' }>,
    source: ChatContainer | undefined,
  ): Promise<void> {
    const { agentId, requestId, attachments: attachmentInputs } = msg;
    const selectedAtReceipt = this.selectedAgentId;
    const stopSeen = msg.stopSeen ?? (msg.intentId === undefined ? this.stopGeneration : undefined);
    const previousAdmission = this.sendAdmission;
    let admitted = false;
    const reject = (clause: ComposerSendRejection['clause'], reason: string) => {
      const selectedAgentId = this.selectedAgentId;
      this.postToContainer(source, { command: 'sendRejected', requestId, reason, requestedAgentId: agentId, selectedAgentId });
      // Diagnostics must not interfere with the composer's reply.
      try { this.deps.onSendRejected?.({ clause, requestedAgentId: agentId, selectedAgentId, requestId }); } catch { /* best effort */ }
    };
    try {
      if (requestId !== undefined) {
        const key = waitingSendKey(source, requestId);
        if (this.seenSendRequests.has(key)) return;
        this.seenSendRequests.add(key);
      }
      // Keep send admission in arrival order across both chat surfaces. Other commands remain synchronous.
      if (previousAdmission) await previousAdmission.catch(() => undefined);
      this.endReplySuggestion('send');
      this.syncAgents();
      const text = msg.text.trim();
      // The webview's readiness can be stale. Check the named agent before admitting a new turn or steer.
      const readiness = this.agentIds.has(agentId) && this.deps.getRepairState
        ? await this.deps.getRepairState(agentId)
        : undefined;
      // Check cancellation and the current roster after the credential lookup, before consuming the intent.
      this.syncAgents();
      const refusal = this.composerSendRefusal(source, agentId, msg.intentId, stopSeen);
      if (refusal) {
        reject(refusal.clause, refusal.reason);
        return;
      }
      if (!text && attachmentInputs.length === 0 && !msg.attachmentErrors?.length) {
        reject('empty', 'Your message is empty. It was not sent.');
        return;
      }
      if (!this.agentIds.has(agentId)) {
        reject('unknown-agent', UNKNOWN_AGENT_REASON);
        return;
      }
      if (readiness === 'missing-credential') {
        reject('missing-credential', 'Add an API key to send this. Your draft is kept.');
        void this.refreshRepairState();
        return;
      }
      const handoffHold = this.deps.handoffAdmissionReason?.(agentId);
      if (handoffHold) {
        this.postState('now');
        reject('handoff-held', handoffHold);
        return;
      }
      // Send to the named agent, even from a stale composer. Preserve a newer selection made during admission.
      if (agentId !== this.selectedAgentId && this.selectedAgentId === selectedAtReceipt) {
        this.selectedAgentId = agentId;
        this.deps.draftMirror?.setSelected(agentId);
        this.loadHistory(agentId);
        this.deps.onSelectAgent?.(agentId);
      }
      // v0.9.99: the files of this message, read from the host's own copies; one that cannot be taken is named.
      const pmComposer = this.deps.listAgents().some(agent => agent.id === agentId && agent.role === 'pm');
      const { attachments, notes } = this.admitComposerAttachments(attachmentScope(source), attachmentInputs, msg.attachmentErrors ?? [], pmComposer);
      if (!text && attachments.length === 0) {
        reject('empty', `${notes.join(' ')} Your message had nothing else, so it was not sent.`);
        return;
      }
      const mode = normalizeChatMode(msg.mode ?? this.modes.get(agentId));
      if (this.runningAgentIds.has(agentId)) {
        const entry = { messageId: randomUUID(), ts: new Date().toISOString() };
        // If it has to wait, this message runs in the mode shown when it was sent.
        if (attachments.length) this.deps.interject(agentId, text, entry, mode, attachments);
        else this.deps.interject(agentId, text, entry, mode);
        admitted = true;
        this.append(agentId, { role: 'user', text, ...entry, attachments: attachmentMetadata(attachments) });
        for (const note of notes) this.postRuntimeNotice(agentId, note);
        this.postState('now');
        return;
      }
      const turnEpoch = this.bumpTurnEpoch(agentId);
      this.modes.set(agentId, mode);
      const task = newTaskRef();
      // Publish the optimistic transcript and running state once dispatch returns.
      this.deps.send(agentId, text, mode, attachments, turnEpoch, task, 'typed-send');
      admitted = true;
      this.append(agentId, {
        role: 'user',
        text,
        ts: new Date().toISOString(),
        turnEpoch,
        attachments: attachmentMetadata(attachments),
      }, task);
      for (const note of notes) this.postRuntimeNotice(agentId, note);
      if (this.markRunning(agentId)) {
        this.queueTurnStarted(agentId);
      }
      this.postState('now');
    } catch {
      if (!admitted) {
        const intentKey = msg.intentId === undefined ? undefined : waitingSendKey(source, msg.intentId);
        try {
          if (intentKey && this.waitingSends.has(intentKey)) this.endWaitingSend(intentKey);
        } finally {
          reject('admission-error', 'The message could not be sent. Your draft is kept. Try sending it again.');
        }
      }
    } finally {
      if (admitted) {
        // Retire exactly the accepted Workbench draft. Always acknowledge the handoff even if draft bookkeeping fails.
        let draftSeq;
        try {
          if (source === 'workbench' && msg.draftRevision !== undefined) {
            draftSeq = this.deps.draftMirror?.acceptSend(
              msg.draftSurface === this.workbenchSurface ? msg.draftSurface : undefined, agentId, msg.draftRevision);
          }
        } finally {
          this.postToContainer(source, { command: 'sendAccepted', requestId, ...(draftSeq !== undefined ? { draftSeq } : {}) });
        }
      }
    }
  }

  private recordRenderedTranscriptDisappearance(
    msg: Extract<ChatWebviewInboundMessage, { command: 'renderedTranscriptItemsMissing' }>,
    source: ChatContainer | undefined,
  ): void {
    if (!source) {
      return;
    }
    if (msg.previousItemCount === 0 || msg.missing.length === 0 || msg.missing.length > msg.previousItemCount) {
      return;
    }
    if (msg.cause === 'window-trim') {
      this.renderedTranscriptWindowTrimObservations += 1;
      return;
    }
    // v0.9.94: a turn shows one card. The Request summary of a turn stands there until the close of the turn's
    // run is recorded, and the run's Job outcome then takes its place. That is the replacement the cards are
    // designed to make, so it is not reported as a rendered item that was lost.
    const missing = msg.missing.filter((item) => !this.replacedByJobOutcome(msg.agentId, item.id));
    if (missing.length === 0) return;
    const event: RenderedTranscriptDisappearance = {
      source,
      agentId: msg.agentId,
      cause: msg.cause,
      classification: 'display-bug',
      previousItemCount: msg.previousItemCount,
      nextItemCount: msg.nextItemCount,
      missing,
      previousTurnEpoch: msg.previousTurnEpoch,
      nextTurnEpoch: msg.nextTurnEpoch,
      epochChanged: msg.epochChanged,
      observedAt: new Date().toISOString(),
      undeliveredStatePushes: this.undeliveredStatePushes,
      lastUndeliveredSurface: this.lastUndeliveredSurface,
    };
    this.renderedTranscriptDisappearances.push(event);
    if (this.renderedTranscriptDisappearances.length > 50) {
      this.renderedTranscriptDisappearances.splice(0, this.renderedTranscriptDisappearances.length - 50);
    }
    this.deps.onRenderedTranscriptDisappearance?.(event);
    console.warn(
      `[UnodeAi] display-integrity bug: a received full-state push omitted a rendered transcript item (surface=${source}, agent=${event.agentId}, ` +
      `missing=${event.missing.map((item) => `${item.id}:${item.delivery}`).join(',')}, ` +
      `epochChanged=${event.epochChanged}, undeliveredPushes=${event.undeliveredStatePushes})`,
    );
  }

  /**
   * Whether a Request summary that left the rendered transcript was replaced as designed: the Job outcome of
   * the run its turn closed is placed at that turn now. Read from the card's own record and from the cards
   * placed now, by the exact turn. A summary that left for any other reason is still a lost item.
   */
  private replacedByJobOutcome(agentId: string, observedId: string): boolean {
    // v0.9.106: likewise a Job outcome card a later report of its request took over (it is one of that card's reports).
    if (this.replacedByLaterReport(agentId, observedId)) return true;
    if (!observedId.startsWith(REQUEST_SUMMARY_OBSERVATION_PREFIX)) return false;
    const cardId = observedId.slice(REQUEST_SUMMARY_OBSERVATION_PREFIX.length);
    // v0.9.103: a card is a request's, and any turn of that request can hold the Job outcome that became its card. A
    // card named by one record (before v0.9.103) is that record's turn.
    let turnIds: string[];
    try {
      const records = this.deps.requestCloseouts?.(agentId) ?? [];
      turnIds = (cardId.startsWith(REQUEST_CARD_ID_PREFIX)
        ? records.filter((record) => record.requestId === cardId.slice(REQUEST_CARD_ID_PREFIX.length))
        : records.filter((record) => record.recordId === cardId)).map((record) => record.terminalTurnId);
    } catch {
      turnIds = [];
    }
    if (turnIds.length === 0) return false;
    const placed = new Set(this.jobOutcomeItems(agentId).map((item) => item.id));
    const placedAt = (turnId: string) => this.loadJobOutcomeAnchors(agentId).some((entry) =>
      (entry.state === 'anchored' ? entry.anchor.afterTurnId : entry.afterTurnId) === turnId && placed.has(anchorEntryId(entry)));
    return turnIds.some(placedAt);
  }

  /**
   * v0.9.106: a request shows one card, its latest report. When a later run or turn of the same request reports, an
   * earlier Job outcome card of that request is shown inside the new card, among its earlier reports. That is the
   * replacement the cards are designed to make, so it is not reported as a rendered item that was lost. A card that is
   * in no current card's earlier reports still is.
   */
  private replacedByLaterReport(agentId: string, observedId: string): boolean {
    if (!observedId.startsWith('outcome:')) return false;
    const cardId = observedId.slice('outcome:'.length);
    try {
      const { placed, earlier } = this.resultCards(agentId);
      return [...placed, ...(earlier?.cards ?? [])].some((card) => card.id !== cardId
        && (card.earlier ?? []).some((report) => report.id === cardId));
    } catch {
      return false;
    }
  }

  private onReply(reply: ChatReply): void {
    this.syncAgents();
    if (!this.agentIds.has(reply.from)) {
      return;
    }
    const acceptedEpoch = this.acceptEventEpoch(reply.from, reply.epoch);
    if (acceptedEpoch === undefined) {
      return;
    }
    const wasRunning = this.runningAgentIds.has(reply.from);
    this.markStopped(reply.from);
    const interruption = reply.isError ? parseTurnInterruption(reply.interruption) : undefined;
    if (interruption) {
      const fragment = this.liveMessages.get(reply.from);
      if (fragment) fragment.interruptedReply = true;
      this.flushLiveMessage(reply.from);
    }
    const live = this.liveMessages.get(reply.from);
    const hadLiveText = !!live?.text;
    this.finalizeReasoning(reply.from);
    if (reply.continuingAfterError && !reply.text.trim()) {
      this.flushLiveMessage(reply.from);
      this.heldSegments.delete(reply.from);
      this.turnReasoningIds.delete(reply.from);
      if (reply.from === this.selectedAgentId || wasRunning) this.postState(reply.isError ? 'now' : 'ordinary');
      return;
    }
    // v0.9.94: the delivery is the host's typed fact of the turn. Reply text is never read to decide this.
    const delivery = reply.turnOutcome?.delivery.kind;
    if (interruption || delivery === 'tool-only' || delivery === 'empty-reply') this.markReasoningWithoutConclusion(reply.from);
    this.turnReasoningIds.delete(reply.from);
    if (hadLiveText) this.flushLiveMarkdownFrame(reply.from, 'message', true);
    this.liveMessages.delete(reply.from);
    this.liveMessageMarkdown.delete(reply.from);
    // v0.9.103: the reply begins with the texts of this turn's held segments, already in the kept chat. Only the rest
    // is new; a reply that is nothing but those texts concludes on the last of them.
    const held = this.heldSegments.get(reply.from);
    this.heldSegments.delete(reply.from);
    const heldPrefix = held?.epoch === acceptedEpoch && held.texts.length > 0 ? held.texts.join('\n\n') : undefined;
    let replyText = reply.text;
    let replyVerbatim = reply.verbatim;
    let heldOnly = false;
    if (heldPrefix !== undefined && replyText === heldPrefix) {
      replyText = '';
      replyVerbatim = undefined;
      heldOnly = true;
    } else if (heldPrefix !== undefined && replyText.startsWith(`${heldPrefix}\n\n`)) {
      const removed = heldPrefix.length + 2;
      replyText = replyText.slice(removed);
      replyVerbatim = replyVerbatim && replyVerbatim.start >= removed ? { ...replyVerbatim, start: replyVerbatim.start - removed } : undefined;
    }
    // Host facts that belong to the reply ending this turn: its conclusion marker and its footer. Text flushed
    // before a tool call never receives them, so a working step can never be styled as the answer.
    const terminal: Pick<ChatHistoryMessage, 'turnFinal' | 'turnTiming' | 'turnId' | 'delegationReceipt' | 'turnTrigger' | 'verbatim' | 'turnOutcome' | 'interruption'> = {
      turnFinal: true,
      ...(interruption ? { interruption } : {}),
      ...(reply.timing ? { turnTiming: reply.timing } : {}),
      ...(reply.turnId ? { turnId: reply.turnId } : {}),
      ...(reply.delegationReceipt ? { delegationReceipt: reply.delegationReceipt } : {}),
      ...(reply.turnTrigger ? { turnTrigger: reply.turnTrigger } : {}),
      ...(replyVerbatim ? { verbatim: replyVerbatim } : {}),
      ...(reply.turnOutcome ? { turnOutcome: reply.turnOutcome } : {}),
    };
    let finalText = heldOnly ? undefined : hadLiveText ? replyText : this.deduplicateFinalReply(reply.from, replyText, acceptedEpoch);
    if (finalText === undefined) {
      // The terminal text repeats this turn's last agent message. If nothing followed that message, it IS the
      // conclusion: promote it in place so the footer is not lost with the duplicate. If a tool, reasoning or
      // delegation item followed it, the repeat is appended after them instead: a conclusion never sits before
      // the work it concludes, even at the cost of showing the text twice. A reply that is only held text is
      // concluded on that text in place.
      const repeated = this.lastAgentMessage(reply.from);
      if (repeated && (heldOnly || this.isLastTranscriptItem(reply.from, repeated))) {
        this.patchHistoryMessage(reply.from, repeated, {
          ...terminal,
          isError: reply.isError,
          completionState: reply.completionState,
        });
        if (wasRunning) {
          this.queueTurnOutcome(reply.from, reply.isError, reply.fromName);
        }
        if (reply.from === this.selectedAgentId || wasRunning) {
          this.postState(reply.isError ? 'now' : 'ordinary');
        }
        this.offerReplySuggestion(reply);
        return;
      }
      finalText = heldOnly ? reply.text : replyText;
    }
    const item: ChatHistoryMessage = {
      role: 'agent',
      text: finalText,
      ts: new Date().toISOString(),
      seq: hadLiveText ? live?.seq : undefined,
      // Recorded so deduplicateFinalReply can tell a gateway's double-emit of ONE turn from a coordinator
      // deliberately sending the same text again later. Without it the two are indistinguishable, and the
      // deliberate resend is the one that gets thrown away.
      turnEpoch: acceptedEpoch,
      handoffConversation: hadLiveText ? live?.handoffConversation : this.deps.visibleConversation?.(reply.from),
      fromName: reply.fromName,
      isError: reply.isError,
      completionState: reply.completionState,
      ...terminal,
      // The folders the reply's links are read against are those of when it was written: a later change of the
      // agent's folder does not move its links.
      ...(hadLiveText && live?.fileLinkRoots ? { fileLinkRoots: live.fileLinkRoots } : this.fileLinkRootsNow(reply.from)),
      // FOPEN-N1: likewise the read ceiling that authorises its links is the agent's ceiling when it was written.
      ...(hadLiveText && live?.fileLinkCeilings ? { fileLinkCeilings: live.fileLinkCeilings } : this.fileLinkCeilingsNow(reply.from)),
    };
    this.append(reply.from, item);
    if (reply.emptyReply) this.postRuntimeNoticeOnce(reply.from, reply.emptyReply.noticeKey, reply.emptyReply.text);
    if (reply.runtimeNotice) this.postRuntimeNoticeOnce(reply.from, reply.runtimeNotice.noticeKey, reply.runtimeNotice.text);
    if (wasRunning) {
      this.queueTurnOutcome(reply.from, reply.isError, reply.fromName);
    }
    if (reply.from === this.selectedAgentId || wasRunning) {
      this.postState(reply.isError ? 'now' : 'ordinary');
    }
    this.offerReplySuggestion(reply);
  }

  /**
   * A visible final answer may get a suggestion once the agent itself is idle. A report after a background result
   * uses the same path. The composer the person works in is asked whether it is empty before a request is made.
   */
  private offerReplySuggestion(reply: ChatReply): void {
    const port = this.deps.replySuggestions;
    if (!port || !this.safeSuggestionCall(() => port.enabled(), false)) return;
    if (reply.from !== this.selectedAgentId || this.runningAgentIds.has(reply.from) || port.isWriting?.(reply.from)) return;
    const view = this.announcementTarget();
    if (!view) return;
    this.endReplySuggestion('superseded');
    const delivery = reply.turnOutcome?.delivery.kind;
    if (reply.isError || reply.interruption || reply.emptyReply || reply.runtimeNotice || !reply.text.trim()
      || reply.completionState === 'partial' || reply.completionState === 'not-observed'
      || (delivery !== undefined && delivery !== 'reply')) {
      port.noteSkipped?.('answer-ineligible');
      return;
    }
    if (!reply.turnId || !reply.requestId) {
      port.noteSkipped?.('no-request');
      return;
    }
    const offerId = this.suggestionState.offerFor(view, this.suggestionIdentity(reply.from, reply.turnId));
    // The parent budget is pinned now, before the composer answers, so its closeout cannot drop it meanwhile.
    let budget: SuggestionBudget;
    try {
      budget = port.pinBudget(reply.requestId);
    } catch {
      this.suggestionState.dismiss('stale', { agentId: reply.from });
      port.noteSkipped?.('no-request');
      return;
    }
    this.suggestionOffer = { offerId, budget, agentId: reply.from, agentName: reply.fromName, turnId: reply.turnId };
    const agentId = reply.from;
    const post = (): void => {
      // The offer is posted only after the state that shows this turn ended, so the composer sees an idle agent.
      const offer = this.suggestionOffer;
      if (offer?.offerId !== offerId) return;
      if ((this.documentHidden.has(view) || offer.postWhenVisible) && !this.chatSurfaceVisible(view)) {
        offer.postWhenVisible = post;
        return;
      }
      offer.postWhenVisible = undefined;
      this.postToContainer(view, { command: 'replySuggestionOffer', offerId, agentId });
    };
    if (this.postsHeld > 0) this.afterHeldPosts.push(post);
    else post();
  }

  private releaseOfferBudget(): void {
    const offer = this.suggestionOffer;
    this.suggestionOffer = undefined;
    try { offer?.budget.release(); } catch { /* a release never fails the chat */ }
  }

  /**
   * The identity a suggestion is bound to, apart from the composer revision only the composer knows. The conversation
   * part changes with every new turn, Stop, clear, import or removal of the agent. Branches arrive with history (H0);
   * until then the one conversation is its own branch.
   */
  private suggestionIdentity(agentId: string, turnId: string): Omit<SuggestionIdentity, 'composerRevision'> {
    const folders = this.safeSuggestionCall(() => this.deps.replySuggestions?.workspaceId() ?? '', '');
    const cancelled = Math.max(this.agentCancelledAt.get(agentId)?.generation ?? 0, this.allCancelledAt.generation);
    return {
      workspaceId: folders,
      conversationId: `${agentId}:${this.currentTurnEpoch(agentId)}:${cancelled}`,
      branchId: 'main',
      agentId,
      turnId,
      settingsRevision: this.safeSuggestionCall(() => this.deps.replySuggestions?.settingsRevision() ?? -1, -1),
    };
  }

  private startReplySuggestion(offerId: string, composerRevision: number | null, view: ChatContainer): void {
    const offer = this.suggestionOffer;
    const port = this.deps.replySuggestions;
    if (!offer || offer.offerId !== offerId || !port || this.suggestionState.snapshot().view !== view) return;
    if (composerRevision === null) {
      this.endReplySuggestion('stale', { view }, false);
      port.noteSkipped?.('composer-busy');
      return;
    }
    if (offer.agentId !== this.selectedAgentId || this.runningAgentIds.has(offer.agentId) || port.isWriting?.(offer.agentId)) {
      this.endReplySuggestion('stale', { view });
      return;
    }
    // From here the operation owns the pinned budget, and releases it when it is over.
    this.suggestionOffer = undefined;
    const release = (): void => { try { offer.budget.release(); } catch { /* never fails the chat */ } };
    const started = this.suggestionState.start(offerId, view, composerRevision, this.suggestionIdentity(offer.agentId, offer.turnId));
    if (!started) {
      release();
      this.postToContainer(view, { command: 'replySuggestionClear' });
      return;
    }
    const messages = this.loadHistory(offer.agentId);
    let pending: Promise<SuggestionOutcome>;
    try {
      pending = port.suggest({ budget: offer.budget, agentId: offer.agentId, agentName: offer.agentName, messages, signal: started.signal });
    } catch {
      release();
      this.endReplySuggestion('stale', { view });
      return;
    }
    void pending.finally(release).then((outcome) => {
      if (this.suggestionState.snapshot().opId !== started.opId) return;
      if (outcome.kind !== 'suggestion' || port.isWriting?.(offer.agentId)) {
        this.endReplySuggestion('stale', { view });
        return;
      }
      // Shown only while every part of its identity still holds, and only in the composer that asked.
      const target = this.selectedAgentId === offer.agentId
        ? this.suggestionState.deliverable(started.opId, this.suggestionIdentity(offer.agentId, offer.turnId))
        : undefined;
      if (!target) {
        this.suggestionState.end(started.opId, 'stale');
        this.postToContainer(view, { command: 'replySuggestionClear' });
        return;
      }
      this.postToContainer(target, {
        command: 'replySuggestion', opId: started.opId, agentId: offer.agentId, text: outcome.text,
        composerRevision: started.identity.composerRevision,
      });
    }, () => {
      if (this.suggestionState.snapshot().opId === started.opId) this.endReplySuggestion('stale', { view });
    });
  }

  /**
   * End the suggestion: its request is aborted and a late answer is never shown. The composer that may show it is told
   * to drop it, unless it is the composer that ended it.
   */
  private endReplySuggestion(reason: SuggestionDismissReason, filter: { agentId?: string; view?: ChatContainer } = {}, tellComposer = true): void {
    const live = this.suggestionState?.snapshot();
    if (!live) return;
    if (this.suggestionOffer && (filter.agentId === undefined || filter.agentId === this.suggestionOffer.agentId)
      && (filter.view === undefined || filter.view === live.view)) {
      this.releaseOfferBudget();
    }
    if (!this.suggestionState.dismiss(reason, filter)) return;
    if (tellComposer && live.view) this.postToContainer(live.view, { command: 'replySuggestionClear' });
  }

  /**
   * End the live suggestion when its agent matches `agentMatches` (all agents when absent) and it is bound to `view`
   * (any view when absent). Used where the condition is "another member" or "the other container".
   */
  private endReplySuggestionFor(reason: SuggestionDismissReason, agentMatches?: (agentId: string) => boolean, view?: ChatContainer): void {
    const live = this.suggestionState?.snapshot();
    if (!live?.agentId || !live.view) return;
    if (agentMatches && !agentMatches(live.agentId)) return;
    if (view !== undefined && live.view !== view) return;
    this.endReplySuggestion(reason, { agentId: live.agentId, view: live.view });
  }

  /** v0.9.110: the reply suggestion setting changed (Off, another model): what is offered or in flight ends now. */
  dismissReplySuggestions(): void {
    this.endReplySuggestion('settings');
  }

  dismissReplySuggestionForNewTurn(agentId: string): void {
    this.endReplySuggestion('new-turn', { agentId });
  }

  private safeSuggestionCall<T>(call: () => T, fallback: T): T {
    try {
      return call();
    } catch {
      return fallback;
    }
  }

  /**
   * Suppress a final reply that merely repeats what this turn already put on screen.
   *
   * Some gateways emit the completed text twice — once streamed, once as the final message — and rendering
   * both is the defect this exists to prevent. **Repeating the same text in a LATER turn is not that.** A
   * coordinator that re-sends a summary because the user could not see it is making a deliberate second
   * statement, and silently discarding it is how a transcript comes to disagree with what actually
   * happened. The turn is therefore part of the identity: same text plus same turn is a duplicate; same
   * text in a new turn is a new message.
   *
   * Reported from the field 2026-08-09: a long summary was re-sent and vanished again with no trace, which
   * is exactly what an epoch-blind comparison does.
   */
  private deduplicateFinalReply(agentId: string, text: string, epoch: number): string | undefined {
    const last = this.lastAgentMessage(agentId);
    if (!last) {
      return text;
    }
    // Both branches are the same question — is this the SAME turn restating itself, or a later turn
    // speaking again — and only one of them used to ask it. Stripping the prefix without checking the turn
    // silently ate a resent summary whenever the coordinator added a conclusion to it. Found by audit,
    // 2026-08-10, after the exact-match half had already been fixed and tested on its own.
    if (last.turnEpoch !== epoch || last.incompleteReply || last.interruptedReply) {
      return text;
    }
    if (text === last.text) {
      return undefined;
    }
    const prefix = `${last.text}\n\n`;
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
  }

  private suggestSoloHandoff(sourceAgentId: string, soloAgentId: string, text: string, mode: ChatMode, turnEpoch: number): void {
    const id = `solo-handoff-${sourceAgentId}-${turnEpoch}`;
    const userTurn = newestUserTurn(this.loadHistory(sourceAgentId), turnEpoch);
    this.soloSuggestions.set(id, {
      kind: 'soloSuggestion',
      id,
      ts: new Date().toISOString(),
      seq: userTurn?.seq !== undefined ? userTurn.seq + 0.02 : undefined,
      sourceAgentId,
      soloAgentId,
      text,
      mode,
    });
  }

  private clearSoloSuggestionsForAgent(agentId: string): void {
    for (const [id, suggestion] of this.soloSuggestions) {
      if (suggestion.sourceAgentId === agentId || suggestion.soloAgentId === agentId) {
        this.soloSuggestions.delete(id);
      }
    }
  }

  private lastAgentMessage(agentId: string): ChatHistoryMessage | undefined {
    return this.loadHistory(agentId)
      .filter((m) => m.role === 'agent')
      .sort((a, b) => this.sequenceOf(agentId, b) - this.sequenceOf(agentId, a))[0];
  }

  /** True when nothing (tool, reasoning, delegation, notice) was rendered after this message. */
  private isLastTranscriptItem(agentId: string, message: ChatHistoryMessage): boolean {
    const items = this.transcriptItems(agentId);
    const last = items[items.length - 1];
    return !!last && last.kind === 'message' && this.sequenceOf(agentId, last) === this.sequenceOf(agentId, message);
  }

  /**
   * Replace one persisted message with a patched copy, keeping its position. `loadHistory` returns clones, so the
   * message is found by its transcript sequence (unique per agent), not by object identity.
   */
  private patchHistoryMessage(agentId: string, target: ChatHistoryMessage, patch: Partial<ChatHistoryMessage>): boolean {
    const history = this.withLegacyAdditions(agentId, this.loadHistory(agentId));
    const seq = this.sequenceOf(agentId, target);
    const index = history.findIndex((message) =>
      this.sequenceOf(agentId, message) === seq && message.role === target.role && message.text === target.text);
    if (index < 0) {
      return false;
    }
    const next = history.slice();
    next[index] = { ...target, ...patch };
    this.presentation.replaceTranscript(agentId, next);
    this.deps.history?.messagePatched(agentId, next[index]);
    this.writeProjection(agentId, serializeChatHistory(next));
    return true;
  }

  /**
   * A turn's delegation receipt changed after the turn ended (a queued dispatch was admitted or refused). Patch
   * the footer of the reply that turn produced. This never appends a message and never touches the running
   * state: the coordinator may already be working on its next turn.
   */
  updateTurnReceipt(agentId: string, turnId: string, counts: TurnDelegationCounts): void {
    this.syncAgents();
    if (!this.agentIds.has(agentId)) {
      return;
    }
    const history = this.loadHistory(agentId);
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index];
      if (message.role === 'agent' && message.turnId === turnId) {
        if (this.patchHistoryMessage(agentId, message, { delegationReceipt: { ...counts } }) && agentId === this.selectedAgentId) {
          this.postState();
        }
        return;
      }
    }
  }

  /**
   * v0.9.102 (the PM live strip): what each PM's team is doing now, keyed by agent. An agent missing from `strips` has
   * nothing to show. The page is redrawn only when the selected agent's strip says something different.
   */
  /**
   * v0.9.102 (the PM strip): every open reminder of the selected PM in a Quick Pick. The chosen one's message is put into
   * the message box; nothing is sent until the person presses Send. Read from the strip the page shows, nothing else.
   */
  private async runPmTaskAction(agentId: string, ref: string): Promise<void> {
    if (this.selectedAgentId !== agentId || this.pmActionsInFlight.has(ref)) return;
    this.pmActionsInFlight.add(ref);
    try { await this.deps.pmTaskAction?.(agentId, ref); }
    finally { this.pmActionsInFlight.delete(ref); }
  }

  private async showAllPmReminders(): Promise<void> {
    const agentId = this.selectedAgentId;
    if (!agentId) return;
    const strip = this.pmLive.get(agentId);
    const more = strip?.lines.find((line) => line.kind === 'more');
    const items = [...(more?.items ?? []), ...(this.deps.pmTaskAction ? strip?.taskItems ?? [] : [])];
    if (!items.length) return;
    if (this.deps.pmTaskAction && items.some((item) => item.action)) {
      const picked = await vscode.window.showQuickPick(items.flatMap((item) => {
        const details = { label: item.label, detail: item.detail };
        return [
          { ...details, description: item.prompt ? 'Ask the PM' : 'Update', prompt: item.prompt, ref: undefined },
          ...(item.action ? [{ ...details, description: item.action.label, prompt: undefined, ref: item.action.ref }] : []),
        ];
      }), { title: 'PM tasks' });
      if (!picked || this.selectedAgentId !== agentId) return;
      if (picked.ref) await this.runPmTaskAction(agentId, picked.ref);
      else if (picked.prompt) {
        this.composerInsertion = { agentId, text: picked.prompt, revision: ++this.composerInsertionSeq };
        this.postState('now');
      }
      return;
    }
    // v0.9.103 (slice 3 §3): an update has no prompt. It is listed for reading, and choosing it puts nothing in the box.
    const updates = items.some((item) => !item.prompt);
    const picked = await vscode.window.showQuickPick(
      items.map((item) => ({ label: item.label, detail: item.detail, description: item.prompt ? 'Ask the PM' : 'Update', prompt: item.prompt })),
      { title: updates ? 'Open reminders and updates' : 'Tasks that need a decision',
        placeHolder: updates
          ? 'Choose a reminder to draft a message to the PM. Updates need no action.\nPress Send to send the draft.'
          : 'Choose a reminder to draft a message to the PM. Press Send to send it.' });
    if (!picked || !picked.prompt || this.selectedAgentId !== agentId) return;
    this.composerInsertion = { agentId, text: picked.prompt, revision: ++this.composerInsertionSeq };
    this.postState('now');
  }

  private async openPmReminderResult(agentId: string, key: string): Promise<void> {
    const current = () => {
      if (agentId !== this.selectedAgentId || !this.agentIds.has(agentId)) return undefined;
      const strip = presentPmLiveStrip(this.pmLive.get(agentId), this.closedNotices(agentId));
      const group = strip?.lines.find(line => line.kind === 'reminder-group');
      return group?.items.find(item => item.dismissKey === key)?.savedResult;
    };
    const ref = current();
    if (!ref) return;
    try {
      const text = await this.deps.readPmReminderResult?.(agentId, ref);
      if (!current()) return;
      if (text !== undefined) {
        const doc = await vscode.workspace.openTextDocument({ content: text, language: 'plaintext' });
        if (current()) await vscode.window.showTextDocument(doc, { preview: true });
        return;
      }
    } catch { /* A result can become unavailable after the strip was drawn. */ }
    if (current()) this.postRuntimeNotice(agentId, 'The saved result is no longer available.');
  }

  setPmLive(strips: ReadonlyMap<string, PmLiveStrip>): void {
    const before = this.selectedAgentId ? this.pmLive.get(this.selectedAgentId) : undefined;
    // A stopped line is a reminder for this episode, not a permanent dismissal
    // of identical text in later episodes. Retire it when the raw line disappears.
    for (const [agentId, oldStrip] of this.pmLive) {
      const next = strips.get(agentId);
      const retired = oldStrip.lines.flatMap((line, index) => {
        const key = oldStrip.dismissKeys?.[index];
        return line.kind === 'stopped' && key && !next?.dismissKeys?.includes(key) ? [key] : [];
      });
      if (!retired.length) continue;
      const previous = this.closedNotices(agentId);
      const keys = previous.filter(key => !retired.includes(key));
      if (keys.length === previous.length) continue;
      this.dismissedNotices.set(agentId, keys);
      void this.deps.state.update(dismissedNoticesKey(agentId), keys);
    }
    this.pmLive = new Map(strips);
    const after = this.selectedAgentId ? this.pmLive.get(this.selectedAgentId) : undefined;
    const decisions = (strip: PmLiveStrip | undefined) => strip?.lines.filter(line => line.kind === 'decision') ?? [];
    if (JSON.stringify(decisions(before)) !== JSON.stringify(decisions(after))) {
      this.postState('now');
      return;
    }
    if (samePmLiveStrip(before, after)) return;
    const actionRefs = (strip: PmLiveStrip | undefined) => {
      const items = (strip?.lines ?? []).flatMap<PmLiveReminderItem>(line =>
        line.kind === 'reminder-group' || line.kind === 'more' ? line.items : line.taskControl ?? []);
      return [...items, ...(strip?.taskItems ?? [])].flatMap(item => item.action ? [item.action.ref] : []);
    };
    const nextActions = new Set(actionRefs(after));
    // A retired control can still draft a message about work the PM has already reported on.
    const retiredAction = actionRefs(before).some(ref => !nextActions.has(ref));
    this.postState(retiredAction ? 'now' : 'ordinary');
  }

  bindQueuedRequest(agentId: string, messageId: string, requestId: string): void {
    if (!this.agentIds.has(agentId)) return;
    const message = this.loadHistory(agentId).find(item => item.role === 'user' && item.messageId === messageId);
    if (message && !message.requestId) this.patchHistoryMessage(agentId, message, { requestId });
  }

  private append(agentId: string, message: ChatHistoryMessage, startsTask?: { historyId: string }): void {
    const before = this.withLegacyAdditions(agentId, this.loadHistory(agentId));
    // v0.9.110: the message's id in the task history, given once.
    if (!message.messageId) message.messageId = randomUUID();
    // A receipt may arrive after an awaited snapshot save: its explicit origin, including unknown, wins.
    if ((message.role === 'user' || message.runtimeNotice) && !message.noticeKey?.startsWith('compaction:') && message.handoffConversation === undefined) {
      const origin = this.deps.visibleConversation?.(agentId);
      if (origin) message.handoffConversation = origin;
    }
    const next = appendChatMessage(before, this.ensureSeq(agentId, message));
    // The window is a FIFO of CHAT_HISTORY_LIMIT and drops the oldest message once it is full.
    //
    // v0.9.50 disclosed each drop with a transcript marker, and that was wrong in a way the finding did not
    // anticipate: this runs on EVERY appended message, so past the limit it dropped exactly one message and
    // added exactly one notice, forever. A disclosure that repeats on every message is not a disclosure —
    // it is a line the reader learns to skip, sitting between them and their conversation. (Owner,
    // 2026-08-11.) The panel limit is documented in USAGE; the transcript is not the place to restate it
    // once per message.
    this.presentation.replaceTranscript(agentId, next);
    this.deps.history?.messageAppended(agentId, next[next.length - 1], startsTask);
    this.writeProjection(agentId, serializeChatHistory(next));
    // v0.9.103 (6.2): the window dropped its oldest message. The chat now says so once, in one line at its top.
    if (next.length <= before.length) {
      this.markHistoryTrimmed(agentId, true);
      const retained = new Set(next.map(item => item.seq));
      const dropped = before.filter(item => !retained.has(item.seq));
      for (const item of dropped) this.noteProjectionDisposition(agentId, { id: "msg:" + item.seq, kind: "window-trim" });
      const replies = dropped.flatMap(item => item.turnFinal && item.turnId ? [item.turnId] : []);
      if (replies.length > 0) {
        const turns = this.trimmedReplyTurns(agentId);
        for (const id of replies) { turns.delete(id); turns.add(id); }
        void this.deps.state.update(trimmedReplyTurnsKey(agentId), Array.from(turns).slice(-TRIMMED_REPLY_LIMIT));
      }
    }
  }

  private loadHistory(agentId: string): ChatHistoryMessage[] {
    if (!this.presentation.hasTranscript(agentId)) {
      const stored = deserializeChatHistory(this.deps.state.get(chatHistoryKey(agentId)));
      // v0.9.110: a message this window cleared, replaced or trimmed is not shown again because a stale 0.9.109 copy
      // wrote it back; a new message 0.9.109 wrote is.
      const restored = this.deps.history?.visibleProjection(agentId, stored) ?? stored;
      this.presentation.replaceTranscript(agentId, restored);
      this.deps.history?.observe(agentId);
    }
    // v0.9.103 (6.2): every message this returns has its sequence. The messages are copies, so a sequence given to one
    // here would be lost and given again, differently, on the next read.
    this.initializeSeqs(agentId);
    return this.presentation.transcript(agentId);
  }

  /**
   * v0.9.110: every write of the 50-message chat key goes here, so the history knows what this window wrote and can
   * tell a later change by another version apart from its own.
   */
  private writeProjection(agentId: string, value: ChatHistoryMessage[] | undefined): void {
    // What another version wrote since this window's last write is kept for the history before it is written over.
    this.deps.history?.beforeProjectionWrite(agentId);
    void this.deps.state.update(chatHistoryKey(agentId), value);
    this.deps.history?.projectionWritten(agentId, value);
  }

  /**
   * v0.9.110: before a change that replaces or removes the view (Clear, Archive, Import, removal), what another version
   * added to the key is kept for the history first, so its import lands before the change.
   */
  private absorbLegacyAdditions(agentId: string): void {
    this.deps.history?.beforeProjectionWrite(agentId);
  }

  /**
   * v0.9.110: messages another UnodeAi version wrote into the key since this window's last write stay in the view
   * this window writes from, in time order, instead of being written over.
   */
  private withLegacyAdditions(agentId: string, history: ChatHistoryMessage[]): ChatHistoryMessage[] {
    const shown = new Map<string, number>();
    for (const message of history) {
      const digest = legacyMessageDigest(message);
      shown.set(digest, (shown.get(digest) ?? 0) + 1);
    }
    // The view may already show them: it was read from the same key.
    const additions = (this.deps.history?.beforeProjectionWrite(agentId) ?? []).filter((message) => {
      const digest = legacyMessageDigest(message);
      const held = shown.get(digest) ?? 0;
      if (held > 0) { shown.set(digest, held - 1); return false; }
      return true;
    });
    if (additions.length === 0) return history;
    const merged = [...history, ...additions.map((message) => ({ ...message, seq: this.allocateSeq(agentId) }))]
      .map((message, index) => ({ message, index }))
      .sort((a, b) => (a.message.ts < b.message.ts ? -1 : a.message.ts > b.message.ts ? 1 : a.index - b.index))
      .map(({ message }) => message);
    this.presentation.replaceTranscript(agentId, merged);
    return merged;
  }

  /** Tool-card analogue of loadHistory: restores an agent's persisted (finalized) tool cards on first
   *  access so diffs/command output reappear after a reload. */
  private loadTools(agentId: string): ChatToolActivity[] {
    const cached = this.toolActivities.get(agentId);
    if (cached) {
      return cached;
    }
    const restored = deserializeToolActivities(this.deps.state.get(chatToolsKey(agentId)));
    this.toolActivities.set(agentId, restored);
    return restored;
  }

  private loadReasoning(agentId: string): ChatReasoning[] {
    const cached = this.reasoningItems.get(agentId);
    if (cached) {
      return cached;
    }
    const restored = deserializeReasoningItems(this.deps.state.get(chatReasoningKey(agentId)));
    this.reasoningItems.set(agentId, restored);
    return restored;
  }

  private allocateSeq(agentId: string): number {
    this.initializeSeqs(agentId);
    const next = this.nextSeqs.get(agentId) ?? 0;
    this.nextSeqs.set(agentId, next + 1);
    return next;
  }

  private ensureSeq<T extends { seq?: number }>(agentId: string, item: T): T {
    if (!isFiniteSeq(item.seq)) {
      item.seq = this.allocateSeq(agentId);
    }
    return item;
  }

  private sequenceOf(agentId: string, item: { seq?: number }): number {
    this.ensureSeq(agentId, item);
    return item.seq ?? 0;
  }

  /**
   * A card is placed from durable times in each transcript that shows it (F7-20): right after the latest persisted
   * message, reasoning or tool item of this agent that is not later than the card's start, and first when it is
   * older than all of them. It then keeps that position. Live and restored cards follow the same rule, so a chat
   * shows its cards in the same places whenever it is first opened and after a reload. Nothing new is persisted,
   * so existing histories are placed too.
   */
  private delegationSeq(agentId: string, summary: Pick<DelegationProgressSummary, 'id' | 'startedAt' | 'restored'>): number {
    const key = `${agentId}\0delegation:${summary.id}`;
    const existing = this.stableSeqs.get(key);
    if (existing !== undefined) {
      return existing;
    }
    // Every card, live or restored, sits by its start time. A live card used to take the next position the first
    // time its transcript rendered, so in a chat opened later (a worker's, or a PM you were not watching) every card
    // landed after all of that chat's messages (field test, 2026-09-26).
    let anchor: number | undefined;
    let first: number | undefined;
    for (const item of [...this.loadHistory(agentId), ...this.loadReasoning(agentId), ...this.loadTools(agentId)]) {
      const seq = this.sequenceOf(agentId, item);
      first = first === undefined ? seq : Math.min(first, seq);
      if (item.ts <= summary.startedAt && (anchor === undefined || seq > anchor)) {
        anchor = seq;
      }
    }
    const seq = anchor !== undefined ? anchor + 0.5 : first !== undefined ? Math.max(0, first - 0.5) : this.allocateSeq(agentId);
    this.stableSeqs.set(key, seq);
    return seq;
  }

  private sequenceForStableKey(agentId: string, key: string): number {
    const fullKey = `${agentId}\0${key}`;
    const existing = this.stableSeqs.get(fullKey);
    if (existing !== undefined) {
      return existing;
    }
    const seq = this.allocateSeq(agentId);
    this.stableSeqs.set(fullKey, seq);
    return seq;
  }

  private initializeSeqs(agentId: string): void {
    if (this.initializedSeqs.has(agentId)) {
      return;
    }
    this.initializedSeqs.add(agentId);
    const history = this.loadHistory(agentId);
    const reasoning = this.loadReasoning(agentId);
    const tools = this.loadTools(agentId);
    const streams: Array<Array<{ seq?: number; ts?: string }>> = [history, reasoning, tools, this.compactionMarkers.get(agentId) ?? []];
    let next = 0;
    const unsequenced = streams.map((items) => items.filter((item) => {
      if (!isFiniteSeq(item.seq)) return true;
      item.seq = Math.floor(item.seq);
      next = Math.max(next, item.seq + 1);
      return false;
    }));
    // v0.9.103 (6.2): a row stored without a sequence (written before rows had one) is given one once, after every row
    // that has one, in the order the rows happened: each stream keeps its own order, and the streams are merged by time.
    // The sequence is stored with the row, so a later read, a new row or a reload never moves it.
    const heads = unsequenced.map(() => 0);
    for (;;) {
      let pick = -1;
      for (let stream = 0; stream < unsequenced.length; stream++) {
        const item = unsequenced[stream][heads[stream]];
        if (item && (pick < 0 || (item.ts ?? '') < (unsequenced[pick][heads[pick]].ts ?? ''))) pick = stream;
      }
      if (pick < 0) break;
      unsequenced[pick][heads[pick]++].seq = next++;
    }
    this.nextSeqs.set(agentId, next);
    if (unsequenced[0].length > 0) {
      this.presentation.replaceTranscript(agentId, history);
      this.writeProjection(agentId, serializeChatHistory(history));
    }
    if (unsequenced[1].length > 0) void this.deps.state.update(chatReasoningKey(agentId), serializeReasoningItems(reasoning));
    if (unsequenced[2].length > 0) void this.deps.state.update(chatToolsKey(agentId), serializeToolActivities(tools));
  }

  /** v0.9.96: only the live Workbench page's own generation is copied. Anything else is stale and ignored. */
  private onDraftMessage(
    msg: Extract<ChatWebviewInboundMessage, { command: 'draftEdit' | 'draftSync' }>,
    source: ChatContainer | undefined,
  ): void {
    const mirror = this.deps.draftMirror;
    const surface = this.workbenchSurface;
    if (!mirror || source !== 'workbench' || !surface || msg.surface !== surface) return;
    if (!this.rosterKnown) {
      // Every agent would look missing. The start report waits for the roster, unless the roster failed to load;
      // an edit cannot come before it.
      if (msg.command === 'draftSync' && !this.pendingDraftSync && !this.rosterFailed) this.pendingDraftSync = msg;
      return;
    }
    const live = new Set(this.deps.listAgents().map((agent) => agent.id));
    if (msg.command === 'draftEdit') {
      const pending = mirror.edit(surface, {
        agentId: msg.agentId, text: msg.text, revision: msg.revision, epoch: msg.epoch, overLimit: msg.overLimit === true,
      }, live.has(msg.agentId));
      if (pending) void pending.then((results) => this.postDraftResults(surface, results));
      return;
    }
    // A page VS Code restored holds the newest state and replaces the copy; a page this host created only adds to it.
    const outcome = mirror.sync(surface, msg.drafts, live, this.workbenchSurfaceRestored);
    if (!outcome) return;
    if (outcome.dropped.length > 0) {
      this.postToContainer('workbench', { command: 'draftDropped', surface, agentIds: outcome.dropped });
    }
    void outcome.results.then((results) => this.postDraftResults(surface, results));
  }

  /** A result is about one page generation; a later page never sees an earlier page's results. */
  private postDraftResults(surface: string, results: DraftBackupResult[]): void {
    if (results.length === 0 || this.workbenchSurface !== surface) return;
    this.postToContainer('workbench', { command: 'draftBackup', surface, results });
  }

  private syncAgents(preferredAgentId?: string): ChatAgent[] {
    const agents = this.deps.listAgents().map(agent => {
      // v0.9.108 S2: one spend wording; a session with usage never shows a blank cost, a Codex session is a subscription.
      const turns = Number(agent.turns) || 0; const unknownTurns = Number(agent.unknownTurns) || 0;
      if (turns <= 0 && unknownTurns <= 0) return agent;
      const cost = sessionCostLabel({ costUsd: Number(agent.costUsd) || 0, turns, costBasis: agent.costBasis, partial: agent.costPartial,
        unknownTurns, subscription: agent.backend === 'codex' }, 3, ' used');
      return { ...agent, costLabel: cost.label, ...(cost.title ? { costTitle: cost.title } : {}) };
    });
    const previousAgentId = this.selectedAgentId;
    const previousAgentIds = this.agentIds;
    this.agentIds = new Set(agents.map((a) => a.id));
    // Establish draft incarnations even if no chat has rendered the roster yet.
    if (this.rosterKnown && this.deps.draftMirror &&
      (previousAgentIds.size !== this.agentIds.size || agents.some(agent => !previousAgentIds.has(agent.id)))) {
      this.deps.draftMirror.epochsFor(this.agentIds);
    }
    const preferred = preferredAgentId && this.agentIds.has(preferredAgentId) ? preferredAgentId : undefined;
    if (preferred) {
      this.selectedAgentId = preferred;
    } else if (!this.selectedAgentId || !this.agentIds.has(this.selectedAgentId)) {
      this.selectedAgentId = agents[0]?.id ?? '';
    }
    if (this.selectedAgentId) {
      this.loadHistory(this.selectedAgentId);
      if (!this.modes.has(this.selectedAgentId)) {
        this.modes.set(this.selectedAgentId, 'act');
      }
    }
    if (this.selectedAgentId !== previousAgentId) {
      this.deps.onSelectAgent?.(this.selectedAgentId);
    }
    return agents;
  }

  private currentState(): ChatViewState {
    const agents = this.syncAgents();
    const queued = this.selectedAgentId ? this.deps.queuedStart?.(this.selectedAgentId) : undefined;
    const busyTarget = this.queuedStartBusyTarget;
    const busyAgent = queued && busyTarget?.queuedAgentId === this.selectedAgentId
      && !queued.idleAgents.some(({ id }) => id === busyTarget.targetId)
      ? agents.find(({ id }) => id === busyTarget.targetId) : undefined;
    if (!busyAgent) this.queuedStartBusyTarget = undefined;
    // v0.9.106 (first use): with no agent the Chat is the goal box, not a card asking for a team first. Until the roster
    // is known neither shows, so a restoring roster never flashes the goal box.
    const firstUse = this.rosterKnown ? this.deps.firstUse?.view() : undefined;
    const repair = this.visibleRepair(agents, firstUse?.active);
    const handoff = this.deps.handoffStatus?.(this.selectedAgentId);
    return {
      fileLinkActions: this.fileLinkActions(),
      hostInstanceId: this.hostInstanceId,
      stopGeneration: this.stopGeneration,
      attachmentMemoryBudget: this.attachmentStaging.memoryBudget(),
      attentionSound: this.deps.attentionSoundEnabled?.() === true,
      agents,
      selectedAgentId: this.selectedAgentId,
      handoffStatus: handoff?.text,
      handoffBlocked: handoff?.blocked,
      handoffReviewAvailable: this.deps.handoffReviewAvailable?.(this.selectedAgentId),
      ...(queued ? { queuedStart: { ...queuedStartNotice(queued),
        ...(busyAgent ? { busyNote: `${busyAgent.name} is busy now.` } : {}),
      } } : {}),
      runningAgentIds: Array.from(this.runningAgentIds),
      // In-flight async delegations per coordinator. After v0.9.28 a PM RELEASES its turn on an async
      // dispatch, so while a teammate works the PM is genuinely idle and the composer correctly says "Send".
      // Without this count the PM looks completely idle and then springs to life on the auto-wake — correct
      // behavior that reads as a glitch. Derived from the delegation summaries the chat already renders.
      delegatingCounts: delegatingCountsFrom(this.delegations),
      delegatingOut: delegatingOutFrom(this.delegations),
      waitingResultCounts: Object.fromEntries(agents
        .map((agent) => [agent.id, this.deps.delegationWaitingResults?.(agent.id) ?? 0] as const)
        .filter(([, count]) => count > 0)),
      mode: this.currentMode(this.selectedAgentId),
      compact: this.compact,
      todos: this.selectedAgentId ? this.todos.get(this.selectedAgentId) ?? [] : [],
      pmLive: this.selectedAgentId ? presentPmLiveStrip(this.pmLive.get(this.selectedAgentId), this.closedNotices(this.selectedAgentId)) : undefined,
      ...(this.deps.pmTaskAction ? { pmTaskActionsEnabled: true } : {}),
      approvals: this.deps.getApprovals(),
      managedPolicy: this.deps.getManagedPolicy?.(),
      pendingApprovals: this.approvals.list(),
      ...(this.pendingCodexReviews.size > 0 ? { pendingCodexReviewIds: [...this.pendingCodexReviews]
        .flatMap(([id, entry]) => entry.agentId === this.selectedAgentId ? [id] : []) } : {}),
      codexApprovalGroup: codexApprovalGroup(this.approvals.list()),
      approvalAttention: this.selectedAgentId ? this.approvalAttentionForAgent(this.selectedAgentId) : undefined,
      approvalOutcomes: this.selectedAgentId ? this.approvalOutcomesForAgent(this.selectedAgentId) : [],
      requestLimitOutcomes: this.requestLimitOutcomesFor(this.selectedAgentId),
      outcomeRepairs: this.selectedAgentId ? this.outcomeRepairsForAgent(this.selectedAgentId) : [],
      smoothStreaming: smoothStreamingEnabled(),
      turnEpochs: Object.fromEntries(this.turnEpochs),
      turnStartedAt: Object.fromEntries(this.turnStartedAt),
      turnPhases: Object.fromEntries(this.turnPhases),
      inspectorOpen: this.inspectorOpen,
      changedFileGroups: this.changedFileGroups(agents),
      repair,
      repairCopy: repair ? repairCopyFor(repair, agents.find(agent => agent.id === this.selectedAgentId)?.routeLabel) : undefined,
      announcement: this.announcement,
      composerInsertion: this.composerInsertion,
      ...(this.taskHistoryRequest > 0 ? { taskHistoryRequest: this.taskHistoryRequest } : {}),
      contextMeter: this.selectedAgentId ? this.deps.contextMeter?.(this.selectedAgentId) : undefined,
      rosterReady: this.rosterKnown,
      rosterFailed: this.rosterFailed,
      draftCopy: this.deps.draftMirror?.available() ? 'available' : 'unavailable',
      draftEpochs: this.rosterKnown ? this.deps.draftMirror?.epochsFor(this.agentIds) ?? {} : {},
      draftAdopts: this.rosterKnown ? this.deps.draftMirror?.adoptingAgents(this.agentIds) ?? [] : [],
      ...(firstUse ? { firstUse } : {}),
    };
  }

  private closedNotices(agentId: string): string[] {
    let keys = this.dismissedNotices.get(agentId);
    if (!keys) {
      keys = readDismissedNotices(this.deps.state.get(dismissedNoticesKey(agentId)));
      this.dismissedNotices.set(agentId, keys);
    }
    return keys;
  }

  private dismissNotice(agentId: string, noticeKey: string): void {
    if (agentId !== this.selectedAgentId || !this.agentIds.has(agentId)) return;
    const items = presentNotices(this.transcriptItems(agentId), this.closedNotices(agentId));
    const notice = items.find(item => item.notice?.key === noticeKey && !item.notice.hidden)?.notice;
    const strip = this.pmLive.get(agentId);
    const stripKey = strip?.dismissKeys?.includes(noticeKey) || Object.values(strip?.quietDismissKeys ?? {}).includes(noticeKey)
      || strip?.lines.some(line => line.kind === 'reminder-group' && line.items.some(item => item.dismissKey === noticeKey));
    if (!notice && !stripKey) return; // Pending approvals have no notice identity.
    const keys = [...new Set([...this.closedNotices(agentId), ...(notice?.keys ?? [noticeKey])])].slice(-DISMISSED_NOTICE_LIMIT);
    this.dismissedNotices.set(agentId, keys);
    void this.deps.state.update(dismissedNoticesKey(agentId), keys);
    this.postState();
  }

  /**
   * The rail reports the team, not merely the currently selected conversation. Read the existing
   * per-agent checkpoint record directly so selecting the PM never creates a second edit-history truth.
   */
  private changedFileGroups(agents: ChatAgent[]): ChangedFileGroup[] {
    if (!this.deps.getCheckpoints) { return []; }
    const names = new Map(agents.map((agent) => [agent.id, agent.name]));
    return [...groupChangedFilesByAgent(this.deps.getCheckpoints()).entries()]
      .map(([agentId, files]) => ({ agentId, agentName: names.get(agentId) ?? agentId, files }))
      .sort((a, b) => a.agentName.localeCompare(b.agentName));
  }

  /** Host-owned rail visibility, so the title-bar toggle and the remembered state stay outside the
   *  webview. Posting state is enough — the rail is a CSS class, not a re-render. */
  setInspectorOpen(open: boolean): void {
    if (this.inspectorOpen === open) {
      return;
    }
    this.inspectorOpen = open;
    this.postState('now');
  }

  isInspectorOpen(): boolean {
    return this.inspectorOpen;
  }

  /** Called when a checkpoint is recorded so the rail reflects an edit that just landed. */
  refreshChangedFiles(): void {
    if (this.inspectorOpen) {
      this.postState();
    }
  }

  /** Revert controls read the folded history, which can settle after the turn's last redraw. */
  refreshRecoveryMarks(agentId: string): void {
    if (agentId === this.selectedAgentId) this.postState();
  }

  /**
   * Post to a webview and NOTICE when it does not arrive.
   *
   * `postMessage` resolves `false` when the message was not delivered. Every call site used to discard that
   * with `void`, which made a dropped push unfalsifiable: no log, no test, no signal — the webview simply
   * kept rendering whatever it last received, and content appeared to vanish. A failure mode nobody can
   * observe cannot be investigated, and it was one of two open candidates for a field report of a
   * disappearing reply.
   *
   * **This counts and reports; it deliberately does not retry.** Retrying an unmeasured failure is a guess
   * wearing a fix's clothes, and it would destroy the very signal this exists to produce.
   */
  private postToWebview(webview: vscode.Webview | undefined, message: ChatWebviewOutboundMessage, surface: string): void {
    if (!webview) {
      return;
    }
    void Promise.resolve(webview.postMessage(message)).then(
      (delivered) => {
        if (delivered === false) {
          this.recordUndeliveredPush(surface, message);
        }
      },
      (err) => this.recordUndeliveredPush(surface, message, err),
    );
  }

  private recordUndeliveredPush(surface: string, message: unknown, err?: unknown): void {
    this.undeliveredStatePushes++;
    this.lastUndeliveredSurface = surface;
    const command = (message as { command?: unknown } | undefined)?.command;
    if (command === "transcriptSnapshot" || command === "transcriptDelta" || command === "transcriptFrame") {
      const cursor = this.projectionPages.get(surface as ChatContainer);
      if (cursor && cursor.token === (message as { token: number }).token) cursor.revision = -1;
    }
    console.warn(
      `[UnodeAi] webview push not delivered (surface=${surface}, command=${String(command ?? 'unknown')}, `
      + `total=${this.undeliveredStatePushes})${err ? `: ${String(err)}` : ''}`
    );
  }

  /** Malformed webview traffic is dropped at the protocol boundary and counted for diagnosis. */
  private recordRejectedWebviewMessage(reason: string): void {
    this.rejectedWebviewMessages++;
    console.warn(`[UnodeAi] rejected chat webview message (${reason}; total=${this.rejectedWebviewMessages})`);
  }

  /** Rejected webview-message count, exposed only for diagnostics and boundary tests. */
  rejectedWebviewMessageCount(): number {
    return this.rejectedWebviewMessages;
  }

  /** Undelivered-push count, for tests and for anyone deciding whether a vanished message was a lost push. */
  undeliveredPushCount(): number {
    return this.undeliveredStatePushes;
  }

  /** Passive disappearance observations, retained only for the current extension-host lifetime. */
  renderedTranscriptDisappearanceLog(): readonly RenderedTranscriptDisappearance[] {
    return this.renderedTranscriptDisappearances;
  }

  /** Number of ordinary FIFO transcript trims observed by this extension-host lifetime. */
  renderedTranscriptWindowTrimCount(): number {
    return this.renderedTranscriptWindowTrimObservations;
  }

  private postsHeld = 0;
  private handlingPageMessage = false;
  private pendingStatePost?: 'full' | 'results';
  private toolStartAwaitingPost = false;
  private heldImmediatePost = false;
  private statePostTimer?: ReturnType<typeof setTimeout>;
  private nextStatePostAt = -Infinity;
  private postedAnnouncementSeq = 0;

  /**
   * v0.9.103: what `run` changes is shown in one state, after it. A reply and the records and Job outcome it closed
   * arrive in one host event; posted one by one, a card between them said something the next state took back.
   */
  holdPosts(run: () => void): void {
    this.postsHeld += 1;
    try {
      run();
    } finally {
      this.postsHeld -= 1;
      if (this.postsHeld === 0) {
        const immediate = this.heldImmediatePost || this.afterHeldPosts.length > 0;
        this.heldImmediatePost = false;
        if (this.pendingStatePost) this.postState(immediate ? 'now' : 'ordinary');
        this.runAfterHeldPosts();
      }
    }
  }

  /** v0.9.110: run what waited for the held state, now that it is posted. */
  private runAfterHeldPosts(): void {
    const waiting = this.afterHeldPosts;
    this.afterHeldPosts = [];
    for (const run of waiting) {
      try { run(); } catch { /* one deferred post never stops another */ }
    }
  }

  private noteProjectionDisposition(agentId: string, disposition: TranscriptDisposition): void {
    const prior = this.projections.get(agentId)?.snapshot();
    if (!this.projectionRowsIncludingEarlier(prior?.orderedItems.map(item => item.row) ?? []).some(row => transcriptRowId(row) === disposition.id)) return;
    let pending = this.projectionDispositions.get(agentId);
    if (!pending) this.projectionDispositions.set(agentId, pending = new Map());
    pending.set(disposition.id, disposition);
  }

  private resetTranscriptProjection(agentId: string): void {
    this.metadataRedirectKeys.delete(agentId);
    void this.deps.state.update(CHAT_METADATA_REDIRECT_KEYS_PREFIX + agentId, undefined);
    this.projectionDispositions.delete(agentId);
    this.deletedRequestRows.delete(agentId);
    this.projections.delete(agentId);
    this.generations.set(agentId, (this.generations.get(agentId) ?? 0) + 1);
  }

  private commitProjection(state: ChatViewState): ChatProjectionCommit {
    const agentId = state.selectedAgentId;
    if (this.projectionAgent !== agentId) {
      this.projectionAgent = agentId;
      this.projectionSelection++;
    }
    const commit = this.deriveProjection(state);
    const pending = this.projectionDispositions.get(agentId);
    for (const disposition of commit.snapshot.dispositions) pending?.delete(disposition.id);
    if (!pending?.size) this.projectionDispositions.delete(agentId);
    this.projections.set(agentId, new LiveTranscriptProjection(commit.snapshot));
    return commit;
  }

  private projectionRowsIncludingEarlier(rows: readonly ChatViewRow[]): ChatViewRow[] {
    return rows.flatMap<ChatViewRow>(row => row.kind === 'earlierResults' ? [row, ...row.cards] : [row]);
  }

  private deriveProjection(state: ChatViewState, readOnly = false): ChatProjectionCommit {
    const agentId = state.selectedAgentId;
    const identity = { hostInstanceId: this.hostInstanceId, agentId, conversationId: agentId || 'none', generation: this.generations.get(agentId) ?? 0 };
    const prior = this.projections.get(agentId)?.snapshot();
    const orderedRows = agentId ? this.viewRows(agentId, readOnly) : [];
    const ids = new Set(this.projectionRowsIncludingEarlier(orderedRows).map(transcriptRowId));
    const dispositions: TranscriptDisposition[] = [];
    const previousRows = this.projectionRowsIncludingEarlier(prior?.orderedItems.map(item => item.row) ?? []);
    for (const row of previousRows) {
      const id = transcriptRowId(row);
      if (ids.has(id)) continue;
      const explicit = this.projectionDispositions.get(agentId)?.get(id);
      if (explicit) dispositions.push(explicit);
      else if (this.deletedRequestRows.get(agentId)?.has(id)) dispositions.push({ id, kind: 'deleted' });
      else if (this.replacedByJobOutcome(agentId, id)) dispositions.push({ id, kind: 'replaced' });
    }
    // Earlier results is a derived group, not a second record. It leaves only when every member is
    // still represented in the new projection or has its own exact disposition; never exempt a missing member.
    const disposed = new Set(dispositions.map(item => item.id));
    for (const row of previousRows) {
      if (row.kind === 'earlierResults' && !ids.has(transcriptRowId(row))
        && row.cards.every(card => ids.has(transcriptRowId(card)) || disposed.has(transcriptRowId(card)))) {
        dispositions.push({ id: transcriptRowId(row), kind: 'replaced' });
      }
    }
    const { pendingApprovals, codexApprovalGroup, approvalAttention, approvalOutcomes, requestLimitOutcomes, outcomeRepairs,
      runningAgentIds, delegatingCounts, delegatingOut, waitingResultCounts, queuedStart, turnStartedAt, turnPhases } = state;
    return buildTranscriptProjection(identity, { orderedRows, dispositions,
      dock: { pendingApprovals, codexApprovalGroup, approvalAttention, approvalOutcomes, requestLimitOutcomes, outcomeRepairs },
      liveness: { runningAgentIds, delegatingCounts, delegatingOut, waitingResultCounts, queuedStart, turnStartedAt, turnPhases },
      window: { trimmed: !!agentId && this.historyTrimmed(agentId) } }, prior);
  }

  /** Read-only display projection of current normalized facts, without advancing delivery. */
  projectionForTests(): ChatProjection { return this.deriveProjection(this.currentState(), true).snapshot; }

  private publishProjection(commit: ChatProjectionCommit, state: ChatViewState): void {
    const announcementTarget = this.chatDeliveryTarget();
    for (const container of ['sidebar', 'workbench'] as const) {
      const view = container === 'sidebar' ? this.sidebarView : this.workbenchPanel;
      if (!view || !this.chatSurfaceVisible(container)) continue;
      const cursor = this.projectionPages.get(container);
      if (!cursor) continue;
      const delta = commit.delta && cursor.selection === this.projectionSelection && cursor.revision === commit.delta.baseRevision ? commit.delta : undefined;
      const subscription: TranscriptSubscription = { page: cursor.page, selection: this.projectionSelection,
        token: delta ? cursor.token : ++this.projectionToken };
      this.projectionPages.set(container, { ...subscription, revision: commit.snapshot.revision });
      this.postToWebview(view.webview, { ...encodeTranscript(subscription, commit.snapshot, delta),
        state: this.projectionShell(this.composerStateForContainer(state, container)), announce: announcementTarget === container }, container);
      this.publishAway(container, subscription, commit.snapshot, state);
    }
    this.suggestionOffer?.postWhenVisible?.();
  }

  /** The frame payload is built once; only delivery metadata differs by page. */
  private publishLiveDelta(cursor: ChatProjectionCursor, frame: TranscriptFrame): void {
    let recoveryState: ChatViewState | undefined;
    for (const container of ['sidebar', 'workbench'] as const) {
      const view = container === 'sidebar' ? this.sidebarView : this.workbenchPanel;
      const page = this.projectionPages.get(container);
      if (!view || !this.chatSurfaceVisible(container) || !page) continue;
      const selection = this.projectionSelection;
      const contiguous = page.selection === selection && page.revision === frame.revision - 1;
      const subscription = contiguous ? page : { page: page.page, selection, token: ++this.projectionToken, revision: frame.revision };
      const message: ChatWebviewOutboundMessage = contiguous
        ? { command: 'transcriptFrame', token: page.token, frame }
        // A page that missed a state push needs the composer shell as well as the transcript.
        // Read it only on recovery, never on the contiguous frame path.
        : { ...encodeTranscript({ page: subscription.page, selection, token: subscription.token }, cursor.snapshot()),
          state: this.projectionShell(this.composerStateForContainer(recoveryState ??= this.currentState(), container)) };
      subscription.revision = frame.revision;
      if (!contiguous) this.projectionPages.set(container, subscription);
      this.postToWebview(view.webview, message, container);
    }
  }

  awayWindowBlurred(): void {
    this.clearAwayFocus();
    this.noteAwayDeparture();
  }

  private noteAwayDeparture(): void { this.deps.away?.host.depart(new Date().toISOString()); }

  refreshAway(): void {
    this.awayDetails = undefined;
    if (this.awayFocus && this.selectedAgentId === this.deps.away?.pmId()) this.postState();
  }

  reopenAwaySummary(receipt: AwayReceipt): void {
    const pm = this.deps.away?.pmId();
    if (!pm) return;
    this.selectAgent(pm);
    this.awayReplay = receipt;
    this.openWorkbench(false);
    this.postState();
  }

  private clearAwayFocus(source?: ChatContainer): void {
    if (source && this.awayFocus?.source !== source) return;
    this.deps.away?.host.leave();
    this.awayFocus = undefined;
  }

  private onAwayMessage(msg: Extract<ChatWebviewInboundMessage, { command: 'awayFocus' | 'awayInteraction' | 'awayApplied' | 'awayAction' }>,
    source: ChatContainer | undefined): void {
    const deps = this.deps.away;
    if (!deps || !source || this.projectionPages.get(source)?.page !== msg.page) return;
    if (msg.command === 'awayFocus' && !msg.focused) { this.clearAwayFocus(source); return; }
    const view = source === 'sidebar' ? this.sidebarView : this.workbenchPanel;
    if (!view?.visible || !deps.windowFocused()) return;
    if (msg.command === 'awayInteraction') { deps.host.interact(new Date().toISOString()); return; }
    if (msg.command === 'awayFocus') {
      this.awayFocus = { source, page: msg.page };
      this.postState();
      return;
    }
    const agentId = this.selectedAgentId;
    if (this.awayFocus?.source !== source || this.awayFocus.page !== msg.page) return;
    if (msg.command === 'awayApplied') { deps.host.acknowledge(msg.page, agentId, msg.receipt); return; }
    if (agentId !== deps.pmId()) return;
    const receipt = deps.host.active(msg.page, agentId, msg.receipt);
    if (!receipt || deps.projectId() !== receipt.summary.period.projectId) return;
    if (msg.action === 'dismiss') {
      deps.host.dismiss();
      for (const decision of receipt.summary.waiting) if (decision.state === 'expired') deps.dismissExpired(decision.sourceId);
      this.awayDetails = undefined;
      const subscription = this.projectionPages.get(source)!;
      this.postToContainer(source, { command: 'awaySummary', page: msg.page, agentId, receipt: msg.receipt,
        transcriptToken: subscription.token, revision: subscription.revision });
      return;
    }
    const current = deps.read(agentId);
    if (current?.projectId !== receipt.summary.period.projectId) return;
    if (msg.action === 'pm-message') {
      const message = receipt.summary.pmMessage;
      this.postToContainer(source, { command: 'awayRevealMessage', page: msg.page,
        ...(message.state === 'unseen' ? { turnId: message.id } : {}) });
      return;
    }
    if (msg.action === 'approval' || msg.action === 'repeat' || msg.action === 'waiting-detail'
      || msg.action === 'allow' || msg.action === 'deny') {
      const decision = receipt.summary.waiting[msg.index];
      if (!decision) return;
      if (msg.action === 'repeat' && decision.kind === 'approval' && decision.state === 'expired') deps.repeat(agentId, decision.sourceId);
      if ((msg.action === 'allow' || msg.action === 'deny') && decision.kind === 'approval' && decision.state === 'open') {
        const pending = this.approvals.list().find(item => item.id === decision.sourceId && item.kind !== 'request-limit');
        if (pending) this.approvals.resolve(pending.id, { action: msg.action === 'allow' ? 'once' : 'deny' },
          this.deps.approverIdentity?.() || 'local-user');
      }
      if (msg.action === 'approval' && decision.kind === 'approval' && decision.state === 'open') {
        const pending = this.approvals.list().find(item => item.id === decision.sourceId);
        if (!pending) return;
        if (pending.agentId) this.selectAgent(pending.agentId);
        this.approvalToReveal = pending.id;
        this.openWorkbench(false);
        this.postToVisible({ command: 'focusApproval', id: pending.id });
      }
      if (msg.action === 'waiting-detail' && decision.kind !== 'approval') deps.inspect(agentId, decision.sourceId, false);
      return;
    }
    const row = receipt.summary[msg.action === 'continue' ? 'unfinished' : msg.action]?.[msg.index];
    if (row?.runId && (msg.action !== 'continue' || deps.canContinue(agentId, row.runId))) deps.inspect(agentId, row.runId, msg.action === 'continue');
    else if (row?.requestId && msg.action !== 'continue') {
      const record = current.closeouts.find(item => item.recordId === row.sourceId && item.rootAgentId === agentId);
      if (record) this.postToContainer(source, { command: 'awayRevealMessage', page: msg.page, turnId: record.terminalTurnId });
    }
  }

  private readAwaySnapshot(agentId: string): AwaySnapshot | undefined {
    const deps = this.deps.away;
    const read = deps?.read(agentId);
    if (!deps || !read) return;
    const history = this.loadHistory(agentId);
    const reply = [...history].reverse().find(item => item.role === 'agent' && item.turnFinal && !item.runtimeNotice && !item.isError);
    const record = read.closeouts.find(item => item.rootAgentId === agentId && item.terminalTurnId === reply?.turnId);
    let pmMessage: AwayPmMessage = { state: reply || read.closeouts.some(item => item.rootAgentId === agentId) ? 'unknown' : 'clear' };
    if (reply?.turnId && record && Number.isFinite(Date.parse(reply.ts))) {
      const id = reply.turnId;
      const admittedAfter = !!read.lastHumanReplyAt && Date.parse(read.lastHumanReplyAt) > Date.parse(reply.ts);
      pmMessage = admittedAfter || deps.host.sawPmTurn(id) || deps.host.hasSeen(awayPmMessageTriggerId(id)) ? { state: 'clear' }
        : { state: 'unseen', id, at: reply.ts, requestId: record.requestId };
    }
    const requestTitles = new Map(read.requestTitles);
    for (const item of history) {
      if (item.role === 'user' && item.requestId && !requestTitles.has(item.requestId)) requestTitles.set(item.requestId, item.text);
    }
    const agentNames = new Map(this.deps.listAgents().map(({ id, name }) => [id, name]));
    return { ...read, requestTitles, pmMessage, agentNames };
  }

  private publishAway(source: ChatContainer, subscription: TranscriptSubscription, projection: ChatProjection, state: ChatViewState): void {
    const deps = this.deps.away;
    const agentId = state.selectedAgentId;
    const projectId = deps?.projectId();
    if (!deps || !projectId || !agentId || !deps.windowFocused()
      || this.awayFocus?.source !== source || this.awayFocus.page !== subscription.page) return;
    const pm = agentId === deps.pmId();
    const now = new Date().toISOString();
    deps.host.begin(subscription.page, agentId, now);
    const replay = pm && source === 'workbench' ? this.awayReplay : undefined;
    if (replay) {
      if (replay.summary.period.projectId === projectId) deps.host.reopen(subscription.page, agentId, replay);
      this.awayReplay = undefined;
    }
    const from = deps.host.returnFrom();
    const afterDeparture = (at: string) => !!from && Date.parse(at) > Date.parse(from);
    const shown: string[] = [];
    let pmTurn: string | undefined;
    for (const { row } of projection.orderedItems) {
      if (row.beforeOldest) continue;
      if (row.kind === 'message' && row.turnFinal && row.turnId && !row.live && !row.notice?.hidden) {
        if (pm) {
          if (!row.isError && !row.runtimeNotice) pmTurn = row.turnId;
        } else if (afterDeparture(row.ts)) shown.push(awayShownTurnId(row.turnId));
      }
      if (!pm && from) {
        if (row.kind === 'jobOutcome') shown.push(awayShownRunId(row.id.slice('outcome:'.length)));
        if (row.kind === 'delegation') {
          for (const item of row.items) if (item.completedAt && afterDeparture(item.completedAt)) {
            shown.push(awayShownTaskId(item.id, item.completedAt));
          }
        }
      }
    }
    const snapshot = pm && !replay && deps.host.needsReturn() ? this.readAwaySnapshot(agentId) : undefined;
    const build = deps.host.build(subscription.page, agentId, now, { pm, snapshot, shown, pmTurn });
    if (!build) return;
    if (snapshot) this.rememberAwayDetails(snapshot, agentId);
    const receipt = build.card?.summary.period.projectId === projectId ? build.card : undefined;
    if (receipt && this.awayDetails?.projectId !== projectId) {
      const current = deps.read(agentId);
      if (current) this.rememberAwayDetails(current, agentId);
    }
    const details = this.awayDetails;
    const card = receipt && awayCardView(receipt, {
      name: deps.name,
      live: decision => state.pendingApprovals.some(item => item.id === decision.sourceId),
      repeatable: decision => details?.expired.has(decision.sourceId) === true,
      activeDetail: decision => decision.kind !== 'approval' && details?.runs.has(decision.sourceId) === true,
      workDetail: row => (row.runId ? details?.runs.has(row.runId) : details?.requests.has(row.sourceId)) === true,
      canContinue: row => !!row.runId && deps.canContinue(agentId, row.runId),
    });
    this.postToContainer(source, { command: 'awaySummary', page: subscription.page, agentId, receipt: build.token,
      transcriptToken: subscription.token, revision: projection.revision, card });
  }

  private rememberAwayDetails(snapshot: Pick<AwaySnapshot, 'projectId' | 'runs' | 'closeouts' | 'decisionsAtReturn'>, agentId: string): void {
    this.awayDetails = { projectId: snapshot.projectId, runs: new Set(snapshot.runs.map(run => run.id)),
      requests: new Set(snapshot.closeouts.filter(record => record.rootAgentId === agentId).map(record => record.recordId)),
      expired: new Set(snapshot.decisionsAtReturn.filter(decision => decision.state === 'expired').map(decision => decision.sourceId)) };
  }

  private postState(urgency: 'ordinary' | 'now' = 'ordinary'): void {
    this.requestStatePost('full', urgency);
  }

  private requestStatePost(kind: 'full' | 'results', urgency: 'ordinary' | 'now'): void {
    if (this.disposed) return;
    if (kind === 'full' || !this.pendingStatePost) this.pendingStatePost = kind;
    if (!this.chatDeliveryTarget()) {
      this.pausePostsIfHidden();
      return;
    }
    // Announcements use one sequence slot. Publish a new one before another event can replace it.
    const now = urgency === 'now' || this.handlingPageMessage || this.postedAnnouncementSeq !== this.announcementSeq;
    if (this.postsHeld > 0) {
      this.heldImmediatePost ||= now;
      return;
    }
    const remaining = this.nextStatePostAt - performance.now();
    if (!now && remaining > 0) {
      this.statePostTimer ??= setTimeout(() => {
        try { this.flushStatePost(); }
        catch (error) { console.warn('[UnodeAi] Delayed chat refresh failed.', error); }
      }, Math.ceil(remaining));
      return;
    }
    this.flushStatePost();
  }

  private pausePostsIfHidden(): void {
    if (this.chatDeliveryTarget()) return;
    clearTimeout(this.statePostTimer);
    this.statePostTimer = undefined;
    // An announcement is an event for a listening page, not a message to replay on reveal.
    this.postedAnnouncementSeq = this.announcementSeq;
  }

  private flushStatePost(): void {
    clearTimeout(this.statePostTimer);
    this.statePostTimer = undefined;
    const kind = this.pendingStatePost;
    if (!kind || this.disposed || !this.chatDeliveryTarget()) return;
    this.pendingStatePost = undefined;
    const startedAt = performance.now();
    try {
      if (kind === 'results') this.publishChangedResults();
      else {
        this.publishState();
        this.toolStartAwaitingPost = false;
      }
    } catch (error) {
      // Keep the failed work for the next request, with full state taking precedence.
      if (kind === 'full' || !this.pendingStatePost) this.pendingStatePost = kind;
      throw error;
    } finally {
      const endedAt = performance.now();
      // Keep ordinary refreshes at least 250 ms apart. After a slow build, yield for up to
      // one second so other host work can run before the next ordinary refresh.
      this.nextStatePostAt = Math.max(startedAt + 250, endedAt + Math.min(endedAt - startedAt, 1000));
    }
  }

  private publishState(): void {
    const state = this.currentState();
    if (state.pendingApprovals.length > 0 && this.isShowing()) this.deps.approvalCardsVisible?.(state.pendingApprovals);
    this.observeRepairState(state.repair, state.repairCopy);
    state.announcement = this.announcementSeq !== this.postedAnnouncementSeq ? this.announcement : undefined;
    this.postedAnnouncementSeq = this.announcementSeq;
    this.publishProjection(this.commitProjection(state), state);
  }

  private projectionShell(state: ChatViewState): Omit<ChatViewState, keyof ChatDock | keyof ChatLiveness> {
    const { pendingApprovals: _pending, codexApprovalGroup: _group, approvalAttention: _attention, approvalOutcomes: _outcomes, requestLimitOutcomes: _limits,
      outcomeRepairs: _repairs, runningAgentIds: _running, delegatingCounts: _delegating, delegatingOut: _out,
      waitingResultCounts: _waiting, queuedStart: _queued, turnStartedAt: _started, turnPhases: _phases, ...shell } = state;
    return shell;
  }

  private composerStateForContainer(state: ChatViewState, container: ChatContainer): ChatViewState {
    const scoped = this.composerInsertion?.container && this.composerInsertion.container !== container
      ? { ...state, composerInsertion: undefined }
      : state;
    return container === 'sidebar' && state.firstUse?.active && this.workbenchPanel?.visible
      ? { ...scoped, firstUseInWorkbench: true }
      : scoped;
  }

  private visibleRepair(agents: readonly ChatAgent[], firstUseActive?: boolean): ChatRepairState | undefined {
    if (agents.length === 0) {
      return firstUseActive || (this.deps.firstUse && !this.rosterKnown) ? undefined : 'no-team';
    }
    if (this.repairState === 'missing-credential' && this.repairStateAgentId !== this.selectedAgentId) return undefined;
    return this.repairState;
  }

  private observeHiddenRepair(agents: readonly ChatAgent[]): void {
    const repair = this.visibleRepair(agents, this.rosterKnown && this.deps.firstUse?.view()?.active);
    const copy = repair ? repairCopyFor(repair, agents.find(agent => agent.id === this.selectedAgentId)?.routeLabel) : undefined;
    this.observeRepairState(repair, copy);
  }

  private observeRepairState(repair: ChatRepairState | undefined, copy: ChatRepairCopy | undefined): void {
    if (!this.repairAnnouncementInitialized) {
      this.repairAnnouncementInitialized = true;
      this.lastRepairForAnnouncement = repair;
      return;
    }
    if (copy && repair !== this.lastRepairForAnnouncement) {
      this.queueAnnouncement(copy.detail ? `${copy.title}. ${copy.detail}` : copy.title, 'polite');
    }
    this.lastRepairForAnnouncement = repair;
  }

  /**
   * The settled request limit cards of one conversation, oldest first. A card that belongs to no known agent is
   * shown in every conversation, so its outcome is never lost from view.
   */
  private requestLimitOutcomesFor(agentId: string): ChatRequestLimitOutcome[] {
    const outcomes: ChatRequestLimitOutcome[] = [];
    for (const [approvalId, card] of this.requestLimitCards) {
      if (!card.settlement || (card.agentId !== undefined && card.agentId !== agentId)) continue;
      const text = requestLimitSettledText(card.settlement);
      outcomes.push({ approvalId, settlement: card.settlement, title: text.message, detail: text.detail });
    }
    return outcomes;
  }

  /**
   * Keep the state of a request limit card as its events arrive; false for every other approval. A request has
   * one card at a time, so a new card of a request replaces that request's settled one.
   */
  private noteRequestLimitEvent(event: ApprovalEvent): boolean {
    if (event.type === 'pending') {
      if (event.approval.action.kind !== 'request-limit') return false;
      const request = this.approvals.list().find((approval) => approval.id === event.approval.id);
      for (const [cardId, card] of this.requestLimitCards) {
        if (card.settlement && card.sessionId === event.approval.sessionId) this.requestLimitCards.delete(cardId);
      }
      this.requestLimitCards.set(event.approval.id, {
        ...(request?.agentId ? { agentId: request.agentId } : {}),
        sessionId: event.approval.sessionId,
      });
      const actions = REQUEST_LIMIT_ACTIONS.map((action) => action.label).join(' or ');
      this.queueAnnouncement(`${request?.limitMessage ?? 'A request reached a limit you set.'} Choose ${actions}.`, 'assertive');
      return true;
    }
    const card = this.requestLimitCards.get(event.approvalId);
    if (!card) return false;
    card.settlement = requestLimitSettlementOfEvent(event);
    const settled = [...this.requestLimitCards].filter(([, kept]) => kept.settlement);
    for (const [cardId] of settled.slice(0, Math.max(0, settled.length - REQUEST_LIMIT_SETTLED_KEPT))) {
      this.requestLimitCards.delete(cardId);
    }
    const text = requestLimitSettledText(card.settlement);
    // Global decisions appear only in chats that exist at settlement, not in every future conversation.
    for (const agent of this.deps.listAgents()) {
      if (card.agentId !== undefined && card.agentId !== agent.id) continue;
      this.postRuntimeNoticeOnce(agent.id, `request-limit/${event.approvalId}`, `${text.message}\n\n${text.detail}`);
    }
    this.queueAnnouncement(`${text.message}. ${text.detail}`, 'polite');
    return true;
  }

  private handleApprovalEvent(event: ApprovalEvent): void {
    if (this.noteRequestLimitEvent(event)) {
      // A request limit decision is not a permission: no approval outcome, timeout card or repair follows it.
    } else if (event.type === 'pending') {
      this.queueAnnouncement(
        `${event.approval.agent.name} needs your approval to ${lowercaseFirst(event.approval.action.summary)}.`,
        'assertive',
      );
    } else if (event.type === 'expired') {
      this.postRuntimeNoticeOnce(event.agent.id, `approval-expired/${event.approvalId}`,
        'Approval denied — timed out. No decision arrived before the human approval window closed. '
        + 'This request is finished and cannot be approved after the timeout. If you still want it done, ask the agent in this chat to try again.');
      this.approvalOutcomes.set(event.approvalId, {
        state: 'timed_out',
        approvalId: event.approvalId,
        agentId: event.agent.id,
        sessionId: event.sessionId,
      });
      this.deps.onOutcomeRepair?.({
        outcomeId: event.approvalId,
        category: 'consent-timeout',
        state: 'unavailable',
        agentId: event.agent.id,
        sessionId: event.sessionId,
        recordedAt: event.expiredAt,
      });
      this.queueAnnouncement(`Approval for ${event.agent.name} timed out and was denied.`, 'polite');
    } else {
      if (event.type === 'withdrawn') {
        this.queueAnnouncement(`Approval for ${event.agent.name} was withdrawn because the agent was stopped.`, 'polite');
      }
      // A human decision may clear only its own still-pending outcome. A different timeout on the same
      // agent remains visible until that agent begins a later turn.
      this.approvalOutcomes.delete(event.approvalId);
    }
    for (const listener of this.approvalListeners) {
      listener(event);
    }
  }

  private scheduleLiveMarkdownFrame(agentId: string, kind: 'message' | 'reasoning', epoch: number): void {
    if (!this.chatDeliveryTarget()) return;
    const timers = kind === 'message' ? this.liveMessageTimers : this.liveReasoningTimers;
    if (timers.has(agentId)) {
      return;
    }
    // A frame costs O(live tail), not O(document) — LiveMarkdown settles everything a blank line has closed.
    // But one enormous block (a 200-line code fence, a long table) has no blank line to settle on, so its
    // tail IS the whole thing, and 60 fps of that is what melted the extension host. Back off when the tail
    // gets big: nobody perceives 60 fps in a wall of streaming code, and it bounds the worst case instead of
    // leaving a cliff for the next long reply to fall off.
    const markdown = kind === 'message' ? this.liveMessageMarkdown.get(agentId) : this.liveReasoningMarkdown.get(agentId);
    const heavy = (markdown?.liveTailLength() ?? 0) > LIVE_MARKDOWN_HEAVY_TAIL;
    const handle = setTimeout(() => {
      timers.delete(agentId);
      this.flushLiveMarkdownFrame(agentId, kind, false, epoch);
    }, heavy ? LIVE_MARKDOWN_HEAVY_FRAME_MS : LIVE_MARKDOWN_FRAME_MS);
    timers.set(agentId, handle);
  }

  private flushLiveMarkdownFrame(agentId: string, kind: 'message' | 'reasoning', flush = false, epoch = this.currentTurnEpoch(agentId)): MarkdownBlock[] | undefined {
    if (epoch !== this.currentTurnEpoch(agentId)) {
      return undefined;
    }
    const timers = kind === 'message' ? this.liveMessageTimers : this.liveReasoningTimers;
    const pending = timers.get(agentId);
    if (pending) {
      clearTimeout(pending);
      timers.delete(agentId);
    }
    const markdown = kind === 'message'
      ? this.liveMessageMarkdown.get(agentId)
      : this.liveReasoningMarkdown.get(agentId);
    if (!markdown) {
      return undefined;
    }
    const frame = markdown.snapshot();
    // The pending state includes both sides of a tool boundary in transcript order.
    if (frame && !flush && agentId === this.selectedAgentId && !this.toolStartAwaitingPost && this.chatDeliveryTarget()) {
      const live = kind === 'message' ? this.liveMessages.get(agentId) : this.liveReasoning.get(agentId);
      const cursor = this.projections.get(agentId);
      const id = kind === 'message' ? 'msg:' + live?.seq : 'reasoning:' + live?.seq;
      let start: ChatViewRow | undefined;
      if (cursor && !cursor.hasLive(id)) {
        const message = this.liveMessages.get(agentId);
        const reasoning = this.liveReasoning.get(agentId);
        if (kind === 'message' && message) start = { ...withoutFileLinkRoots(message), kind: 'message', text: '', live: true };
        if (kind === 'reasoning' && reasoning) start = { kind: 'reasoning', id: reasoning.id, ts: reasoning.ts, seq: reasoning.seq, text: '', live: true };
      }
      const delta = this.postsHeld === 0 && cursor && patchTranscriptProjection(cursor, id, frame.replaceFrom, frame.blocks, frame.allBlocks, start);
      if (!cursor || !delta) this.postState('now');
      else this.publishLiveDelta(cursor, delta);
    }
    return frame?.allBlocks ?? markdown.finish();
  }

  private clearLiveMarkdown(agentId: string): void {
    this.liveMessages.delete(agentId);
    this.liveMessageMarkdown.delete(agentId);
    this.liveReasoning.delete(agentId);
    this.liveReasoningMarkdown.delete(agentId);
    const messageTimer = this.liveMessageTimers.get(agentId);
    if (messageTimer) {
      clearTimeout(messageTimer);
      this.liveMessageTimers.delete(agentId);
    }
    const reasoningTimer = this.liveReasoningTimers.get(agentId);
    if (reasoningTimer) {
      clearTimeout(reasoningTimer);
      this.liveReasoningTimers.delete(agentId);
    }
  }

  private transcriptItems(agentId: string, readOnly = false): ChatTranscriptItem[] {
    const legacyOccurrences = new Map<string, Map<string, number>>();
    // v0.9.103: the host-observed cards, one per request. Those whose reply is not shown come first, in one entry.
    const cards = this.resultCards(agentId);
    const liveDetail = readOnly ? undefined : this.liveRuntimeDetails.get(agentId);
    const items = this.withLiveItems(
      agentId,
      [
        ...this.loadHistory(agentId).map((message): ChatViewMessage => {
          let byText = legacyOccurrences.get(message.ts);
          if (!byText) legacyOccurrences.set(message.ts, byText = new Map());
          const occurrence = byText.get(message.text) ?? 0;
          byText.set(message.text, occurrence + 1);
          const noticeViewKey = noticeKeyFor(message, occurrence);
          this.ensureSeq(agentId, message);
          const { turnOutcome: _hostOnly, ...m } = message;
          if (liveDetail && m.noticeKey === liveDetail.noticeKey) m.text = liveDetail.text;
          const turnStopped = message.turnTiming && message.turnOutcome?.delivery.kind === 'stopped';
          const report = !readOnly && m.interruption && m.turnId ? this.reportActions.get(agentId)?.get(m.turnId) : undefined;
          const repair = !readOnly && m.isError && m.interruption && m.turnId ? this.gatewayRepairs.get(JSON.stringify([agentId, m.turnId])) : undefined;
          return {
            ...withoutFileLinkRoots(m),
            kind: 'message',
            ...(turnStopped ? { turnStopped: true as const } : {}),
            ...(noticeViewKey ? { noticeViewKey } : {}),
            ...(!readOnly && m.codexReview && m.noticeKey && this.deps.codexReviewEnabled?.()
              ? { codexReviewAction: { id: m.noticeKey, label: 'Turn off' as const } } : {}),
            ...(report && report.epoch === m.turnEpoch ? { reportActionId: report.id } : {}),
            ...(repair && repair.epoch === m.turnEpoch ? { gatewayRepair: repair.action } : {}),
            ...(m.interruption && m.turnId && this.interruptionDetails.get(JSON.stringify([agentId, m.turnId]))?.epoch === m.turnEpoch
              ? { interruptionDetail: this.interruptionDetails.get(JSON.stringify([agentId, m.turnId]))!.detail } : {}),
            outcomeCard: this.transcriptOutcomeCard(agentId, m),
            blocks: m.role === 'agent' ? this.renderedBlocksForMessage(agentId, m) : undefined,
          };
        }),
        ...this.loadReasoning(agentId).map((r): ChatReasoning => ({
          ...r,
          blocks: this.renderedBlocksForReasoning(agentId, r),
        })),
        ...this.delegationItems(agentId),
        ...cards.placed,
        ...this.loadContextManifests(agentId),
        ...Array.from(this.soloSuggestions.values()).filter((suggestion) => suggestion.sourceAgentId === agentId),
        ...this.loadTools(agentId).map((tool) => this.toolViewActivity(agentId, tool)),
        ...(this.compactionMarkers.get(agentId) ?? []),
      ], readOnly
    );
    for (const item of items) {
      this.ensureTranscriptSeq(agentId, item);
    }
    this.markRecovery(items);
    // Placement may follow a terminal message received just after the card. Keep each item's own seq identity
    // unchanged, so the renderer's retention checks never mistake that placement update for a lost message.
    const position = (item: ChatTranscriptItem) => this.outcomeNoticeSeq(agentId, item) ?? this.sequenceOf(agentId, item);
    const ordered = orderProjectedRows(items.map(row => ({ row, position: position(row) })));
    if (cards.earlier) this.markRecovery([cards.earlier]);
    return cards.earlier ? [cards.earlier, ...ordered] : ordered;
  }

  /**
   * v0.9.110 (design §4.2, §4.3): a request's message offers Revert to here, its result Revert to before this request,
   * when the history can revert from that task. A result reported before files were last put back says it is not
   * verified after the restore; its own check results stay as they were. Render-only: the keys change with the marks so
   * the page draws those rows again.
   */
  private markRecovery(items: ChatTranscriptItem[]): void {
    const marks = this.deps.recoveryMarks;
    if (!marks) return;
    let restoredAt: number;
    try { restoredAt = Date.parse(marks.lastRestoreAt() ?? ''); } catch { restoredAt = Number.NaN; }
    const start = (ref: { rootRequestId?: string; messageId?: string }) => {
      try { return marks.revertStart(ref); } catch { return undefined; }
    };
    const markCard = (card: ChatRequestSummaryItem | ChatJobOutcomeItem): string => {
      const from = card.requestId ? start({ rootRequestId: card.requestId }) : undefined;
      if (from) card.revertFrom = from;
      if (Date.parse(card.ts) < restoredAt) card.notVerifiedAfterRestore = true;
      const marks = from || card.notVerifiedAfterRestore ? `:r${from ?? ''}${card.notVerifiedAfterRestore ? ':nv' : ''}` : '';
      card.renderKey += marks;
      return marks;
    };
    for (const item of items) {
      if (item.kind === 'message' && item.role === 'user' && item.messageId) {
        const from = start({ messageId: item.messageId });
        if (from) item.revertFrom = from;
        continue;
      }
      // Results whose reply is no longer shown, grouped: the same marks, and the group is drawn again when they change.
      if (item.kind === 'earlierResults') {
        const marks = item.cards.map(markCard).join('');
        if (marks) item.renderKey += `:m${digestOf([marks])}`;
        continue;
      }
      if (item.kind === 'requestSummary' || item.kind === 'jobOutcome') markCard(item);
    }
  }

  /**
   * v0.9.103 (6.2, the Owner's "One line + tidy top"): what the page is sent. Once this chat dropped a message at its
   * window, its first row is one line saying so. Every row of finished work from before the oldest message it keeps is
   * marked for the page not to show: what it belonged to is no longer here. Work still running or waiting is shown, and a
   * row with no time is shown. Only the page is affected: what the chat keeps, exports and records is unchanged.
   */
  private viewRows(agentId: string, readOnly = false): ChatViewRow[] {
    const items: ChatViewRow[] = presentNotices(this.transcriptItems(agentId, readOnly), this.closedNotices(agentId));
    return windowProjectedRows(items, this.historyTrimmed(agentId), ts => ({ kind: 'historyTrimmed', id: HISTORY_TRIMMED_ID, ts, seq: -2 }));
  }

  private historyTrimmed(agentId: string): boolean {
    let trimmed = this.trimmedHistories.get(agentId);
    if (trimmed === undefined) {
      trimmed = this.deps.state.get<unknown>(chatHistoryTrimmedKey(agentId)) === true;
      this.trimmedHistories.set(agentId, trimmed);
    }
    return trimmed;
  }

  private trimmedReplyTurns(agentId: string): Set<string> {
    const stored = this.deps.state.get<unknown>(trimmedReplyTurnsKey(agentId));
    return new Set(Array.isArray(stored) ? stored.slice(-TRIMMED_REPLY_LIMIT).filter((id): id is string => typeof id === 'string') : []);
  }

  private markHistoryTrimmed(agentId: string, trimmed: boolean): void {
    if (this.historyTrimmed(agentId) === trimmed) return;
    this.trimmedHistories.set(agentId, trimmed);
    void this.deps.state.update(chatHistoryTrimmedKey(agentId), trimmed ? true : undefined);
  }

  // ─── Job outcome cards (v0.9.93) ────────────────────────────────────────────────────

  /**
   * Closed runs, as the anchors computed from them. Called when a run closes and whenever the ledger changes or
   * is restored: writing an anchor that is already held changes nothing, so a repeated close, a reload and a
   * second window all leave one card. A copy that differs from the one held becomes a conflict, and that card
   * then shows no figure.
   */
  upsertJobOutcomeAnchors(anchors: readonly JobOutcomeAnchorV1[]): boolean {
    const byCoordinator = new Map<string, JobOutcomeAnchorV1[]>();
    for (const anchor of anchors) {
      byCoordinator.set(anchor.coordinatorId, [...(byCoordinator.get(anchor.coordinatorId) ?? []), anchor]);
    }
    let selectedChanged = false;
    for (const [coordinatorId, incoming] of byCoordinator) {
      const before = this.loadJobOutcomeAnchors(coordinatorId);
      const merged = mergeJobOutcomeAnchors(before, incoming.map((anchor) => ({ state: 'anchored' as const, anchor })));
      if (sameJobOutcomeAnchors(before, merged)) continue;
      this.jobOutcomeAnchors.set(coordinatorId, merged);
      void this.deps.state.update(`${CHAT_JOB_OUTCOMES_KEY_PREFIX}${coordinatorId}`, merged);
      if (coordinatorId !== this.selectedAgentId) continue;
      selectedChanged = true;
      // Announced once, when the card first appears for a run that has just closed. A restored card, a late
      // update and a card of another conversation are silent.
      const known = new Set(before.map(anchorEntryId));
      const fresh = merged.find((entry) => entry.state === 'anchored'
        && !known.has(entry.anchor.id)
        && Math.abs(Date.now() - Date.parse(entry.anchor.recordedAt)) <= JOB_OUTCOME_ANNOUNCE_WINDOW_MS
        && this.jobOutcomeReply(this.loadHistory(coordinatorId), entry.anchor.afterTurnId)
        && this.jobOutcomeViewFor(coordinatorId, entry));
      if (fresh) this.queueAnnouncement('Job outcome is available below the reply.', 'polite');
    }
    if (selectedChanged) this.postState();
    return selectedChanged;
  }

  /**
   * The facts behind the cards may have changed: a late receipt, a later disposition, a settled spend unit. Each
   * placed card is projected again; a card whose content changed is replaced in place, and nothing is appended,
   * focused or announced.
   */
  refreshJobOutcomes(anchors?: readonly JobOutcomeAnchorV1[]): void {
    if (anchors && this.upsertJobOutcomeAnchors(anchors)) return;
    this.refreshResultProjection();
  }

  private refreshResultProjection(): void {
    this.requestStatePost('results', 'ordinary');
  }

  private publishChangedResults(): void {
    const state = this.currentState();
    if (!state.selectedAgentId) return;
    const prior = this.projections.get(state.selectedAgentId)?.snapshot();
    const commit = this.commitProjection(state);
    if (commit.snapshot !== prior) this.publishProjection(commit, state);
  }

  private loadJobOutcomeAnchors(agentId: string): JobOutcomeAnchorEntry[] {
    const cached = this.jobOutcomeAnchors.get(agentId);
    if (cached) return cached;
    const restored = deserializeJobOutcomeAnchors(this.deps.state.get(`${CHAT_JOB_OUTCOMES_KEY_PREFIX}${agentId}`), agentId);
    this.jobOutcomeAnchors.set(agentId, restored);
    return restored;
  }

  private clearJobOutcomeAnchors(agentId: string): void {
    this.jobOutcomeAnchors.set(agentId, []);
    void this.deps.state.update(`${CHAT_JOB_OUTCOMES_KEY_PREFIX}${agentId}`, undefined);
  }

  private readonly resultViewDigests = new WeakMap<JobOutcomeViewV1 | RequestSummaryViewV1, string>();

  private resultViewDigest(view: JobOutcomeViewV1 | RequestSummaryViewV1): string {
    const held = this.resultViewDigests.get(view);
    if (held) return held;
    const digest = createHash('sha256').update(JSON.stringify(view), 'utf8').digest('hex').slice(0, 16);
    // Other view providers may return a mutable object.
    if (Object.isFrozen(view)) this.resultViewDigests.set(view, digest);
    return digest;
  }

  private jobOutcomeViewFor(_agentId: string, entry: JobOutcomeAnchorEntry): { view: JobOutcomeViewV1; renderKey: string } | undefined {
    if (!this.deps.jobOutcomeView) return undefined;
    const id = anchorEntryId(entry);
    const runId = entry.state === 'anchored' ? entry.anchor.runId : entry.runId;
    // A card is an addition to the transcript. If its view cannot be produced, the card is left out and the
    // conversation renders as it would without it; a failure here must never take the chat down with it.
    let view: JobOutcomeViewV1 | undefined;
    try {
      view = this.deps.jobOutcomeView(runId, entry.state);
    } catch {
      view = undefined;
    }
    if (!view) return undefined;
    const digest = this.resultViewDigest(view);
    const built = { view, renderKey: `${id}:${digest}` };
    return built;
  }

  private jobOutcomeReply(history: readonly ChatHistoryMessage[], turnId: string): ChatHistoryMessage | undefined {
    const replies = history.filter(message => message.role === 'agent' && !message.runtimeNotice
      && !message.incompleteReply && !message.interruptedReply && message.turnId === turnId);
    return replies.filter(message => message.turnFinal === true).at(-1) ?? replies.at(-1);
  }

  /**
   * The cards of one conversation, each placed after the reply that ended its run's closing turn. That reply is
   * found by its exact turn id. When it is not in this transcript (the run was closed by the host with no
   * coordinator turn, the chat was cleared, or the reply left the retained window) the card is not shown: it
   * is never put at the end, at a nearby time or after a similar message.
   *
   * v0.9.103: such an entry is handed back in `unplaced`, for the entry of results whose reply is not shown.
   */
  private jobOutcomeItems(agentId: string, unplaced?: JobOutcomeAnchorEntry[]): ChatJobOutcomeItem[] {
    const entries = this.loadJobOutcomeAnchors(agentId);
    if (entries.length === 0 || !this.deps.jobOutcomeView) return [];
    const history = this.loadHistory(agentId);
    const items: ChatJobOutcomeItem[] = [];
    const cardsAfter = new Map<number, number>();
    for (const entry of entries) {
      const afterTurnId = entry.state === 'anchored' ? entry.anchor.afterTurnId : entry.afterTurnId;
      if (!afterTurnId) continue;
      const closing = this.jobOutcomeReply(history, afterTurnId);
      if (!closing) {
        unplaced?.push(entry);
        continue;
      }
      const built = this.jobOutcomeViewFor(agentId, entry);
      if (!built) continue;
      const base = this.sequenceOf(agentId, closing);
      const earlier = cardsAfter.get(base) ?? 0;
      cardsAfter.set(base, earlier + 1);
      items.push({
        kind: 'jobOutcome',
        id: anchorEntryId(entry),
        ts: closing.ts,
        seq: base + JOB_OUTCOME_SEQ_OFFSET + earlier * 0.001,
        view: built.view,
        renderKey: built.renderKey,
      });
    }
    return items;
  }

  // ─── Request summary cards (v0.9.94) ────────────────────────────────────────────────

  /**
   * The Request summary reports of one conversation, each with the item that ended its turn: the reply, or the
   * host's own terminal item for a turn that ended without one. A turn has one report. Where a Job outcome is
   * anchored at the same turn, the turn closed a coordinated run and that is the report kept. A report whose turn is
   * not in this transcript has no place: it is never put at the end or near a similar message.
   */
  private requestSummaryReports(agentId: string, records: readonly RequestCloseoutRecordV1[], history: readonly ChatHistoryMessage[]): SummaryReport[] {
    if (records.length === 0) return [];
    const byId = new Map(records.map((record) => [record.recordId as string, record]));
    const winners = arbitrateAccountabilityAnchors([
      ...records.map(requestSummaryAnchor),
      ...this.loadJobOutcomeAnchors(agentId).flatMap((entry) => {
        const candidate = jobOutcomeAccountabilityAnchor(entry);
        return candidate ? [candidate] : [];
      }),
    ]);
    const reports: SummaryReport[] = [];
    for (const anchor of winners) {
      if (anchor.kind !== 'request-summary') continue;
      const record = byId.get(anchor.anchorId);
      if (!record) continue;
      const ended = history.filter((message) => message.role === 'agent' && !message.runtimeNotice && !message.incompleteReply && !message.interruptedReply && message.turnId === anchor.target.turnId);
      const closing = ended.filter((message) => message.turnFinal === true).at(-1) ?? ended.at(-1);
      const built = this.requestSummaryViewFor(agentId, record);
      if (!built) continue;
      if (!closing) {
        reports.push({ kind: 'summary', requestId: record.requestId, recordedAt: record.recordedAt, record, built });
        continue;
      }
      reports.push({
        kind: 'summary',
        requestId: record.requestId,
        recordedAt: record.recordedAt,
        record,
        built,
        ts: closing.ts,
        seq: this.sequenceOf(agentId, closing) + REQUEST_SUMMARY_SEQ_OFFSET,
      });
    }
    return reports;
  }

  /**
   * v0.9.103 (one request, one result): the host-observed cards of one conversation, one per request.
   *
   * A request reports at the end of each of its coordinator's turns: the turn that dispatched, a turn a teammate's
   * result woke, the turn that closed its run. Each report is a Request summary, or the Job outcome of the run that
   * turn closed. They are grouped by the host's request id, never by position, time or wording, so two requests that
   * ran at the same time keep a card each. The card shows the latest report (the request's current result, whatever
   * stage it is at) and holds the earlier ones in its details. It stands after the item that ended the latest turn
   * of the request the transcript shows.
   *
   * A Job outcome whose closing turn no record of this conversation names is a request of its own. A card none of
   * whose reports has its turn in this transcript is put in one entry at the top, which says that its reply is not
   * shown: it is never put after another reply. A report whose turn is newer than everything in the transcript waits
   * for its reply, as before.
   */
  private resultCards(agentId: string): { placed: Array<ChatRequestSummaryItem | ChatJobOutcomeItem>; earlier?: ChatEarlierResultsItem; stages: Array<{ recordId: string; state: string }> } {
    let records: readonly RequestCloseoutRecordV1[] = [];
    if (this.deps.requestCloseouts && this.deps.requestSummaryView) {
      try { records = this.deps.requestCloseouts(agentId); } catch { records = []; }
    }
    const history = this.loadHistory(agentId);
    const newest = history.length > 0 ? Date.parse(history[history.length - 1].ts) : Number.NaN;
    // v0.9.104 (ROADMAP item 6, L4): a result this chat already had when an import replaced it is never waiting for its
    // reply here: the import refuses every event of a turn that started before it (acceptEventEpoch). By id, not by
    // time, so a host clock set back cannot put it on the wrong side (Codex's audit of c6dc2467, F1).
    const replaced = this.replacedResultIds(agentId);
    const trimmedTurns = this.trimmedReplyTurns(agentId);
    const waiting = (recordedAt: string, id: string, turnId?: string) =>
      !replaced.has(id) && !trimmedTurns.has(turnId ?? '') && !(Date.parse(recordedAt) < newest);
    const ofTurn = new Map(records.map((record) => [record.terminalTurnId, record] as const));
    const reports: ResultReport[] = this.requestSummaryReports(agentId, records, history)
      .filter((report) => report.seq !== undefined || !waiting(report.recordedAt, report.record.recordId, report.record.terminalTurnId));
    const unplaced: JobOutcomeAnchorEntry[] = [];
    const outcomeReport = (entry: JobOutcomeAnchorEntry, item: ChatJobOutcomeItem): OutcomeReport => {
      const turnId = entry.state === 'anchored' ? entry.anchor.afterTurnId : entry.afterTurnId;
      const record = turnId ? ofTurn.get(turnId) : undefined;
      const recordedAt = record?.recordedAt ?? (entry.state === 'anchored' ? entry.anchor.recordedAt : undefined);
      return { kind: 'outcome', turnId, ...(record ? { requestId: record.requestId } : {}), recordedAt: recordedAt ?? item.ts, item };
    };
    const entries = new Map<string, JobOutcomeAnchorEntry>(this.loadJobOutcomeAnchors(agentId).map((entry) => [anchorEntryId(entry), entry]));
    for (const item of this.jobOutcomeItems(agentId, unplaced)) {
      const entry = entries.get(item.id);
      if (entry) reports.push({ ...outcomeReport(entry, item), ts: item.ts, seq: item.seq });
    }
    for (const entry of unplaced) {
      const built = this.jobOutcomeViewFor(agentId, entry);
      if (!built) continue;
      const report = outcomeReport(entry, { kind: 'jobOutcome', id: anchorEntryId(entry), ts: '', view: built.view, renderKey: built.renderKey });
      if (waiting(report.recordedAt, anchorEntryId(entry), report.turnId)) continue;
      report.item.ts = report.recordedAt;
      reports.push(report);
    }

    const requests = new Map<string, ResultReport[]>();
    for (const report of reports) {
      const key = report.requestId !== undefined ? `${REQUEST_CARD_ID_PREFIX}${report.requestId}` : report.kind === 'outcome' ? report.item.id : report.record.recordId;
      requests.set(key, [...(requests.get(key) ?? []), report]);
    }
    const placed: Array<{ card: ChatRequestSummaryItem | ChatJobOutcomeItem; stages: Array<{ recordId: string; state: string }> }> = [];
    const earlier: ChatEarlierResultsItem['cards'] = [];
    const oldest = history.length > 0 ? Date.parse(history[0].ts) : Number.NaN;
    for (const [key, list] of requests) {
      list.sort((left, right) => (Date.parse(left.recordedAt) - Date.parse(right.recordedAt))
        || (left.kind === right.kind ? 0 : left.kind === 'summary' ? -1 : 1));
      const current = list[list.length - 1];
      const shown = current.seq !== undefined ? current : [...list].reverse().find((report) => report.seq !== undefined);
      const card = this.resultCard(agentId, key, current, list.slice(0, -1));
      if (shown) {
        placed.push({
          card: { ...card, ts: shown.ts ?? card.ts, seq: shown.seq },
          stages: list.flatMap((report) => report.kind === 'summary' ? [{ recordId: report.record.recordId, state: report.built.view.state }] : []),
        });
      } else {
        const turnId = current.kind === 'outcome' ? current.turnId : current.record.terminalTurnId;
        // A reply that this view evicted may share a timestamp with a retained message.
        const trimmed = trimmedTurns.has(turnId ?? '') || (history.length >= CHAT_HISTORY_LIMIT && Date.parse(current.recordedAt) < oldest);
        earlier.push({ ...card, reply: trimmed ? 'trimmed' : 'not-shown' });
      }
    }
    placed.sort((left, right) => (left.card.seq ?? 0) - (right.card.seq ?? 0));
    earlier.sort((left, right) => left.ts.localeCompare(right.ts));
    return {
      placed: placed.map((entry) => entry.card),
      stages: placed.flatMap((entry) => entry.stages),
      ...(earlier.length > 0 ? {
        earlier: {
          kind: 'earlierResults' as const,
          id: EARLIER_RESULTS_ID,
          ts: earlier[0].ts,
          seq: -1,
          cards: earlier,
          renderKey: `${EARLIER_RESULTS_ID}:${digestOf(earlier.map((card) => [card.renderKey, card.reply]))}`,
        },
      } : {}),
    };
  }

  /**
   * One request's card: the view of its latest report, its earlier reports as they read now, the files it wrote, and
   * which action is the card's main one. The Job outcome of a closed run stays the card of that run, with the request's
   * earlier reports added; nothing is copied into the run's own view.
   */
  private resultCard(agentId: string, key: string, current: ResultReport, previous: ResultReport[]): ChatRequestSummaryItem | ChatJobOutcomeItem {
    const earlier: ChatResultReport[] = [];
    [...previous, current].forEach((report, index) => {
      // v0.9.103: what a report said before a later fact revised it in place, as it was stored then, marked as earlier.
      const revisions = report.kind === 'summary' ? report.record.earlier?.revisions ?? [] : [];
      for (const revision of revisions) {
        const view = this.earlierRevisionViewFor(agentId, revision);
        if (view) earlier.push({ id: `${revision.recordId}#${revision.revision}`, report: index + 1, revised: true, recordedAt: revision.recordedAt, headline: view.headline, sections: view.sections });
      }
      if (report === current) return;
      const view = report.kind === 'summary' ? report.built.view : report.item.view;
      // On the Job outcome of the run, a report that now says only that the job closed and its Job outcome follows points
      // at this very card: what it said before is shown instead. A record that kept nothing earlier is shown as it is.
      if (current.kind === 'outcome' && report.kind === 'summary' && report.built.view.state === 'job-closed' && revisions.length > 0) return;
      earlier.push({ id: report.kind === 'summary' ? report.record.recordId : report.item.id, report: index + 1, recordedAt: report.recordedAt, headline: view.headline, sections: view.sections });
    });
    const parts: ChatResultCardParts = {
      ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
      ...(previous.length > 0 ? { reports: previous.length + 1 } : {}),
      ...(earlier.length > 0 ? { earlier } : {}),
    };
    if (current.kind === 'outcome') {
      const offered = current.item.view.actions.map((action) => action.id);
      // The card's main action opens what the job made: its changes, or else its evidence.
      const primary = offered.includes('reviewChanges') ? 'reviewChanges' : offered.includes('openEvidence') ? 'openEvidence' : undefined;
      const withParts: ChatResultCardParts = { ...parts, ...(primary ? { primary } : {}) };
      const extra = earlier.length > 0 || current.requestId !== undefined ? `:${digestOf([withParts])}` : '';
      return { ...current.item, ...withParts, renderKey: `${current.item.renderKey}${extra}` };
    }
    const entries = resultEntries(current.record, this.platform(), this.fileNavigationLocation());
    const primary = entries.find((entry) => !entry.openRefusal)?.id;
    const withParts: ChatResultCardParts = { ...parts, ...(entries.length > 0 ? { entries } : {}), ...(primary ? { primary } : {}) };
    return {
      kind: 'requestSummary',
      id: key,
      recordId: current.record.recordId,
      ts: current.ts ?? current.recordedAt,
      view: current.built.view,
      ...withParts,
      renderKey: `${key}:${digestOf([current.built.renderKey, withParts])}`,
    };
  }

  /** v0.9.103: the cards of a conversation, as the transcript holds them: those placed after their reply and those at its top. */
  private requestSummaryItems(agentId: string): Array<ChatRequestSummaryItem | ChatJobOutcomeItem | ChatEarlierResultsItem> {
    const cards = this.resultCards(agentId);
    return [...(cards.earlier ? [cards.earlier] : []), ...cards.placed];
  }

  /**
   * v0.9.103: the path of a file entry of a card this chat shows now, from the record of the report the card shows.
   * Nothing the webview sent is a path; an entry of a card that is not shown, or of another record, finds nothing.
   */
  private resultEntryPath(agentId: string, recordId: string, entryId: string, action?: RequestCardFileAction): string | undefined {
    const cards = this.requestSummaryItems(agentId).flatMap((item) => item.kind === 'earlierResults' ? item.cards : [item]);
    const card = cards.find((candidate) => candidate.kind === 'requestSummary' && candidate.recordId === recordId);
    const entry = card?.kind === 'requestSummary' ? card.entries?.find((candidate) => candidate.id === entryId) : undefined;
    if (!entry) return undefined;
    let record: RequestCloseoutRecordV1 | undefined;
    try { record = this.deps.requestCloseouts?.(agentId).find((candidate) => candidate.recordId === recordId); } catch { record = undefined; }
    const filePath = record ? resultEntryFiles(record).find((file) => file.id === entryId)?.path : undefined;
    if (!filePath) return undefined;
    // Validate extra eligibility; a recognized entry refused only by location gets the precise notice.
    if (action === 'export-pdf' && !offersPdfExport(filePath, this.platform())) return undefined;
    if (action && !entry.actions?.some((offered) => offered.id === action)
      && !fileActionLocationRefusal(this.fileNavigationLocation(), action, filePath)) return undefined;
    return filePath;
  }

  /**
   * The card of one record. It is projected once per revision and kept until a refresh, so a conversation that
   * is shown again many times while a turn runs does not project every card of it each time. A card is an
   * addition to the transcript: if its view cannot be produced the card is left out and the conversation
   * renders as it would without it.
   */
  private requestSummaryViewFor(_agentId: string, record: RequestCloseoutRecordV1): { view: RequestSummaryViewV1; renderKey: string } | undefined {
    let view: RequestSummaryViewV1 | undefined;
    try { view = this.deps.requestSummaryView?.(record); } catch { view = undefined; }
    if (!view) return undefined;
    const digest = this.resultViewDigest(view);
    const built = { revision: record.revision, view, renderKey: `${record.recordId}:${digest}` };
    return built;
  }

  /**
   * v0.9.103: the view of an earlier revision of a record, as it was stored: projected once per revision and kept until
   * a refresh, like the record's own view.
   */
  private earlierRevisionViewFor(_agentId: string, revision: RequestCloseoutRecordV1): RequestSummaryViewV1 | undefined {
    let view: RequestSummaryViewV1 | undefined;
    try { view = this.deps.requestSummaryView?.(revision); } catch { view = undefined; }
    if (!view) return undefined;
    return view;
  }

  /**
   * The Request summary reports this view shows for one agent's conversation after their replies: each record and its
   * state word, card by card in transcript order and, within a card, oldest first. v0.9.103: a card is a request's, and
   * holds each of its reports; a card whose reply is not shown, at the top, is not counted here.
   */
  requestSummaryCards(agentId: string): Array<{ recordId: string; state: string }> {
    return this.resultCards(agentId).stages;
  }

  /**
   * The records, or the facts behind their cards, may have changed: a turn has just ended, a spend unit settled,
   * a run closed. The selected conversation is shown again only when a card of it is new or says something else.
   * Nothing is focused or announced: a turn's end already has its own announcement.
   */
  refreshRequestSummaries(): void {
    this.awayDetails = undefined;
    this.refreshResultProjection();
  }

  /** The turns this agent's retained conversation still shows. Their records are kept while they are shown. */
  retainedTurnIds(agentId: string): ReadonlySet<string> {
    const turns = new Set<string>();
    for (const message of this.loadHistory(agentId)) {
      if (message.turnId) turns.add(message.turnId);
    }
    return turns;
  }

  private clearRequestSummaries(agentId: string): void {
    try { this.deps.clearRequestCloseouts?.(agentId); } catch { /* clearing a conversation never fails on its cards */ }
  }

  /**
   * v0.9.93: start a new request of the person to this agent, shown in its conversation like one typed in the
   * composer. Used when the person chooses to continue unfinished work: a new turn with its own text, never a
   * resumed attempt. Returns false, and starts nothing, when the agent is not on the team or is in a turn: a
   * request is never injected into running work.
   */
  submitUserRequest(agentId: string, text: string, approvalWording?: string, onCreated?: (historyId: string) => void): boolean {
    this.syncAgents();
    const request = text.trim();
    if (!request || !this.agentIds.has(agentId) || this.runningAgentIds.has(agentId) || this.deps.handoffAdmissionReason?.(agentId)) return false;
    if (agentId !== this.selectedAgentId) {
      this.selectedAgentId = agentId;
      this.deps.draftMirror?.setSelected(agentId);
      this.loadHistory(agentId);
      this.deps.onSelectAgent?.(agentId);
    }
    const turnEpoch = this.bumpTurnEpoch(agentId);
    const mode = normalizeChatMode(this.modes.get(agentId));
    this.modes.set(agentId, mode);
    const task = newTaskRef();
    onCreated?.(task.historyId);
    this.append(agentId, { role: 'user', text: request, ts: new Date().toISOString(), turnEpoch }, task);
    if (this.markRunning(agentId)) {
      this.queueTurnStarted(agentId);
    }
    if (approvalWording === undefined) this.deps.send(agentId, request, mode, [], turnEpoch, task);
    else this.deps.send(agentId, request, mode, [], turnEpoch, task, undefined, approvalWording);
    this.postState('now');
    return true;
  }

  /** A card's action, named by the webview and decided here: only a card this chat shows, and only what it offers. */
  private runJobOutcomeAction(outcomeId: string, action: JobOutcomeCardAction): void {
    const coordinatorId = this.selectedAgentId;
    if (!coordinatorId) return;
    const entry = this.loadJobOutcomeAnchors(coordinatorId).find((candidate) => anchorEntryId(candidate) === outcomeId);
    if (!entry) return;
    const built = this.jobOutcomeViewFor(coordinatorId, entry);
    if (!built || !built.view.actions.some((offered) => offered.id === action)) return;
    this.deps.onJobOutcomeAction?.({
      coordinatorId,
      runId: entry.state === 'anchored' ? entry.anchor.runId : entry.runId,
      action,
    });
  }

  private readonly pendingRecoveries = new Set<string>();
  private readonly recoveryNotices = new Map<string, { text: string; state: string }>();
  private readonly attemptCardRevisions = new WeakMap<AttemptCard, number>();
  private nextAttemptCardRevision = 0;
  private delegationPartsAgent?: string;
  private delegationParts = new Map<string, Map<string, DelegationParts>>();

  private recoveryNoticeState(item: DelegationProgressSummary['items'][number], card?: AttemptCard): string {
    return JSON.stringify([item.status, item.taskState, item.completionState, item.replacementHandle, card?.canContinue, card?.canRetry]);
  }

  private delegationItems(agentId: string): ChatDelegationItem[] {
    const previous = this.delegationPartsAgent === agentId ? this.delegationParts : undefined;
    const current = new Map<string, Map<string, DelegationParts>>();
    const manifests = new Map<string, Map<string, TurnContextManifest>>();
    const rows = this.delegations
      .filter((summary) =>
        summary.coordinatorId === agentId ||
        summary.items.some((item) => item.agentId === agentId)
      )
      .map((summary): ChatDelegationItem => {
        const parts = new Map<string, DelegationParts>();
        const itemKeys: string[] = [];
        const presentationKeys: string[] = [];
        current.set(summary.id, parts);
        const items = summary.items.map(item => {
          const prior = previous?.get(summary.id)?.get(item.id);
          const unchanged = prior && sameProjectionValue(prior.item, item);
          const next = this.deps.delegationAttemptCard?.(item, agentId);
          const attemptCard = next && (prior?.attempt && sameProjectionValue(prior.attempt, next)
            ? prior.attempt : copyProjectionValue(next));
          const key = `${agentId}\0${item.id}`;
          const notice = this.recoveryNotices.get(key);
          if (notice && notice.state !== this.recoveryNoticeState(item, attemptCard)) this.recoveryNotices.delete(key);
          const recoveryNotice = this.recoveryNotices.get(key)?.text;
          const recoveryPending = this.pendingRecoveries.has(key);
          if (attemptCard && !this.attemptCardRevisions.has(attemptCard))
            this.attemptCardRevisions.set(attemptCard, ++this.nextAttemptCardRevision);
          const maySeeContext = item.coordinatorId === summary.coordinatorId
            && (agentId === item.coordinatorId || agentId === item.agentId);
          const contextId = maySeeContext && (prior?.contextId && prior.item.coordinatorId === item.coordinatorId
            && prior.item.agentId === item.agentId ? prior.contextId : delegationContextId(item.coordinatorId, item.agentId, item.id));
          if (contextId && !manifests.has(item.agentId)) {
            const byId = new Map<string, TurnContextManifest>();
            for (const entry of this.loadContextManifests(item.agentId)) {
              if (!byId.has(entry.id)) byId.set(entry.id, entry.manifest);
            }
            manifests.set(item.agentId, byId);
          }
          const receipt = contextId ? manifests.get(item.agentId)?.get(contextId) : undefined;
          const sameContext = receipt && prior?.manifest && sameProjectionValue(prior.manifest, receipt);
          const contextSources = sameContext ? prior.sources : receipt && copyProjectionValue(delegatedContextSources(receipt));
          const contextMissing = maySeeContext && !contextSources
            ? item.status === 'not-started' ? 'This attempt did not receive context.' : 'Context sources unavailable for this attempt.'
            : undefined;
          const retained = unchanged ? prior.item : copyProjectionValue(item);
          const itemKey = unchanged ? prior.itemKey : delegationItemRenderKey(item);
          const contextKey = sameContext ? prior.contextKey : JSON.stringify(contextSources ?? contextMissing);
          parts.set(item.id, {
            item: retained,
            itemKey,
            contextId: contextId || undefined,
            manifest: sameContext ? prior.manifest : receipt && copyProjectionValue(receipt),
            sources: contextSources,
            contextKey,
            attempt: attemptCard,
          });
          itemKeys.push(itemKey);
          presentationKeys.push(`|${attemptCard ? this.attemptCardRevisions.get(attemptCard) : 0}:${recoveryNotice ?? ''}:${recoveryPending}:${contextKey}`);
          return { ...retained, attemptCard, recoveryNotice, recoveryPending, contextSources, contextMissing };
        });
        return {
          ...summary,
          kind: 'delegation',
          ts: summary.startedAt,
          seq: this.delegationSeq(agentId, summary),
          renderKey: delegationRenderKey(summary, itemKeys.join('\u0002')) + presentationKeys.join(''),
          items,
        };
      });
    this.delegationPartsAgent = agentId;
    this.delegationParts = current;
    return rows;
  }

  private ensureTranscriptSeq(agentId: string, item: ChatTranscriptItem): void {
    if (isFiniteSeq(item.seq)) {
      return;
    }
    if (item.kind === 'delegation') {
      item.seq = this.delegationSeq(agentId, item);
      return;
    }
    this.ensureSeq(agentId, item);
  }

  private renderedBlocksForMessage(agentId: string, message: ChatHistoryMessage): MarkdownBlock[] {
    const seq = this.sequenceOf(agentId, message);
    const span = message.verbatim;
    const prior = this.projections.get(agentId)?.snapshot().orderedItems.find(item => item.id === 'msg:' + seq)?.row;
    if (prior?.kind === 'message' && prior.text === message.text && !prior.live
      && JSON.stringify(prior.verbatim) === JSON.stringify(span) && prior.blocks) return prior.blocks;
    const options = { fileReferences: seq };
    return span ? verbatimReplyBlocks(message.text, span, options) : renderMarkdown(message.text, options);
  }

  private renderedBlocksForReasoning(agentId: string, item: ChatReasoning): MarkdownBlock[] {
    const prior = this.projections.get(agentId)?.snapshot().orderedItems.find(row => row.id === 'reasoning:' + item.seq)?.row;
    return prior?.kind === 'reasoning' && prior.text === item.text && prior.blocks ? prior.blocks : renderMarkdown(item.text);
  }

  private toolViewActivity(agentId: string, card: ChatToolActivity): ChatToolViewActivity {
    // The webview shows a label projected from the typed outcome; the outcome itself stays with the host.
    const { outcome: _hostOnly, closedAtTurnEnd: _closedAtTurnEnd, ...rest } = card;
    const recordedReason = card.name === 'view_pdf_pages' && _hostOnly?.status === 'success' ? _hostOnly.notRunReason : undefined;
    const notRunReason = recordedReason && pdfPreviewNotRunDisplay(card.detail, recordedReason);
    const tool: ChatToolViewActivity = { ...rest, ok: notRunReason ? undefined : toolCardOk(card), failureKind: toolCardFailureKind(card),
      ...(_hostOnly?.status === 'success' && _hostOnly.commandStartedInBackground ? { commandStartedInBackground: true } : {}),
      ...(notRunReason ? { notRunReason, summary: notRunReason } : {}) };
    const filePath = readFilePathFromActivity(card);
    if (!filePath || tool.phase !== 'result' || tool.ok === false) {
      return tool;
    }
    const truncated = splitTruncatedDetail(tool.detail);
    const markdown = /\.(?:md|markdown)$/i.test(filePath);
    return {
      ...tool,
      canOpenFile: !fileActionLocationRefusal(this.fileNavigationLocation(), 'open', filePath),
      ...(tool.documentCard?.state === 'saved' ? { documentFilename: path.basename(filePath) } : {}),
      detailTruncatedChars: truncated.truncatedChars,
      detailBlocks: markdown && truncated.preview
        ? this.renderedBlocksForTool(agentId, tool, truncated.preview)
        : undefined,
    };
  }

  private renderedBlocksForTool(agentId: string, tool: ChatToolActivity, preview: string): MarkdownBlock[] {
    const prior = this.projections.get(agentId)?.snapshot().orderedItems.find(row => row.id === 'tool:' + tool.id)?.row;
    return prior?.kind === 'tool' && prior.detail === tool.detail && prior.detailBlocks ? prior.detailBlocks : renderMarkdown(preview);
  }

  /** Append the current turn's live reasoning (Analysis) and live reply, in stream order. */
  private withLiveItems(agentId: string, messages: ChatTranscriptItem[], readOnly = false): ChatTranscriptItem[] {
    const out = [...messages];
    const liveR = this.liveReasoning.get(agentId);
    if (liveR && liveR.text) {
      out.push({ kind: 'reasoning', id: liveR.id, ts: liveR.ts, seq: liveR.seq, text: '', blocks: (!readOnly ? this.liveReasoningMarkdown.get(agentId)?.finish() : undefined) ?? renderMarkdown(liveR.text), live: true });
    }
    const live = this.liveMessages.get(agentId);
    if (live) {
      out.push({ ...withoutFileLinkRoots(live), kind: 'message', text: '', blocks: (!readOnly ? this.liveMessageMarkdown.get(agentId)?.finish() : undefined) ?? renderMarkdown(live.text, { fileReferences: live.seq }), live: true });
    }
    return out;
  }

  /** v0.9.97: the live reply's Markdown. Its links get ids naming this reply, as they will once it is kept. */
  private replyMarkdown(live: ChatHistoryMessage): LiveMarkdown {
    const scope = live.seq;
    return new LiveMarkdown((source) => renderMarkdown(source, { fileReferences: scope }));
  }

  /** v0.9.97: the folders a reply written now records for its links, or nothing on a host that cannot say. */
  private fileLinkRootsNow(agentId: string): Pick<ChatHistoryMessage, 'fileLinkRoots'> {
    let roots: string[] | undefined;
    try {
      roots = this.deps.fileLinkRoots?.(agentId);
    } catch {
      roots = undefined;
    }
    return roots ? { fileLinkRoots: roots.slice(0, 32) } : {};
  }

  /** v0.9.97 (FOPEN-N1): the agent's read ceiling a reply written now records, for its links' message-time scope. */
  private fileLinkCeilingsNow(agentId: string): Pick<ChatHistoryMessage, 'fileLinkCeilings'> {
    let ceilings: string[] | undefined;
    try {
      ceilings = this.deps.fileLinkCeilings?.(agentId);
    } catch {
      ceilings = undefined;
    }
    return ceilings ? { fileLinkCeilings: ceilings.slice(0, 32) } : {};
  }

  /**
   * v0.9.97: the reply and the file link an id names, found again in what this host keeps: the live reply or a kept
   * reply of this agent. A reply trimmed from the history, a cleared conversation or a forged id finds nothing.
   */
  private fileReferenceFor(agentId: string, referenceId: string): Omit<ChatFileLinkReference, 'stillShown'> | undefined {
    const seq = fileReferenceScope(referenceId);
    if (seq === undefined) {
      return undefined;
    }
    const live = this.liveMessages.get(agentId);
    if (live && live.seq === seq) {
      const span = findFileLink(renderMarkdown(live.text, { fileReferences: seq }), referenceId);
      return span ? { destination: span.target, ...(live.fileLinkRoots ? { roots: live.fileLinkRoots } : {}), ...(live.fileLinkCeilings ? { ceilings: live.fileLinkCeilings } : {}) } : undefined;
    }
    const message = this.loadHistory(agentId).find((candidate) => candidate.role === 'agent' && candidate.seq === seq);
    const span = message ? findFileLink(this.renderedBlocksForMessage(agentId, message), referenceId) : undefined;
    return message && span ? { destination: span.target, ...(message.fileLinkRoots ? { roots: message.fileLinkRoots } : {}), ...(message.fileLinkCeilings ? { ceilings: message.fileLinkCeilings } : {}) } : undefined;
  }

  /**
   * v0.9.97: a click on a reply's file link, from either chat surface. Nothing it names is trusted as a path.
   * v0.9.102: what the click came to, when it did not simply open, goes back to the surface that was clicked and is
   * shown beside the link, with the link as written to copy when the host found it. Reveal is the same check.
   */
  private openFileReference(agentId: string, referenceId: string, source: ChatContainer | undefined, action: FileLinkAction): void {
    const report = (result: FileLinkClickResult, path?: string): Promise<boolean> =>
      this.postFileLinkResult(source, { command: 'fileLinkResult', agentId, referenceId, message: result.message,
        ...(path !== undefined ? { path } : {}), ...(result.reveal ? { reveal: true as const } : {}) });
    if (!this.agentIds.has(agentId) || agentId !== this.selectedAgentId) {
      this.deps.fileNavigationRefused?.('not-shown', (message) => report({ message }));
      return;
    }
    const reference = this.fileReferenceFor(agentId, referenceId);
    if (!reference) {
      this.deps.fileNavigationRefused?.('unknown-link', (message) => report({ message }));
      return;
    }
    void this.deps.openFileReference?.(agentId, {
      ...reference,
      // Asked again after a wait such as choosing a folder: the agent must still exist and be the one shown, and the
      // same link must still be in a reply this host keeps.
      stillShown: () => this.deps.listAgents().some((candidate) => candidate.id === agentId)
        && agentId === this.selectedAgentId
        && this.fileReferenceFor(agentId, referenceId)?.destination === reference.destination,
      report: (result) => report(result, reference.destination),
    }, action);
  }

  /**
   * v0.9.102: a file link's result to the surface that was clicked. True only once that webview took the message;
   * false when the surface is gone or `postMessage` answered false or failed, and the caller then notifies.
   */
  private async postFileLinkResult(source: ChatContainer | undefined, message: ChatWebviewOutboundMessage): Promise<boolean> {
    const webview = source === 'sidebar' ? this.sidebarView?.webview
      : source === 'workbench' ? this.workbenchPanel?.webview : undefined;
    if (!webview || !source) return false;
    try {
      if (await webview.postMessage(message) === false) {
        this.recordUndeliveredPush(source, message);
        return false;
      }
      return true;
    } catch (err) {
      this.recordUndeliveredPush(source, message, err);
      return false;
    }
  }

  private agentName(agentId: string): string {
    return this.deps.listAgents().find((a) => a.id === agentId)?.name ?? 'Agent';
  }

  private fileNavigationLocation(): FileNavigationLocation {
    return this.deps.fileNavigationLocation?.() ?? 'unqualified';
  }

  private fileLinkActions(): ChatViewState['fileLinkActions'] {
    const location = this.fileNavigationLocation();
    const editor = !fileNavigationLocationRefusal(location);
    return { editor, defaultApp: location === 'local', ...(location === 'local' ? { reveal: revealInOsLabel(this.platform()) } : {}),
      exportPdf: editor && pdfExportPlatform(this.platform()), documents: DOCUMENT_FILE_EXTENSIONS, pdfSources: PDF_EXPORT_SOURCE_EXTENSIONS };
  }

  /** v0.9.108 (L1): the platform the file actions are offered for. */
  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private currentMode(agentId: string): ChatMode {
    if (!agentId) {
      return 'act';
    }
    const mode = this.modes.get(agentId);
    return mode === 'plan' ? 'plan' : 'act';
  }

  /** One responsive renderer for both the narrow sidebar and wide editor Workbench. */
  private getHtml(webview: vscode.Webview, container: 'sidebar' | 'workbench' = 'sidebar', draftInit?: WorkbenchDraftInit): string {
    const scriptNonce = nonce();
    this.documentHidden.delete(container);
    const voiceGeneration = voiceGenerationId();
    this.cancelVoiceSurface(container);
    this.voiceGenerations.set(container, voiceGeneration);
    this.lastVoiceAttemptIds.delete(container);
    const initialState = this.composerStateForContainer(this.currentState(), container);
    const initialCommit = this.commitProjection(initialState);
    const subscription = { page: scriptNonce, selection: this.projectionSelection, token: ++this.projectionToken };
    this.projectionPages.set(container, { ...subscription, revision: initialCommit.snapshot.revision });
    const initialJson = jsonForScript(this.projectionShell(initialState));
    const initialProjectionJson = jsonForScript(encodeTranscript(subscription, initialCommit.snapshot));
    const initialDraftSurface = jsonForScript(container === 'workbench' && draftInit ? draftInit : null);
    const initialApprovalFocusId = jsonForScript(this.approvalToReveal || '');
    this.approvalToReveal = undefined;
    const options = initialState.agents.length === 0
      ? '<option value="">No agents yet</option>'
      : initialState.agents.map((a) =>
          `<option value="${escAttr(a.id)}"${a.id === initialState.selectedAgentId ? ' selected' : ''}>${esc(a.name)} (${esc(a.role)})</option>`
        ).join('');
    // One context reading per view (Owner, 2026-10-02). The Workbench gives it the end of the session bar, beside
    // the menu. The sidebar is narrow and has no session bar: there it stays in the row of controls beside Compact,
    // which is already two lines high, because a row of its own above the message box cost the transcript height.
    const contextMeter = '<span class="ctx-meter is-gone" id="ctxMeter"></span>';
    const firstUseLogo = this.extensionUri?.scheme
      ? webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'images', 'icon.png')).toString() : '';

    return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(webview, scriptNonce)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>UnodeAi ${container === 'workbench' ? 'Workbench' : 'New Task'}</title>
  <style>
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 8px;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      background: var(--vscode-sideBar-background);
    }
    /* Present to assistive tech but never a visual row in either chat container. */
    .live-announcer {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    /* Workbench only changes the container geometry. The transcript, approvals, and composer below are
       deliberately the same renderer as the sidebar, so the two surfaces cannot grow separate behaviour. */
    body.container-workbench {
      gap: 12px;
      padding: 16px clamp(16px, 4vw, 48px);
      background: var(--vscode-editor-background);
      font-size: var(--vscode-editor-font-size, var(--vscode-font-size, 13px));
    }
    body.container-workbench > *, body.container-workbench > .chat-header > * { width: min(100%, 1040px); align-self: center; }
    body.container-workbench #transcript { flex: 1 1 auto; }
    body.container-workbench .topbar { min-height: 34px; flex-shrink: 0; }
    /* Centred on the row. The cell on the right is as tall as its 24px menu button and centres its text; without this
       the facts on the left sat at the top of their cell, a few pixels above the meter beside them. */
    body.container-workbench .session-summary { display: grid; flex-shrink: 0; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 12px; padding: 8px 10px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; background: color-mix(in srgb, var(--vscode-editorWidget-background) 88%, transparent); }
    body.container-workbench .session-facts { min-width: 0; color: var(--vscode-descriptionForeground); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* The sidebar reaches these actions from its native title bar. The Workbench has one labelled menu
       in the same slot instead of repeating six unrelated glyphs beside the session facts. */
    .session-actions-row { position: relative; display: inline-flex; align-items: center; }
    /* Decoration, not information: the item is aria-hidden and the label beside it says what it does. A
       fixed column keeps the labels aligned when a platform renders one of these wider than the rest. */
    .session-menu .menu-glyph {
      display: inline-block;
      width: 1.35em;
      margin-right: 6px;
      text-align: center;
      opacity: 0.85;
    }
    .session-actions-row .icon-btn {
      width: 24px; height: 24px; padding: 0; font-size: 12px; line-height: 1;
      display: inline-flex; align-items: center; justify-content: center;
      border: 1px solid transparent; border-radius: 4px; background: transparent;
      color: var(--vscode-foreground); cursor: pointer;
    }
    .session-actions-row .icon-btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); border-color: var(--vscode-panel-border); }
    .session-actions-row .icon-btn:focus-visible,
    .session-menu button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .session-menu {
      position: absolute; top: calc(100% + 4px); right: 0; z-index: 1;
      min-width: 190px; padding: 4px;
      border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); border-radius: 5px;
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
      box-shadow: 0 4px 12px color-mix(in srgb, var(--vscode-editor-background) 70%, transparent);
    }
    .session-menu[hidden] { display: none; }
    .session-menu button {
      display: block; width: 100%; padding: 5px 8px;
      border: 0; border-radius: 3px; color: inherit; background: transparent;
      font: inherit; font-size: 12px; text-align: left; cursor: pointer;
    }
    .session-menu button:hover,
    .session-menu button:focus { color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground)); background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground)); }
    .session-summary { display: none; }
    /* The composer floats: it leaves the flex column entirely and the transcript scrolls UNDER it.
       position:sticky used to be here and did nothing — sticky resolves against the nearest
       SCROLLING ancestor, and the scroller in this layout is #transcript, whose sibling the composer is.
       So it was merely the last row of a column, and anything that grew above it (an approval card, a
       long plan) pushed it toward the edge. The transcript now owns the full height and slides beneath
       the transparent floating card; reserving a permanently empty band made the panel look shorter.
       In the sidebar the dock is display:contents and already reserves no phantom gutter. */
    .composer-dock, .composer-shell { display: contents; }
    .composer-statuses { display: contents; }
    .credential-repair:not([hidden]) { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
    .credential-repair span { overflow-wrap: anywhere; }
    #composerDock[hidden] { display: none; }
    body.container-workbench .composer-dock {
      display: block; position: fixed; left: 0; right: 0; bottom: 0; width: auto;
      /* Asymmetric, and the left inset is doing real work (Owner, 2026-08-02). Text is legible THROUGH
         the card only in the abstract — you can tell something is behind it, not read it. But seeing the
         first few characters of each line beside the card is enough to keep your place, so the left edge
         is held back far enough to expose the start of every line while the right edge, which only ever
         holds buttons, stays tight. */
      padding: 10px clamp(16px, 4vw, 48px) 12px clamp(56px, 7vw, 96px);
      /* No backdrop. A fade here read as a thick black band above the input and hid the very lines you
         are about to reply to; the transcript must stay legible right up to the card's own edge. The
         dock still catches no clicks — only the card does. */
      pointer-events: none;
      background: transparent;
    }
    body.container-workbench.rail-open .composer-dock { right: 300px; }
    body.container-workbench .composer-shell {
      display: flex; flex-direction: column; gap: 6px;
      width: min(100%, 1040px); margin: 0 auto; padding: 8px 10px 6px;
      pointer-events: auto;
      border: 1px solid var(--vscode-panel-border); border-radius: 10px;
      /* Keep the dock's edge and the gaps between controls nearly clear. The input itself keeps its
         stronger surface below, while the blur and border preserve a legible floating boundary.
         Lowered 20% -> 10% on 2026-08-02 (Owner: "还是不够透明"). The blur, not the fill, is what keeps
         text legible through this — see the @supports block below for hosts that have no blur. */
      background: color-mix(in srgb, var(--vscode-editorWidget-background, var(--vscode-editor-background)) 10%, transparent);
      backdrop-filter: blur(14px);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);
    }
    body.container-workbench .composer-shell:focus-within { border-color: var(--vscode-focusBorder); }
    body.container-workbench .composer-shell .approval-bar { margin: 0; padding-top: 2px; border-top: 1px solid var(--vscode-panel-border); }
    /* The transcript has no permanent composer reservation. An approval is the last in-flow block,
       though, so a revealed decision needs actual scrollable room below it to remain actionable —
       including in a narrow split or at 200% zoom. The dock is measured in the script below; this
       reservation exists only while a decision is visible, so ordinary transcript content still
       passes beneath the floating composer. */
    body.container-workbench #approvals:not([hidden]) {
      margin-bottom: calc(var(--composer-dock-h, 0px) + 16px);
    }
    body.container-workbench #approvals:not([hidden]) .appr-card {
      scroll-margin-bottom: calc(var(--composer-dock-h, 0px) + 16px);
    }
    /* Trailing scrollable space so the newest line always clears the floating composer (Owner,
       2026-08-02: the last lines were arriving underneath it).
       This is NOT the reservation B1 removed, and the difference is which element carries it. The old
       rule put padding-bottom on the BODY — which is not the scroller, so it was a fixed dead strip
       nothing could ever scroll into, which is why the card floated over permanent emptiness and read as
       opaque. The transcript IS the scroller (it owns overflow-y), so the same padding becomes
       SCROLLABLE room: scroll up and history still slides through the region behind the
       card, and at rest the newest line sits above it. Both properties at once, from one declaration.
       Sized from the measured dock, because at 200% zoom a fixed number is wrong by a factor of two.
       v0.9.106 (Owner, 2026-11-18): these two reservations are for the FLOATING dock only. Both ways of returning
       the dock to the column (below) reset them, and they come before those rules so that the reset wins: a dock
       in the column covers nothing, and keeping its height below the transcript as well counted it twice, which
       pushed Send off a short Workbench. */
    body.container-workbench #transcript { padding-bottom: calc(var(--composer-dock-h, 0px) + 8px); }
    /* UX4 inspector rail. A fixed drawer rather than a grid column: the conversation column is
       centered and every child already claims its own width, so reflowing them into a grid would
       rewrite the whole layout to add an optional surface. The body gains matching padding so the
       transcript is never underneath the rail. Rendered only in the Workbench — the sidebar is the
       narrow container, and a rail there would spend the width twice. */
    .inspector { display: none; }
    body.container-workbench.rail-open { padding-right: 300px; }
    body.container-workbench.rail-open .inspector {
      display: flex; flex-direction: column; gap: 8px;
      position: fixed; top: 0; right: 0; bottom: 0; width: 292px; padding: 10px;
      overflow-y: auto; background: var(--vscode-editor-background);
      border-left: 1px solid var(--vscode-panel-border);
    }
    .inspector-title { display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
      color: var(--vscode-descriptionForeground); font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
    /* v0.9.97: the rail's own close control, a 24 x 24 toolbar button beside the title. */
    .inspector-head { display: flex; align-items: center; gap: 4px; }
    .inspector-head .inspector-title { flex: 1 1 auto; min-width: 0; }
    .inspector-close { flex: none; width: 24px; height: 24px; padding: 0; border: none; border-radius: 4px; background: transparent;
      color: var(--vscode-icon-foreground, var(--vscode-foreground)); font: inherit; font-size: 16px; line-height: 1; cursor: pointer; }
    .inspector-close:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); }
    .inspector-close:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .inspector-empty { color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 1.45; }
    .inspector-group { margin: 0 0 8px; }
    .inspector-group h3 { margin: 0 0 3px; color: var(--vscode-descriptionForeground); font-size: 11px; font-weight: 600; }
    .inspector-file { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px;
      border: 1px solid transparent; border-radius: 4px; }
    .inspector-file:hover { border-color: var(--vscode-panel-border); background: var(--vscode-list-hoverBackground); }
    .inspector-file .open { min-width: 0; padding: 5px 6px; border: none; background: transparent; color: var(--vscode-textLink-foreground);
      font: inherit; font-size: 11px; text-align: left; cursor: pointer; }
    .inspector-file .open .name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .inspector-file .open .when { display: block; color: var(--vscode-descriptionForeground); font-size: 10px; }
    .inspector-file .restore { padding: 3px 5px; border: none; border-radius: 4px; background: transparent;
      color: var(--vscode-foreground); font: inherit; font-size: 11px; cursor: pointer; opacity: 0; }
    .inspector-file:hover .restore, .inspector-file:focus-within .restore { opacity: 1; }
    .inspector-file .restore:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.15)); }
    .inspector-file .restore:disabled { opacity: .55; color: var(--vscode-descriptionForeground); cursor: not-allowed; }
    .inspector-file .unavailable { grid-column: 1 / -1; padding: 0 6px 5px; color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.35; }
    /* A narrow editor gives the conversation its full width back — but the rail SHRINKS rather than
       disappearing. Hiding it here left the title action saying "Hide Changed Files" while no files
       were on screen, and a control that lies about its own state is the UX3-R failure again: a
       shrinking container must shrink, not hide. So the body drops its reserved column and the rail
       becomes an overlay drawer over the conversation, still scrollable, still closable by the same
       action that opened it. */
    @media (max-width: 820px) {
      body.container-workbench.rail-open { padding-right: 8px; }
      body.container-workbench.rail-open .inspector {
        width: min(292px, 86vw); z-index: 20;
        box-shadow: -10px 0 26px rgba(0, 0, 0, 0.32);
        /* The rail is its own overlay; do not reserve a second phantom band for the composer. */
        bottom: 0;
      }
      /* The rail overlays rather than reserving a column here, so the dock takes the width back. */
      body.container-workbench.rail-open .composer-dock { right: 0; }
    }
    /* A tall decision can exhaust the flex column even when the viewport itself is not short. These
       declarations intentionally mirror the short-viewport fallback below; a source test keeps all seven
       pairs identical so the two ways of returning the dock to flow cannot drift apart. :where() keeps
       the class from changing the existing cascade against the width breakpoints. */
    body.container-workbench:where(.approval-dock-inline) { padding-bottom: 16px; }
    /* Back in the column the dock is a flex item, centred like its siblings. The floating rule's
       width: auto would let it shrink there to the width of its own controls, so the dock is given the
       width every sibling has, in both ways of returning it to flow. */
    body.container-workbench:where(.approval-dock-inline) .composer-dock {
      position: static; width: min(100%, 1040px); padding: 0; background: none;
    }
    body.container-workbench:where(.approval-dock-inline) .composer-shell {
      width: 100%; box-shadow: none; backdrop-filter: none;
      background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
    }
    body.container-workbench:where(.approval-dock-inline) .composer-shell textarea { background: var(--vscode-input-background); }
    body.container-workbench:where(.approval-dock-inline) #transcript { min-height: 72px; padding-bottom: 4px; }
    body.container-workbench:where(.approval-dock-inline).rail-open .inspector { bottom: 0; }
    body.container-workbench:where(.approval-dock-inline) #approvals:not([hidden]) { margin-bottom: 0; }
    /* A floating composer needs a viewport tall enough to float in. At 200% zoom the CSS viewport is
       roughly half as tall, while the column's hard minimums (#transcript's min-height, the topbar, the
       facts line, the approval bar) do not shrink — so the column overflows the body, and because the dock
       is fixed, the overflowing conversation runs UNDERNEATH it. Reserving more space cannot fix that;
       there is no space to reserve. So when the viewport is short the composer stops floating and returns
       to the end of the flex column, where it cannot cover anything. */
    @media (max-height: 560px) {
      body.container-workbench { padding-bottom: 16px; }
      body.container-workbench .composer-dock {
        position: static; width: min(100%, 1040px); padding: 0; background: none;
      }
      body.container-workbench .composer-shell {
        width: 100%; box-shadow: none; backdrop-filter: none;
        background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
      }
      body.container-workbench .composer-shell textarea { background: var(--vscode-input-background); }
      body.container-workbench #transcript { min-height: 72px; padding-bottom: 4px; }
      body.container-workbench.rail-open .inspector { bottom: 0; }
      body.container-workbench #approvals:not([hidden]) { margin-bottom: 0; }
    }
    @media (max-width: 620px) {
      body.container-workbench { padding: 8px; gap: 8px; }
      body.container-workbench .topbar { flex-wrap: wrap; }
      body.container-workbench .topbar select { min-width: 0; }
      body.container-workbench .approval-bar { gap: 6px; }
      /* Give the margin back (Owner, 2026-08-02): in a narrow panel the exposed line-starts are worth
         less than the width, so the composer takes the strip instead of preserving it. */
      body.container-workbench .composer-dock { padding-left: 8px; padding-right: 8px; }
    }
    .chat-header { display: contents; }
    /* v0.9.107: fold the Workbench header into one row in a small split. Outside this
       breakpoint the wrapper is transparent to the flex column and its measured composer fit. */
    @media (max-width: 250px), (max-height: 340px) {
      body.container-workbench .chat-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; align-items: center; }
      body.container-workbench .topbar { grid-column: 1; grid-row: 1; min-width: 0; min-height: 28px; flex-wrap: nowrap; gap: 4px; }
      body.container-workbench .topbar label { display: none; }
      body.container-workbench .topbar select { min-width: 0; width: 0; }
      body.container-workbench .session-summary { display: contents; }
      body.container-workbench .session-summary[hidden] { display: none; }
      body.container-workbench .session-facts { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); }
      body.container-workbench .session-actions-row { grid-column: 2; grid-row: 1; }
      body.container-workbench .session-menu { min-width: 0; width: min(240px, calc(100vw - 16px)); box-sizing: border-box; overflow-wrap: anywhere; }
      body.container-workbench .session-actions-row > .ctx-meter { max-width: 32px; margin-right: 2px; }
      body.container-workbench #codexSessionWarning { grid-column: 1 / -1; overflow-wrap: anywhere; }
    }
    .topbar { display: flex; align-items: center; gap: 6px; min-height: 28px; }
    .topbar label { color: var(--vscode-descriptionForeground); font-size: 11px; }
    select {
      flex: 1 1 auto;
      min-width: 0;
      height: 28px;
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      border-radius: 4px;
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      padding: 3px 6px;
    }
    /* Option popup must be themed too — the generic input tokens leave it white/grey (unreadable in Cursor). */
    select option { background: var(--vscode-dropdown-background, var(--vscode-input-background)); color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground)); }
    .mode-toggle {
      display: inline-flex;
      flex: 0 0 auto;
      gap: 2px;
      padding: 2px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-input-background);
    }
    .mode-toggle button {
      min-width: 42px;
      height: 22px;
      border: 1px solid transparent;
      border-radius: 4px;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      cursor: pointer;
      font: inherit;
      font-size: 11px;
    }
    .mode-toggle button.active.plan {
      color: #fff;
      background: var(--vscode-charts-blue);
      border-color: var(--vscode-charts-blue);
    }
    .mode-toggle button.active.act {
      color: #fff;
      background: var(--vscode-charts-green);
      border-color: var(--vscode-charts-green);
    }
    #transcript {
      flex: 1 1 auto;
      min-height: 120px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 4px 1px;
    }
    body.compact #transcript { gap: 4px; }
    .latest-position {
      position: relative;
      flex: 0 0 0px;
      margin-top: -8px;
    }
    #backToLatest {
      position: absolute;
      inset-inline-end: 12px;
      bottom: 0;
    }
    body.container-sidebar .latest-position { display: none; }
    body.container-sidebar .latest-position:has(#backToLatest:not([hidden])) {
      display: flex; justify-content: flex-end; flex: 0 0 auto; margin-top: 0;
    }
    body.container-sidebar #backToLatest { position: static; }
    body.container-workbench .latest-position { margin-top: -12px; }
    @media (max-width: 620px) {
      body.container-workbench .latest-position { margin-top: -8px; }
    }
    @media (min-height: 561px) {
      body.container-workbench:not(.approval-dock-inline) #backToLatest { bottom: var(--composer-dock-h, 0px); }
    }
    .empty {
      margin: auto;
      max-width: 240px;
      text-align: center;
      color: var(--vscode-descriptionForeground);
      line-height: 1.4;
    }
    .empty.pm-hint { max-width: 340px; }
    .repair {
      margin: auto;
      max-width: 360px;
      padding: 16px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-editorWidget-background, var(--vscode-input-background));
      text-align: left;
    }
    .repair h2 { margin: 0 0 6px; font-size: 14px; }
    .repair p { margin: 0; color: var(--vscode-descriptionForeground); line-height: 1.45; }
    .repair button { margin-top: 12px; }
    .solo-hint {
      margin-top: 12px;
      padding: 10px 12px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.08));
      text-align: left;
      font-size: 12px;
      line-height: 1.5;
    }
    .solo-hint-btn {
      display: inline-block;
      margin-top: 8px;
      padding: 3px 10px;
      border: none;
      border-radius: 5px;
      cursor: pointer;
      font-weight: 600;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    .solo-hint-btn:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .msg {
      max-width: 94%;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 7px 9px;
      line-height: 1.45;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    body.compact .msg {
      max-width: 100%;
      padding: 4px 7px;
      line-height: 1.28;
    }
    body.compact .msg .body,
    body.compact .msg .md {
      max-height: 2.7em;
      overflow: hidden;
      opacity: .78;
    }
    .msg.user {
      align-self: flex-end;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      border-color: var(--vscode-button-background);
    }
    .msg.agent {
      align-self: flex-start;
      background: var(--vscode-editor-background);
      position: relative;
    }
    /* Compact, icon-only copy button at the bubble's bottom-right corner (no header line needed). */
    .copy-msg {
      position: absolute;
      bottom: 4px;
      right: 4px;
      width: 20px;
      height: 20px;
      padding: 0;
      font-size: 12px;
      line-height: 20px;
      text-align: center;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      border: none;
      border-radius: 4px;
      cursor: pointer;
      opacity: 0.65;
      transition: opacity 0.1s, background 0.1s;
    }
    .copy-msg:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.2)); }
    .copy-msg.copy-card {
      position: static;
      width: auto;
      min-width: 20px;
      height: auto;
      flex: 0 0 auto;
      padding: 0 3px;
    }
    .copy-msg:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; opacity: 1; }
    .delegation-row:has(.copy-card) { grid-template-columns: minmax(74px, 0.9fr) auto minmax(0, 1.8fr) auto; }
    .delegation-row .copy-card { grid-column: 4; grid-row: 1; }
    /* Keep the icon clear of long first lines. */
    .msg.agent .body, .msg.agent .md { padding-right: 22px; }
    .turn-footer {
      margin-top: 8px;
      padding-top: 5px;
      border-top: 1px solid var(--vscode-panel-border);
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      font-weight: 400;
    }
    .msg.agent:has(> .copy-msg) > .turn-footer { padding-inline-end: 22px; }
    /*
     * The answer, told apart from the work that produced it.
     *
     * Owner, 2026-08-21: a conclusion has to be findable at a glance. Codex hides the process behind a
     * "working for Nm Ns" disclosure; the same clarity is available by marking the answer instead of hiding
     * the steps, which keeps the evidence on screen — and evidence staying on screen is the entire product.
     *
     * **The border is deliberately not green.** Green means "the framework observed this and it passed"
     * everywhere else in this product, and a conclusion is a claim an agent made. Painting every one of
     * them green would put a verified mark on prose nothing verified, which is the one thing this product
     * exists not to do. The accent below is the neutral form; the --unode-conclusion-accent variable is the
     * single place to change when a per-turn verdict exists to colour it by.
     */
    .msg.agent.conclusion {
      --unode-conclusion-accent: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
      border-left: 3px solid var(--unode-conclusion-accent);
      border-radius: 4px;
      padding-left: 10px;
      /* A tint of the accent rather than a fixed colour, so it holds up in light, dark and high contrast. */
      background: color-mix(in srgb, var(--unode-conclusion-accent) 7%, transparent);
      margin-top: 10px;
    }
    /* Heavier than the running text, not heavy enough to read as shouting: a whole paragraph at 600 is
       harder to read than the thing it was meant to emphasise. */
    .msg.agent.conclusion .body,
    .msg.agent.conclusion p { font-weight: 500; }
    .msg.agent.conclusion strong, .msg.agent.conclusion b { font-weight: 700; }
    @supports not (background: color-mix(in srgb, red 7%, transparent)) {
      .msg.agent.conclusion { background: var(--vscode-textBlockQuote-background, transparent); }
    }

    .msg.error { border-color: var(--vscode-errorForeground); }
    /* In the flex column, transcript items must not shrink (otherwise long messages/cards collapse
       and overlap). Keeps each bubble/card/marker at its natural height. */
    .msg, .tool-card, .marker, .reasoning, .delegation-card, .context-manifest, .job-outcome { flex-shrink: 0; }
    /* Claude-style status dot: gray (pulsing) = running, green = done, red = blocked/error. */
    .dot {
      flex: 0 0 auto;
      width: 7px; height: 7px; border-radius: 50%;
      background: var(--vscode-descriptionForeground);
      display: inline-block;
    }
    .dot.running { background: var(--vscode-descriptionForeground); animation: unodePulse 1.1s infinite ease-in-out; }
    .dot.ok { background: var(--vscode-charts-green, #3fb950); }
    .dot.unknown { background: var(--vscode-charts-yellow, #d29922); }
    .dot.err { background: var(--vscode-errorForeground, #f85149); }
    @keyframes unodePulse { 0%, 100% { opacity: 0.3; } 50% { opacity: 1; } }
    /* Analysis (reasoning) card — the agent's thinking for the current turn. */
    .reasoning {
      align-self: stretch;
      border: 1px solid var(--vscode-panel-border);
      border-left: 3px solid var(--vscode-charts-purple, #a371f7);
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-editor-background) 88%, transparent);
      overflow: hidden;
    }
    .reasoning > summary {
      cursor: pointer;
      list-style: none;
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 6px 8px;
      font-size: 11px;
      font-weight: 600;
      color: var(--vscode-descriptionForeground);
    }
    .reasoning > summary::-webkit-details-marker { display: none; }
    .reasoning .reasoning-body {
      padding: 6px 9px 8px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.4;
      font-style: italic;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      border-top: 1px solid var(--vscode-panel-border);
    }
    body.compact .reasoning .reasoning-body { display: none; }
    body.compact .reasoning.non-conclusion .reasoning-body { display: block; }
    .delegation-card {
      align-self: stretch;
      border: 1px solid var(--vscode-panel-border);
      border-left: 3px solid var(--vscode-charts-blue, #58a6ff);
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-editor-background) 86%, transparent);
      overflow: hidden;
    }
    .delegation-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
      font-size: 11px;
    }
    .delegation-title {
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
    }
    .delegation-count {
      flex: 0 0 auto;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }
    .delegation-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 6px 8px 7px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
    }
    .delegation-row {
      display: grid;
      grid-template-columns: minmax(74px, 0.9fr) auto minmax(0, 1.8fr);
      gap: 6px;
      align-items: center;
      min-width: 0;
    }
    .delegation-agent,
    .delegation-task {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .delegation-scope {
      grid-column: 2 / -1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }
    .delegation-attempt-lines {
      min-width: 0;
      white-space: pre-line;
      overflow-wrap: anywhere;
    }
    details.delegation-scope,
    .delegation-attempt-file {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .delegation-attempt-file {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 4px 8px;
      margin-block: 4px;
    }
    .delegation-copy-files { display: block; margin-block: 4px; }
    .delegation-status {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 999px;
      padding: 1px 6px;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
    }
    .delegation-status.working { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.done { color: var(--vscode-charts-green, #3fb950); }
    .delegation-status.verified { color: var(--vscode-charts-green, #3fb950); }
    .delegation-status.no-applicable-sensor { color: var(--vscode-descriptionForeground); }
    .delegation-status.verification-failed { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.tool-activity-recorded { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.replied-not-verified { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.coordinator-accepted { color: var(--vscode-charts-green, #3fb950); }
    .delegation-status.coordinator-rejected, .delegation-status.human-intervention-required { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.no-evidence { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.timed-out { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.blocked { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.not-started { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.interrupted { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.cancelled { color: var(--vscode-descriptionForeground); }
    .delegation-status.completion-partial { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.coordinator-neutral { color: var(--vscode-descriptionForeground); }
    .delegation-status.coordinator-rejected { color: var(--vscode-errorForeground, #f85149); }
    .delegation-evidence { grid-column: 2 / -1; }
    .delegation-status.evidence-neutral, .delegation-evidence.evidence-neutral { color: var(--vscode-descriptionForeground); }
    .delegation-status.evidence-caution, .delegation-evidence.evidence-caution { color: var(--vscode-charts-yellow, #d29922); }
    .delegation-status.evidence-negative { color: var(--vscode-errorForeground, #f85149); }
    .delegation-status.evidence-positive { color: var(--vscode-charts-green, #3fb950); }
    body.compact .delegation-list { display: none; }
    body.compact .delegation-head { border-bottom: none; padding: 5px 7px; }
    .context-manifest {
      align-self: stretch;
      border: 1px solid var(--vscode-panel-border);
      border-left: 3px solid var(--vscode-charts-purple, #a371f7);
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-editor-background) 88%, transparent);
      overflow: hidden;
      font-size: 11px;
    }
    .context-manifest > summary {
      cursor: pointer;
      list-style: none;
      padding: 6px 8px;
      font-weight: 600;
      color: var(--vscode-foreground);
    }
    .context-manifest > summary::-webkit-details-marker { display: none; }
    .context-manifest-body { border-top: 1px solid var(--vscode-panel-border); padding: 7px 8px; color: var(--vscode-descriptionForeground); }
    .context-manifest-note { margin: 0 0 7px; font-size: 10px; line-height: 1.4; }
    .context-manifest-list { display: grid; gap: 6px; }
    .context-entry { border-left: 2px solid var(--vscode-panel-border); padding-left: 7px; display: grid; gap: 2px; overflow-wrap: anywhere; }
    .context-entry-title { color: var(--vscode-foreground); font-weight: 600; }
    .context-entry-meta { font-size: 10px; }
    .delegation-scope .context-entry-meta { overflow-wrap: anywhere; }
    body.compact .context-manifest-body { display: none; }
    /* Job outcome card (v0.9.93): a host item, not a message. No bubble and no avatar. */
    .job-outcome {
      align-self: stretch;
      border: 1px solid var(--vscode-panel-border);
      border-left: 3px solid var(--vscode-charts-green, #3fb950);
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-editor-background) 88%, transparent);
      overflow: hidden;
      font-size: 11px;
    }
    .job-outcome.unavailable { border-left-color: var(--vscode-charts-yellow, #d29922); }
    .job-outcome summary {
      cursor: pointer;
      list-style: none;
      padding: 6px 8px;
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 3px 7px;
    }
    .job-outcome summary::-webkit-details-marker { display: none; }
    .job-outcome-label { font-weight: 700; color: var(--vscode-foreground); }
    .job-outcome-badge {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 999px;
      padding: 0 6px;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
    }
    .job-outcome-line { min-width: 0; overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); }
    .job-outcome .tone-positive { color: var(--vscode-charts-green, #3fb950); }
    .job-outcome .tone-info { color: var(--vscode-charts-blue, #3794ff); }
    .job-outcome .tone-purple { color: var(--vscode-charts-purple, #b180d7); }
    .job-outcome .tone-caution { color: var(--vscode-charts-yellow, #d29922); }
    .job-outcome .tone-negative { color: var(--vscode-errorForeground, #f85149); }
    .job-outcome-segment.tone-positive, .job-outcome-segment.tone-negative { font-weight: 600; }
    /* The state is in the words; the mark repeats it for a reader who cannot rely on colour. */
    .job-outcome-segment.tone-positive::before { content: '✓ '; }
    .job-outcome-segment.tone-caution::before { content: '! '; }
    .job-outcome-segment.tone-negative::before { content: '✕ '; }
    .job-outcome-body {
      border-top: 1px solid var(--vscode-panel-border);
      padding: 8px;
      display: grid;
      gap: 10px 14px;
      /* v0.9.108 (L1): in a sidebar narrower than one 210px column, the column takes the card's width instead of
         running past its clipped edge (a file's Export PDF was cut off at 170px). */
      grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr));
    }
    .job-outcome-section { min-width: 0; display: grid; gap: 3px; align-content: start; }
    .job-outcome-section-title { font-weight: 700; color: var(--vscode-foreground); }
    /* The label column is as wide as its longest label, up to half of the section. A longer label wraps, so it
       cannot press the values into a column a few characters wide. */
    .job-outcome-rows { margin: 0; display: grid; grid-template-columns: fit-content(50%) minmax(0, 1fr); gap: 1px 8px; }
    .job-outcome-rows dt { overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); }
    .job-outcome-rows dd { margin: 0; overflow-wrap: anywhere; color: var(--vscode-foreground); }
    .job-outcome-items {
      margin: 2px 0 0;
      padding-left: 15px;
      max-height: 170px;
      overflow: auto;
      overflow-wrap: anywhere;
      color: var(--vscode-foreground);
    }
    .job-outcome-note { color: var(--vscode-descriptionForeground); font-size: 10px; line-height: 1.4; }
    .job-outcome-actions { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 3px; }
    .job-outcome-actions button { font: inherit; font-size: 11px; padding: 2px 8px; border-radius: 4px; cursor: pointer;
      border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    /* v0.9.103: a card's one main action. */
    .job-outcome-actions button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    /* v0.9.108 (L1): a file's Open, Reveal and Export PDF wrap as one group; a long name wraps inside its button. */
    .job-outcome-file { display: inline-flex; flex-wrap: wrap; gap: 3px; max-width: 100%; }
    .job-outcome-file button { max-width: 100%; overflow-wrap: anywhere; text-align: start; }
    .job-outcome-reports { color: var(--vscode-descriptionForeground); font-size: 10px; }
    .job-outcome-restored { color: var(--vscode-editorWarning-foreground); font-size: 10px; border: 1px solid currentColor; border-radius: 3px; padding: 0 4px; }
    .msg.user .revert-to-request { display: block; margin: 4px 0 0 auto; font-size: 11px; }
    .job-outcome-earlier { grid-column: 1 / -1; }
    .job-outcome-earlier-report summary { padding: 2px 0; display: block; overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); }
    .job-outcome-earlier-body { display: grid; gap: 8px 14px; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); padding: 4px 0 6px 10px; }
    /* v0.9.103: the cards whose reply is no longer shown, together at the top of the transcript. */
    .history-trimmed { align-self: stretch; flex-shrink: 0; color: var(--vscode-descriptionForeground); font-size: 11px; padding: 2px 8px; }
    .earlier-results { align-self: stretch; flex-shrink: 0; border: 1px dashed var(--vscode-panel-border); border-radius: 6px; font-size: 11px; }
    .earlier-results summary { cursor: pointer; padding: 6px 8px; display: flex; flex-wrap: wrap; gap: 3px 7px; align-items: baseline; }
    .earlier-results-line { color: var(--vscode-descriptionForeground); }
    .earlier-results-body { display: grid; gap: 6px; padding: 0 8px 8px; }
    .earlier-results-reason { color: var(--vscode-descriptionForeground); font-size: 10px; margin-top: 4px; }
    .solo-suggestion {
      align-self: stretch;
      border: 1px solid var(--vscode-charts-blue, #58a6ff);
      border-radius: 6px;
      padding: 8px;
      background: color-mix(in srgb, var(--vscode-charts-blue, #58a6ff) 9%, var(--vscode-editor-background));
      font-size: 11px;
    }
    .solo-suggestion-title { font-weight: 600; margin-bottom: 3px; }
    .solo-suggestion-copy { color: var(--vscode-descriptionForeground); line-height: 1.4; }
    .solo-suggestion button { margin-top: 7px; font: inherit; font-size: 11px; }
    .tool-card {
      align-self: stretch;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: color-mix(in srgb, var(--vscode-editor-background) 84%, transparent);
      overflow: hidden;
    }
    .tool-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      cursor: pointer;
    }
    .tool-head-right {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .tool-title {
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
    }
    /* Codicon classes render with VS Code's product-icon font when available. The text fallback is
       deliberate for webview hosts that do not expose that font: both paths inherit theme colors. */
    .tool-icon {
      flex: 0 0 auto;
      width: 14px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
      line-height: 1;
      text-align: center;
    }
    .tool-icon::before { content: attr(data-fallback); }
    .tool-title-text {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tool-state {
      flex: 0 0 auto;
      font-size: 10px;
      color: var(--vscode-descriptionForeground);
    }
    .tool-body {
      padding: 6px 8px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }
    .tool-timing {
      margin-top: 6px;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }
    /* A tool card shows its title row only; input/output/diff sit behind the ▶ toggle. A turn with twenty
       tool calls then stays scannable instead of burying the reply. Cards that failed open themselves —
       see renderTool() — because a blocked call is the one thing you never want to have to hunt for. */
    .tool-body { display: none; }
    .tool-card.expanded .tool-body { display: block; }
    .tool-group-body { display: none; flex-direction: column; gap: 6px; }
    .tool-card.expanded .tool-group-body { display: flex; }
    .tool-group-body > .tool-card { align-self: stretch; }
    .tool-card.expanded .tool-head { border-bottom: 1px solid var(--vscode-panel-border); }
    .tool-expand {
      background: none;
      border: none;
      padding: 0 2px;
      cursor: pointer;
      color: var(--vscode-descriptionForeground);
      font-size: 9px;
      line-height: 1;
      transition: transform 120ms ease;
    }
    .tool-expand:hover { color: var(--vscode-foreground); }
    .tool-expand:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; border-radius: 2px; }
    .tool-card.expanded .tool-expand { transform: rotate(90deg); }
    @media (prefers-reduced-motion: reduce) { .tool-expand { transition: none; } }
    body.compact .tool-head { padding: 4px 7px; }
    .tool-card.blocked { border-color: var(--vscode-errorForeground); }
    .tool-card.edit { border-left: 3px solid var(--vscode-charts-green); }
    .tool-card.run { border-left: 3px solid var(--vscode-charts-yellow); }
    .tool-card.read { border-left: 3px solid var(--vscode-charts-blue); }
    .tool-card.mcp, .tool-card.tool { border-left: 3px solid var(--vscode-charts-purple); }
    details.tool-detail {
      margin-top: 6px;
      color: var(--vscode-foreground);
    }
    details.tool-detail summary {
      cursor: pointer;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }
    details.tool-detail pre {
      margin-top: 4px;
      padding: 6px 8px;
      background: var(--vscode-textCodeBlock-background, color-mix(in srgb, var(--vscode-editor-background) 60%, transparent));
      border-radius: 4px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      line-height: 1.4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 320px;
      overflow: auto;
    }
    details.tool-detail > .md {
      margin-top: 4px;
      padding: 6px 8px;
      max-height: 320px;
      overflow: auto;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, color-mix(in srgb, var(--vscode-editor-background) 60%, transparent));
    }
    .tool-receipt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 7px; }
    .tool-truncation { color: var(--vscode-notificationsWarningIcon-foreground, var(--vscode-descriptionForeground)); }
    .tool-open-file { font: inherit; font-size: 11px; }
    /* Diff coloring (Cline-style); the Diff/Output details open expanded so changes are visible at a glance. */
    .diff-line { display: block; }
    .diff-add { background: color-mix(in srgb, var(--vscode-charts-green) 16%, transparent); color: var(--vscode-charts-green); }
    .diff-del { background: color-mix(in srgb, var(--vscode-charts-red) 16%, transparent); color: var(--vscode-charts-red); }
    .diff-meta { color: var(--vscode-descriptionForeground); }
    .marker {
      align-self: center;
      max-width: 92%;
      padding: 3px 8px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 999px;
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
      background: var(--vscode-sideBar-background);
    }
    /* Text that wraps as a sentence. As a row of flex items each part wrapped inside its own narrow box, and a
       ~280px sidebar showed the approval wait as three columns (field run, 2026-10-02). */
    .thinking {
      align-self: flex-start;
      padding: 6px 10px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    .thinking .dots { display: inline-flex; gap: 3px; margin-left: 6px; vertical-align: middle; }
    .queued-start-action {
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--vscode-textLink-foreground);
      font: inherit;
      cursor: pointer;
      text-decoration: underline;
    }
    .queued-start-action:hover { color: var(--vscode-textLink-activeForeground); }
    .queued-start-action:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    .thinking .dots span {
      width: 5px; height: 5px; border-radius: 50%;
      background: var(--vscode-descriptionForeground);
      animation: unodeBlink 1.2s infinite ease-in-out both;
    }
    .thinking .dots span:nth-child(2) { animation-delay: 0.2s; }
    .thinking .dots span:nth-child(3) { animation-delay: 0.4s; }
    @keyframes unodeBlink { 0%, 80%, 100% { opacity: 0.25; } 40% { opacity: 1; } }
    /* The elapsed time is useful information and keeps updating; the pulse is only decoration. */
    @media (prefers-reduced-motion: reduce) {
      .thinking .dots span, .dot.running { animation: none; }
    }
    .body { white-space: pre-wrap; }
    .md { display: flex; flex-direction: column; gap: 6px; }
    .md p, .md h1, .md h2, .md h3, .md ul { margin: 0; }
    .md h1 { font-size: 17px; }
    .md h2 { font-size: 15px; }
    .md h3 { font-size: 13px; }
    .md ul { padding-left: 18px; }
    .md table { border-collapse: collapse; width: 100%; margin: 2px 0; font-size: 12px; display: block; overflow-x: auto; }
    .md th, .md td { border: 1px solid var(--vscode-panel-border, var(--vscode-editorWidget-border)); padding: 4px 8px; text-align: left; vertical-align: top; }
    .md th { background: var(--vscode-editorWidget-background, rgba(127,127,127,0.1)); font-weight: 600; }
    .md tr:nth-child(even) td { background: rgba(127, 127, 127, 0.05); }
    .md code.inline {
      padding: 1px 4px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    .md a { color: var(--vscode-textLink-foreground); }
    .md a.md-file-link { cursor: pointer; text-decoration: underline; }
    .md a.md-file-link:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .md .md-link-refused .md-link-text { text-decoration: underline dotted; }
    .md .md-link-note { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
    .md .md-file-link-note { margin-left: 4px; padding: 0 4px; border-left: 2px solid var(--vscode-editorWarning-foreground, #cca700); color: var(--vscode-foreground); font-size: 0.9em; }
    .md .md-file-link-note button { margin-left: 6px; padding: 0; border: 0; background: none; color: var(--vscode-textLink-foreground); font: inherit; text-decoration: underline; cursor: pointer; }
    .md .md-file-link-note button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    /* v0.9.108 (L1): a file link's actions button, right after the link. */
    .md .md-file-link-more { margin-left: 2px; padding: 0 3px; border: 0; border-radius: 3px; background: none; color: var(--vscode-textLink-foreground); font: inherit; line-height: 1; cursor: pointer; }
    .md .md-file-link-more:hover { background: var(--vscode-toolbar-hoverBackground); }
    .md .md-file-link-more:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .md .md-file-link-note[data-actions="true"] { border-left-color: var(--vscode-textLink-foreground); }
    .code {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      overflow: hidden;
      background: var(--vscode-textCodeBlock-background);
    }
    .code-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 26px;
      padding: 3px 6px;
      border-bottom: 1px solid var(--vscode-panel-border);
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
    }
    .code button {
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      padding: 2px 7px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer;
      font-size: 10px;
    }
    pre {
      margin: 0;
      padding: 8px;
      overflow-x: auto;
      white-space: pre;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    .attach-warning {
      margin-top: 4px;
      color: var(--vscode-editorWarning-foreground, var(--vscode-foreground));
      font-size: 11px;
      line-height: 1.35;
    }
    .attach-status {
      margin-top: 4px;
      color: var(--vscode-errorForeground);
      font-size: 11px;
      line-height: 1.35;
    }
    .pm-live {
      margin: 0 0 6px;
      padding: 4px 8px;
      border-left: 2px solid var(--vscode-focusBorder);
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.45;
    }
    .pm-live-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; }
    .pm-live-line[data-kind="continue"] {
      background: var(--vscode-editorWidget-background);
      border-radius: 4px; padding: 3px 5px;
    }
    .pm-live-details { display: grid; flex-basis: 100%; gap: 6px; padding-inline-start: 12px; }
    /* v0.9.103 (slice 3 §4.4): the silent-teammate line's words for assistive tech, without the minutes that tick. */
    .pm-live-said {
      position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
      overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
    }
    .pm-live-line button {
      font-size: 11px;
      padding: 0 6px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      border: none;
      border-radius: 2px;
      cursor: pointer;
    }
    .send-status,
    .handoff-status {
      margin-top: 4px;
      font-size: 11px;
      line-height: 1.35;
    }
    .handoff-status { color: var(--vscode-foreground); }
    .send-status,
    .handoff-status.handoff-blocked { color: var(--vscode-errorForeground); }
    .draft-status {
      margin-top: 4px;
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      line-height: 1.35;
    }
    .attachment-chips {
      margin-top: 6px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      max-height: 88px;
      overflow-y: auto;
    }
    .attachment-chip {
      min-width: 0;
      max-width: 220px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 6px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-size: 11px;
    }
    .attachment-chip img {
      width: 28px;
      height: 28px;
      border-radius: 4px;
      object-fit: cover;
      flex: 0 0 auto;
    }
    .attachment-chip .file-mark {
      width: 28px;
      height: 28px;
      border-radius: 4px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--vscode-editor-background);
      color: var(--vscode-descriptionForeground);
      flex: 0 0 auto;
      font-size: 12px;
      font-weight: 700;
    }
    .attachment-chip .attach-name {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .attachment-chip .attach-size {
      color: var(--vscode-descriptionForeground);
      flex: 0 0 auto;
    }
    .attachment-chip button {
      width: 18px;
      height: 18px;
      padding: 0;
      border: none;
      border-radius: 4px;
      color: var(--vscode-descriptionForeground);
      background: transparent;
      cursor: pointer;
      flex: 0 0 auto;
    }
    .message-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .message-attachments .attachment-chip {
      background: color-mix(in srgb, var(--vscode-button-background) 80%, var(--vscode-editor-background));
    }
    .msg.agent .message-attachments .attachment-chip {
      background: var(--vscode-input-background);
    }
    /* The editor gets its own full-width row. Insert, Send/Steer, and Stop live below it, so a long
       task does not compete with its controls; this applies to both the sidebar and Workbench. */
    .composer { display: grid; gap: 6px; }
    #input::placeholder { color: var(--vscode-input-placeholderForeground, var(--vscode-descriptionForeground));
      white-space: pre-wrap; overflow-wrap: anywhere; }
    .composer.has-reply-suggestion #input { padding-bottom: 2em; }
    .reply-suggestion-accept { position: absolute; bottom: 6px; right: 8px; max-width: calc(100% - 16px);
      color: var(--vscode-textLink-foreground); background: var(--vscode-input-background);
      border: none; padding: 0 2px; cursor: pointer; font: inherit; text-decoration: underline; }
    .reply-suggestion-status.reply-suggestion-working { bottom: 6px; right: 8px; width: auto; height: auto;
      max-width: calc(100% - 16px); margin: 0; clip-path: none; text-overflow: ellipsis;
      background: var(--vscode-input-background); color: var(--vscode-descriptionForeground); pointer-events: none; }
    /* Insert / Send / Stop now sit in the auto-approve row rather than owning one of their own (Owner,
       2026-08-02) — one control row instead of three, which is what fixed the ~300px sidebar pushing
       Stop off the edge behind a horizontal scrollbar. An auto left-margin holds them right while the
       approval controls stay left. */
    .composer-actions { display: flex; align-items: center; gap: 6px; margin-left: auto; }
    .composer.drag textarea { border-color: var(--vscode-focusBorder); }
    /* The working/steering sentence is no longer PAINTED (Owner, 2026-08-02: it cost width the controls
       needed). It stays in the DOM, clipped to a single pixel, because it is the only place that says a
       message will STEER a running agent rather than queue behind it — a distinction the icons cannot
       make and one a screen-reader user would otherwise lose entirely. Removing the element instead of
       hiding it would trade a layout complaint for an accessibility regression. Sighted users get the
       same fact from the send button, whose icon and tooltip both change while an agent runs. */
    /* The reading and the action are two controls, not one. A single borderless pill carrying both was
       reported as invisible (Owner, 2026-08-11): it read as a caption, so the only way to act on a full
       context was a click nobody could see was available. The meter is text and Compact is a button styled
       like the ones beside it. In the sidebar the text sits in the row of controls, beside the button; in the
       Workbench it sits at the end of the session bar. */
    .composer-actions .ctx-meter {
      font-size: 11px; color: var(--vscode-descriptionForeground); white-space: nowrap;
    }
    .session-actions-row > .ctx-meter {
      max-width: 40vw; margin-right: 6px; font-size: 11px; color: var(--vscode-descriptionForeground);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .ctx-meter.warn { color: var(--vscode-editorWarning-foreground, #cca700); }
    /* Icon, not a word (Owner, 2026-08-12). Same 30px square as the attach button next to it, so the
       composer row reads as one set of controls rather than a label wedged between two icons. The meaning
       lives in the meter text and in the accessible name, which stays a full sentence. */
    .composer-actions .ctx-compact {
      width: 30px; height: 30px; padding: 0;
      display: inline-flex; align-items: center; justify-content: center;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 6px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer; font-size: 15px; line-height: 1;
    }
    .composer-actions .ctx-compact:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    .composer-actions .ctx-compact:disabled { cursor: default; opacity: 0.6; }
    .composer-actions .ctx-compact:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    /* v0.9.99 (Owner, 2026-10-27): the button is a ring. The filled part is the conversation held now, against the
       automatic compaction point (or the window when automatic compaction is off); full means automatic compaction
       is due. The compact glyph stays visible inside it. An unknown size is a dashed ring, never an empty 0%. */
    .composer-actions .ctx-compact { position: relative; }
    .ctx-ring { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); pointer-events: none; }
    .ctx-ring-track { fill: none; stroke: var(--vscode-descriptionForeground); stroke-opacity: 0.35; stroke-width: 2.5; }
    .ctx-ring-fill { fill: none; stroke: var(--vscode-progressBar-background, var(--vscode-focusBorder)); stroke-width: 2.5; stroke-linecap: round; }
    .ctx-compact[data-ring="unknown"] .ctx-ring-track { stroke-dasharray: 3 3; }
    .ctx-compact[data-ring="unknown"] .ctx-ring-fill { display: none; }
    .ctx-compact[data-ring="warn"] .ctx-ring-fill { stroke: var(--vscode-editorWarning-foreground, #cca700); }
    .ctx-compact[data-ring="due"] .ctx-ring-fill { stroke: var(--vscode-editorError-foreground, #f14c4c); }
    .ctx-ring-glyph { position: relative; font-size: 13px; line-height: 1; }
    /* The hidden ATTRIBUTE cannot hide these: the display rules above are author rules and outrank the user
       agent's [hidden] { display: none }. v0.9.50 set .hidden and shipped a permanently visible empty pill
       that read as a broken feature. Hiding is a class, at the same origin as the rule that defeats it. */
    .ctx-meter.is-gone, .composer-actions .ctx-compact.is-gone { display: none; }
    .steer-hint {
      position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
      overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
    }
    textarea {
      width: 100%;
      min-width: 0;
      /* Height is driven by JS (autoGrow): grows with content up to max-height, then scrolls.
         Keep min/max here in sync with COMPOSER_MAX_H in the script. */
      min-height: 46px;
      max-height: 200px;
      height: 46px;
      resize: none;
      overflow-y: hidden;
    }
    textarea, #voiceDraftPreview {
      box-sizing: border-box;
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      border-radius: 6px;
      padding: 7px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      font: inherit;
      line-height: 1.35;
    }
    #composer { position: relative; }
    #input, #voiceDraftPreview { grid-area: 1 / 1 / 2 / 2; }
    #voiceDraftPreview {
      position: absolute;
      inset: 0;
      background: linear-gradient(var(--vscode-input-background), var(--vscode-input-background)), var(--vscode-editor-background);
      overflow: hidden;
      pointer-events: none;
      white-space: pre-wrap;
      overflow-wrap: break-word;
    }
    #input:focus + #voiceDraftPreview, .composer.drag #voiceDraftPreview { border-color: var(--vscode-focusBorder); }
    #voiceDraftWords { color: var(--vscode-descriptionForeground); }
    /* Only the Workbench composer is a floating dock. Keep the sidebar textarea solid, and restore
       opacity in the short-viewport fallback above where the composer returns to normal flow.
       Lowered 72% -> 48% on 2026-08-02 (Owner: the card still read as opaque against the conversation). */
    body.container-workbench textarea {
      background: color-mix(in srgb, var(--vscode-input-background) 48%, transparent);
    }
    /* Cursor does not render backdrop-filter (trip Part 7). Without the blur, translucency is not a
       frosted surface — it is the transcript showing THROUGH the text you are typing, at full contrast,
       and the lower the fill the worse it reads. So the transparency the Owner asked for is spent only
       where a blur exists to pay for it; hosts without one keep a fill that stays legible. This is a
       capability query, not a Cursor check: any host that gains blur later gets the lighter surface
       automatically, and any host that lacks it stays readable without being named here. */
    @supports not (backdrop-filter: blur(2px)) {
      body.container-workbench .composer-shell {
        background: color-mix(in srgb, var(--vscode-editorWidget-background, var(--vscode-editor-background)) 42%, transparent);
      }
      body.container-workbench textarea {
        background: color-mix(in srgb, var(--vscode-input-background) 82%, transparent);
      }
    }
    /* Square and wordless (Owner, 2026-08-02). The label moved into title + aria-label, so the word is a
       hover away for a mouse and always present for a screen reader — it is only the PIXELS that are
       gone. 58px of "Send" bought nothing that an arrow does not say. */
    button.send {
      width: 30px;
      height: 30px;
      border: none;
      border-radius: 6px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      cursor: pointer;
      font-size: 15px;
      line-height: 1;
      font-weight: 600;
    }
    button.send:hover { background: var(--vscode-button-hoverBackground); }
    button.attach, button.voice-icon {
      width: 30px;
      height: 30px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 6px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer;
      font-size: 17px;
      line-height: 1;
    }
    button.attach:hover, button.voice-icon:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    button.voice-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 30px; }
    button.voice-icon svg { width: 17px; height: 17px; }
    button.voice-icon[data-state="recording"] { color: var(--vscode-errorForeground); border-color: currentColor; }
    button.voice-icon[data-state="starting"], button.voice-icon[data-state="stopping"], button.voice-icon[data-state="transcribing"] { border-color: var(--vscode-focusBorder); }
    button.voice-icon:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    button.stop {
      width: 30px;
      height: 30px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 6px;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      cursor: pointer;
      font-weight: 600;
    }
    button.stop:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:disabled, textarea:disabled, select:disabled { opacity: .55; cursor: default; }
    /* C3: pinned live checklist (the agent's plan for the current task). */
    .plan {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      margin-bottom: 6px;
      background: var(--vscode-sideBar-background);
    }
    .plan[hidden] { display: none; }
    .plan > summary {
      cursor: pointer;
      list-style: none;
      padding: 5px 9px;
      font-size: 11px;
      color: var(--vscode-descriptionForeground);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .plan > summary::-webkit-details-marker { display: none; }
    .plan .plan-count { margin-left: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: .8; text-align: right; }
    .plan.done > summary { color: var(--vscode-charts-green); }
    .plan ul { margin: 0; padding: 2px 9px 7px 9px; list-style: none; display: flex; flex-direction: column; gap: 3px; }
    .plan li { display: flex; align-items: baseline; gap: 7px; font-size: 12px; line-height: 1.3; }
    .plan li .tick { flex: 0 0 auto; width: 13px; text-align: center; }
    .plan li.done .label { text-decoration: line-through; opacity: .6; }
    .plan li.active .label { color: var(--vscode-foreground); font-weight: 600; }
    .plan li.active .tick { color: var(--vscode-charts-yellow); }
    .plan li.done .tick { color: var(--vscode-charts-green); }
    .plan li.pending { color: var(--vscode-descriptionForeground); }
    body.compact .plan ul { display: none; }

    /* In-panel approval cards (replace native modals) */
    .approvals { display: flex; flex-direction: column; gap: 6px; margin: 0 0 6px; }
    .appr-card { border: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-charts-yellow));
      border-radius: 6px; background: var(--vscode-editorWidget-background); padding: 8px; font-size: 12px; }
    .appr-card .appr-title { font-weight: 600; margin-bottom: 5px; display: flex; align-items: center; gap: 6px; }
    .appr-card .appr-title .ico { color: var(--vscode-charts-yellow); }
    .appr-card pre { margin: 0 0 6px; max-height: 180px; overflow: auto; background: var(--vscode-textCodeBlock-background);
      padding: 6px; border-radius: 4px; white-space: pre-wrap; word-break: break-word; }
    .appr-card .appr-cmd { font-family: var(--vscode-editor-font-family, monospace); }
    .appr-card .appr-sandbox { white-space: pre-line; margin: 2px 0 4px; }
    .appr-card .appr-summary { margin: 2px 0 4px; }
    .appr-card .appr-cwd { overflow-wrap: anywhere; }
    .appr-card .appr-warn { font-size: 11px; line-height: 1.35; margin: 2px 0 6px; padding: 5px 7px; border-radius: 4px;
      color: var(--vscode-inputValidation-warningForeground, var(--vscode-foreground));
      background: var(--vscode-inputValidation-warningBackground, transparent);
      border: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-errorForeground)); overflow-wrap: anywhere; }
    #transcript .outcome-repair { flex: 0 0 auto; min-width: 0; overflow-wrap: anywhere; }
    #transcript .outcome-actions { margin-top: 8px; }
    #transcript .dismissible-notice { position: relative; padding-right: 34px; }
    .notice-close { position: absolute; top: 4px; right: 4px; padding: 2px 6px; border: 0; border-radius: 3px;
      background: transparent; color: var(--vscode-foreground); cursor: pointer; font-size: 16px; }
    .notice-close:hover { background: var(--vscode-toolbar-hoverBackground); }
    .notice-close:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .notice-count { display: inline-block; margin-bottom: 4px; color: var(--vscode-descriptionForeground); }
    .dismissible-notice .copy-msg { right: 34px; }
    .appr-card .appr-actions { display: flex; flex-wrap: wrap; gap: 6px; }
    .appr-card .appr-actions button { font-size: 11px; padding: 3px 9px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); cursor: pointer; }
    .appr-card .appr-actions button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .appr-card .appr-actions button.danger { background: transparent; color: var(--vscode-errorForeground); border-color: var(--vscode-errorForeground); }
    .appr-card .appr-note { width: 100%; margin-top: 6px; box-sizing: border-box; font-size: 11px;
      background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px; padding: 4px 6px; }
    .appr-card.consent-required { border-color: var(--vscode-charts-yellow, #d29922); }
    .appr-card.timed-out { border-color: var(--vscode-descriptionForeground); color: var(--vscode-descriptionForeground); }
    /* The request limit decision is prose, not a command: its lines wrap as text. A settled one is muted.
       In a short container the paragraphs scroll inside the card, like the pre of an approval card, so the
       two actions are never pushed out of view. 430px is the rest of the sidebar column at its minimums:
       the top bar, the transcript's min-height, the composer, and this card's title and action row. */
    .appr-card .appr-limit-owner { margin: -2px 0 6px; font-size: 11px; color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
    .appr-card .appr-limit-body { max-height: max(120px, calc(100vh - 430px)); margin-bottom: 6px; overflow-y: auto; }
    .appr-card .appr-limit-line { margin: 0 0 6px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
    .appr-card .appr-limit-body .appr-limit-line:last-child { margin-bottom: 0; }
    .appr-card.request-limit.settled { border-color: var(--vscode-descriptionForeground); color: var(--vscode-descriptionForeground); }
    .appr-card.request-limit.settled .appr-limit-line { margin-bottom: 0; }

    /* Footer auto-approve selector (à la Cline/Codex) */
    .voice-accessible, .reply-suggestion-status { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
    .approval-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 4px 2px 6px;
      font-size: 11px; color: var(--vscode-descriptionForeground); border-top: 1px solid var(--vscode-panel-border); }
    .approval-bar .appr-bar-label { display: inline-flex; align-items: center; justify-content: center; width: 18px; font-weight: 600; }
    .approval-bar label { display: flex; align-items: center; gap: 4px; }
    /* An author display rule beats the UA rule for [hidden], so hiding a control needs this. */
    .approval-bar label[hidden] { display: none; }
    /* Narrow: drop the words, keep the dropdowns (Owner, 2026-08-02). The CURRENT VALUE stays visible
       either way — "Ask each" / "Auto (checkpointed)" is the one thing an approval control must never
       hide, so the words go and the selects do not. Each select carries an explicit aria-label, so the
       accessible name is identical at both widths rather than evaporating with the visible text.
       The row may still wrap to two lines here and that is accepted; this only makes it much less
       likely. No container prefix on purpose — a webview has its own viewport, so the ~300px sidebar
       matches this rule directly.
       450px, not the 620px used elsewhere in this file (Owner, 2026-08-02, from measuring the real
       panel): the words fit again well before the other narrow-layout rules need to fire, and reusing
       620px out of tidiness would have dropped them across a whole band where they were still legible. */
    @media (max-width: 450px) {
      .approval-bar .appr-word { display: none; }
    }
    .approval-bar select { font-size: 11px; padding: 1px 4px; background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border, transparent); border-radius: 4px; }
    .codex-danger { color: var(--vscode-errorForeground); font-weight: 600; }
    /* v0.9.100 (the Owner): Autonomy is one menu in the input box. Each item's explanation shows only while the
       menu is open, on hover or keyboard focus; nothing about Autonomy stays on screen. */
    .autonomy-control { position: relative; display: inline-flex; }
    .autonomy-button { font-size: 11px; padding: 1px 6px; cursor: pointer; background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border, transparent); border-radius: 4px; }
    .autonomy-button::after { content: ' ▾'; }
    .autonomy-button:disabled { opacity: 0.6; cursor: default; }
    .autonomy-button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .autonomy-menu {
      position: absolute; bottom: calc(100% + 4px); left: 0; z-index: 2;
      width: min(360px, 90vw); padding: 4px;
      box-sizing: border-box; overflow-y: auto; overflow-wrap: anywhere;
      border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border)); border-radius: 5px;
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
      box-shadow: 0 4px 12px color-mix(in srgb, var(--vscode-editor-background) 70%, transparent);
    }
    .autonomy-menu[hidden] { display: none; }
    .autonomy-menu button {
      display: block; width: 100%; padding: 5px 8px;
      border: 0; border-radius: 3px; color: inherit; background: transparent;
      font: inherit; font-size: 12px; text-align: left; cursor: pointer;
    }
    .autonomy-menu button:hover,
    .autonomy-menu button:focus { color: var(--vscode-menu-selectionForeground, var(--vscode-list-activeSelectionForeground)); background: var(--vscode-menu-selectionBackground, var(--vscode-list-activeSelectionBackground)); }
    .autonomy-menu button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .autonomy-item-label::before { content: ''; display: inline-block; width: 1.2em; }
    .autonomy-menu button[aria-checked="true"] .autonomy-item-label::before { content: '✓'; }
    .autonomy-item-desc, .autonomy-item-limits, .autonomy-limit-details {
      margin: 3px 0 0 1.2em; font-size: 11px; line-height: 1.35; white-space: pre-line;
    }
    .autonomy-item-desc { display: none; }
    .session-item-desc { display: none; margin: 3px 0 0; font-size: 11px; }
    .session-menu button:hover .session-item-desc,
    .session-menu button:focus .session-item-desc { display: block; }
    .autonomy-menu button:hover .autonomy-item-desc,
    .autonomy-menu button:focus .autonomy-item-desc { display: block; }
    .autonomy-item-limits { display: block; }
    .autonomy-limit-details {
      display: none; padding: 5px 7px; border-radius: 3px;
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      background: var(--vscode-menu-background, var(--vscode-editorWidget-background));
      border: 1px solid var(--vscode-menu-border, var(--vscode-panel-border));
    }
    .autonomy-item-limits:hover + .autonomy-limit-details,
    .autonomy-limit-details:hover,
    .autonomy-menu button:focus-visible .autonomy-limit-details { display: block; }
    /* v0.9.106 (first use, Owner: "Button, Icons 可以尽量精简"): with no agent the Chat shows only the goal box, its
       Send, and what the goal needs. Every other control returns with the first agent. */
    body.first-use .topbar, body.first-use #sessionSummary, body.first-use #plan, body.first-use .appr-bar-label,
    body.first-use #autonomyControl, body.first-use #commandApprovalControl, body.first-use #writeApprovalControl,
    body.first-use #codexPermissionControl, body.first-use #codexComposerWarning, body.first-use #ctxCompact,
    body.first-use #attach, body.first-use #pmLive, body.first-use #inspector, body.first-use #attachmentChips,
    body.first-use #steerHint, body.first-use #stop { display: none !important; }
    /* v0.9.106 (first-use smoke, a ~170px sidebar with a long goal): the goal box grows to a bounded share of the
       Chat's height and then scrolls inside itself (autoGrow reads this cap), and the first-use text above it gives
       way instead of the page. The box and its Send sit below the task choices, and the page itself does not
       scroll, in any Chat tall enough to hold the box at its smallest and the Send row. */
    body.first-use #transcript { min-height: 0; }
    body.first-use #input { max-height: clamp(46px, 35vh, 200px); }
    body.first-use-task #transcript { flex: 0 1 auto; }
    body.container-workbench.first-use-task #transcript { padding-bottom: 4px; }
    body.container-workbench.first-use-task .composer-dock {
      position: static; width: min(100%, 640px); padding: 0 4px; flex: none;
    }
    body.container-workbench.first-use-task .composer-shell { padding: 0; border: 0; background: none; box-shadow: none; backdrop-filter: none; }
    body.first-use-task .approval-bar,
    body.container-workbench.first-use-task .composer-shell .approval-bar {
      justify-content: center; margin: 24px 0 0; padding: 0; border: 0;
    }
    body.first-use-task .composer-actions { justify-content: center; width: 100%; margin: 0; }
    .first-use-block { flex: none; width: 100%; max-width: 640px; align-self: center; padding: 12px 4px; text-align: left; overflow-wrap: anywhere; }
    ol.fu-steps {
      --fu-success: var(--vscode-terminal-ansiGreen, var(--vscode-testing-iconPassed, var(--vscode-foreground)));
      display: flex; gap: 8px; margin: 16px 0 20px; padding: 0; list-style: none;
      color: var(--vscode-descriptionForeground);
    }
    .fu-steps li, .fu-step { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .fu-steps li:not(:last-child) { flex: 1 1 auto; }
    .fu-steps li:not(:last-child)::after {
      content: ""; flex: 1 1 8px; height: 2px; background: var(--vscode-contrastBorder, var(--vscode-panel-border));
    }
    button.fu-step { color: inherit; font: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
    button.fu-step:hover { color: var(--vscode-foreground); }
    .fu-step-number {
      display: grid; place-items: center; flex: none; width: 24px; height: 24px; border-radius: 50%;
      border: 1px solid currentColor; font-weight: 600;
    }
    .fu-steps [aria-current="step"] { font-weight: 700; color: var(--vscode-foreground); }
    .fu-steps [aria-current="step"] .fu-step-number {
      background: var(--vscode-button-background); color: var(--vscode-button-foreground);
      border-color: var(--vscode-contrastBorder, var(--vscode-focusBorder));
    }
    .fu-steps .fu-done .fu-step-number { color: var(--fu-success); }
    .fu-steps .fu-done:not(:last-child)::after { background: var(--fu-success); }
    .fu-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .fu-grid.fu-suggestions { grid-template-columns: repeat(3, minmax(0, 1fr)); margin: 0; padding: 0; list-style: none; }
    .fu-wide { grid-column: 1 / -1; }
    @media (max-width: 480px) {
      .fu-grid, .fu-grid.fu-suggestions { grid-template-columns: minmax(0, 1fr); }
    }
    @media (240px < width <= 360px) {
      .fu-steps li:not([aria-current]) .fu-step-name { display: none; }
    }
    @media (max-width: 240px) {
      body.container-workbench.first-use { padding-inline: 8px; }
      ol.fu-steps, .fu-steps li { gap: 4px; }
      .fu-steps li:not(:last-child)::after { flex-basis: 2px; }
      .fu-step-name { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
      .fu-choice:has(> .fu-tag) { display: grid; grid-template-columns: auto minmax(0, 1fr); }
      .fu-choice > .fu-tag { grid-column: 2; justify-self: start; }
    }
    @media (max-height: 560px) { ol.fu-steps { margin-block: 10px 12px; } }
    .first-use-block h2 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
    .first-use-block p { margin: 0 0 8px; line-height: 1.45; }
    .fu-note { display: block; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .first-use-block p.fu-note { margin: 6px 0; }
    .first-use-block .fu-card ol { margin: 6px 0; padding-inline-start: 20px; }
    .fu-card, .fu-suggestion, .fu-goal, .fu-ready, .fu-main-contact {
      min-width: 0; padding: 10px; border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
      border-radius: 8px; background: var(--vscode-editorWidget-background, var(--vscode-input-background));
    }
    .fu-suggestion { width: 100%; height: 100%; text-align: left; white-space: normal; cursor: pointer; font: inherit; color: var(--vscode-foreground); }
    .fu-suggestion:hover { background: var(--vscode-list-hoverBackground); }
    .fu-grid > .fu-suggestion { height: auto; }
    .fu-card > .fu-note, .first-use-block > .fu-note { margin-block: 6px; }
    .fu-card > h3 { margin: 0; font: inherit; font-weight: 700; }
    .fu-workspace { margin-bottom: 8px; }
    .fu-overview {
      display: grid; gap: 8px; margin-block: 14px; overflow-wrap: anywhere;
    }
    .first-use-block .fu-overview p { margin: 0; }
    .fu-overview-fact { display: grid; gap: 2px; min-width: 0; }
    .fu-overview-fact code { display: block; white-space: pre-wrap; }
    .fu-overview-command { display: grid; gap: 2px; }
    .fu-overview-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .fu-overview-actions button { max-width: 100%; white-space: normal; }
    .fu-workspace, .fu-grid:not(.fu-workspace + .fu-grid) > :first-child {
      border-color: var(--vscode-focusBorder, var(--vscode-button-background));
    }
    .fu-choice, .fu-split, .fu-ready, .fu-main-contact { display: flex; align-items: center; gap: 8px; }
    .fu-split, .fu-ready, .fu-main-contact { flex-wrap: wrap; }
    .fu-copy { flex: 1; min-width: 0; overflow-wrap: break-word; }
    .fu-split .fu-choice, .fu-main-contact .fu-choice { flex: 1 1 220px; min-width: 0; }
    .fu-icon { flex: none; width: 22px; height: 22px; color: var(--vscode-textLink-foreground); }
    .fu-tag {
      padding: 2px 6px; border: 1px solid var(--vscode-contrastBorder, transparent); border-radius: 12px;
      font-size: 11px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
    }
    .fu-goal strong { display: block; white-space: pre-wrap; }
    .fu-ready, .fu-main-contact {
      overflow-wrap: anywhere;
      background: var(--vscode-editorWidget-background, var(--vscode-input-background));
      background: color-mix(in srgb, var(--vscode-focusBorder) 12%, var(--vscode-editorWidget-background, var(--vscode-input-background)));
    }
    .fu-main-contact { border-inline-start: 3px solid var(--vscode-focusBorder, var(--vscode-button-background)); }
    .fu-main-contact.fu-teammate { width: 100%; max-width: 640px; margin: auto; text-align: left; }
    .fu-ready p { flex: 1 1 240px; margin: 0; min-width: 0; }
    .fu-ready[hidden] { display: none; }
    .fu-gateway { margin-top: 6px; }
    .fu-gateway p { margin: 0 0 4px; }
    .fu-repair { margin-top: 8px; }
    .fu-button {
      max-width: 100%; font: inherit; cursor: pointer; padding: 6px 10px; border-radius: 4px; text-align: left;
      white-space: normal; overflow-wrap: anywhere;
      border: 1px solid var(--vscode-button-border, var(--vscode-contrastBorder, transparent));
      background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    }
    .fu-button:hover { background: var(--vscode-button-hoverBackground); }
    .fu-button.fu-secondary {
      background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground);
      border-color: var(--vscode-button-secondaryBorder, var(--vscode-contrastBorder, var(--vscode-panel-border)));
    }
    .fu-button.fu-secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    .fu-link {
      font: inherit; padding: 0; border: 0; background: none; cursor: pointer; text-decoration: underline;
      color: var(--vscode-textLink-foreground);
    }
    .fu-link:hover { color: var(--vscode-textLink-activeForeground, var(--vscode-textLink-foreground)); }
    .fu-row { display: flex; flex-wrap: wrap; align-items: center; min-width: 0; gap: 6px 8px; }
    .first-use-block > .fu-row { margin-block: 8px; }
    .fu-error { color: var(--vscode-errorForeground); }
    .first-use-block .fu-guide { margin: 14px 0 0; gap: 6px 10px; }
    .fu-button:focus-visible, .fu-link:focus-visible, .fu-suggestion:focus-visible, .fu-step:focus-visible, #firstUseHeading:focus-visible {
      outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px;
    }
    .fu-onboarding { max-width: 800px; }
    .fu-onboarding h2 { font-size: clamp(20px, 4vw, 34px); line-height: 1.2; margin: 0 0 12px; }
    .fu-onboarding .fu-back { display: block; margin: 10px 0 18px; }
    .fu-connect > h2 { margin-bottom: 0; }
    .fu-connect > .fu-task-summary, .fu-connect > .fu-note:not(.fu-guide) { margin-bottom: 14px; }
    .fu-task > .fu-note:first-of-type { margin-top: 14px; }
    .fu-task > .fu-task-link { display: block; margin-top: 10px; }
    .first-use-block.fu-task > .fu-task-link + .fu-note { margin-top: 10px; }
    .fu-task-hero {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px;
      padding: clamp(12px, 4vw, 30px);
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
      border-radius: 12px;
      background: var(--vscode-editorWidget-background);
      background: linear-gradient(110deg, var(--vscode-editorWidget-background),
        color-mix(in srgb, var(--vscode-focusBorder) 16%, var(--vscode-editorWidget-background)));
    }
    .fu-task-hero h2 { margin: 0; }
    .fu-task-hero img { flex: none; width: clamp(40px, 12vw, 90px); }
    .fu-task .fu-suggestion { display: flex; flex-direction: column; align-items: stretch; gap: 10px; }
    .fu-task .fu-suggestion[aria-pressed="true"] {
      border-color: var(--vscode-focusBorder);
      background: var(--vscode-list-hoverBackground);
    }
    .fu-art {
      display: grid; place-items: center; min-height: 72px; border-radius: 6px;
      border: 1px solid var(--vscode-contrastBorder, transparent);
      background: var(--vscode-input-background);
      background: radial-gradient(ellipse, color-mix(in srgb, var(--fu-art-color) 24%, var(--vscode-input-background)), var(--vscode-input-background));
    }
    .fu-art-project { --fu-art-color: var(--vscode-textLink-foreground); }
    .fu-art-bug { --fu-art-color: var(--vscode-terminal-ansiBlue, var(--vscode-textLink-foreground)); }
    .fu-art-spreadsheet { --fu-art-color: var(--vscode-terminal-ansiGreen, var(--vscode-textLink-foreground)); }
    .fu-art .fu-icon { width: 40px; height: 40px; }
    .fu-connect-pane {
      display: grid; gap: 0; padding: 12px;
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
      border-radius: 10px; background: var(--vscode-editorWidget-background);
    }
    .fu-connect-group {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
      padding-block: 10px; border-block-end: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
    }
    .fu-connect-group h3 { margin: 0; font-size: inherit; }
    .fu-connect-group:last-child { border-block-end: 0; }
    .fu-connect-group .fu-row { max-width: 100%; }
    .fu-connect-copy { min-width: 0; overflow-wrap: anywhere; }
    .fu-connect-copy h3 { font-size: 16px; }
    .fu-connect-copy > p { margin: 2px 0 0; }
    .fu-connect-pane .fu-existing, .fu-connect-pane .fu-connect-detail {
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
      border-radius: 6px; padding: 8px; margin-block: 4px;
    }
    .fu-key-source { display: block; font-size: 11px; }
    body.container-workbench.first-use-task .composer-dock { width: min(100%, 800px); }
    body.first-use-task #firstUseOwnLabel { display: block; margin: 4px 0; font-weight: 600; }
    body.first-use-task #firstUseOwnLabel[hidden] { display: none; }
    body.first-use-task #send, .fu-page-action {
      box-sizing: border-box; width: min(200px, 100%); min-width: 0; height: auto;
      padding: 9px 12px; font-size: 14px; white-space: normal;
    }
    .fu-start .fu-goal { margin-bottom: 14px; overflow-wrap: anywhere; }
    .fu-start .fu-task-summary { margin-block: 8px 10px; }
    .fu-start .fu-goal .fu-row { justify-content: space-between; }
    .fu-start .fu-plan {
      background: color-mix(in srgb, var(--vscode-focusBorder) 8%, var(--vscode-editorWidget-background));
    }
    .fu-start .fu-role {
      display: grid; grid-template-columns: minmax(105px, 1fr) minmax(0, 2fr) minmax(180px, 1fr);
      align-items: start; gap: 6px 12px; padding-block: 8px; overflow-wrap: anywhere;
      border-block-start: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border));
    }
    .fu-start .fu-plan-head { justify-content: space-between; margin-bottom: 8px; }
    .fu-start .fu-plan-head h3 { margin: 0; }
    .fu-start .fu-plan-head .fu-link { margin-inline-start: auto; max-width: 100%; text-align: end; }
    .fu-role-name > strong { display: block; }
    .first-use-block .fu-role-problem { margin: 0; font-weight: 600; }
    .fu-role-problem > [aria-hidden] { margin-inline-end: .3em; }
    .fu-role-actions { justify-content: flex-end; }
    .fu-start .fu-plan-actions { justify-content: center; align-items: center; margin-top: 14px; }
    .fu-plan-actions > * { width: min(200px, 100%); }
    .fu-plan-actions .fu-page-action { text-align: center; }
    .fu-plan-actions > div > .fu-page-action { width: 100%; }
    .fu-plan-actions > div > button:disabled { pointer-events: none; }
    .first-use-block .fu-plan-note { text-align: center; }
    .fu-role-editor { grid-column: 1 / -1; }
    .fu-role-editor .fu-role-detail { grid-column: 1 / -1; }
    .fu-role-editor {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px;
      padding: 10px; background: var(--vscode-editorWidget-background);
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-panel-border)); border-radius: 6px;
    }
    .fu-role-editor label { display: grid; gap: 4px; min-width: 0; }
    .fu-role-editor input, .fu-role-editor select {
      width: 100%; min-width: 0; box-sizing: border-box; height: calc(1.5em + 12px); font: inherit; padding: 5px;
      color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-contrastBorder, var(--vscode-input-border, var(--vscode-panel-border)));
    }
    .fu-role-editor :is(input, select):focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .fu-start .fu-role-editor .fu-row { grid-column: 1 / -1; justify-content: flex-start; }
    @media (max-width: 480px) {
      .fu-start .fu-role, .fu-role-editor { grid-template-columns: minmax(0, 1fr); }
      .fu-role-actions { justify-content: flex-start; reading-flow: flex-visual; }
      .fu-role-actions > [data-first-use-action="edit-role"] { order: -1; }
      .fu-start .fu-plan-actions { flex-direction: column; }
    }
    .fu-onboarding .fu-task-summary {
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
      overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap; line-height: 1.45;
    }
    .fu-onboarding button:disabled { opacity: .65; cursor: default; }
    @media (max-width: 480px) {
      .fu-task .fu-suggestion { display: grid; grid-template-columns: minmax(30px, 28%) minmax(0, 1fr); align-items: center; }
      .fu-art { min-height: 44px; }
      .fu-art .fu-icon { width: 24px; height: 24px; }
    }
    @media (max-width: 240px) {
      .fu-task-hero img { display: none; }
      .fu-onboarding .fu-step { flex-direction: column; gap: 3px; min-width: 0; }
      .fu-onboarding .fu-step-name { position: static; width: auto; height: auto; clip-path: none; font-size: 11px; }
      .fu-onboarding .fu-steps li { flex: 1; justify-content: center; }
      .fu-onboarding .fu-steps li::after { display: none; }
      .fu-onboarding .fu-connect-group, .fu-onboarding .fu-connect-group .fu-row { align-items: stretch; flex-direction: column; }
    }
    .fu-notice { margin: 0 0 6px; padding: 6px 8px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; font-size: 12px; }
    .fu-notice .fu-quote { color: var(--vscode-descriptionForeground); overflow-wrap: anywhere; }
    ${container === 'workbench' ? TASK_HISTORY_STYLE : ''}
#awaySummaryCard { margin: 8px 8px 0; padding: 10px 12px; flex: 0 1 auto; min-height: 0; max-height: 45vh; overflow: auto;
  background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
#awaySummaryCard h2 { font-size: 1.1em; margin: 0; }
#awaySummaryCard h3 { font-size: 1em; margin: 8px 0 3px; }
#awaySummaryCard p, #awaySummaryCard ul { margin: 4px 0; }
#awaySummaryCard ul { padding-inline-start: 18px; }
#awaySummaryCard li { overflow-wrap: anywhere; margin-block: 3px; }
#awaySummaryCard li span { color: var(--vscode-descriptionForeground); }
#awaySummaryCard button { margin-inline-start: 8px; margin-block: 2px; }
#awaySummaryCard summary { cursor: pointer; }
</style>
</head>
<body class="container-${container}">
  <div id="announcement-polite" class="live-announcer" aria-live="polite" aria-atomic="true"></div>
  <div id="announcement-assertive" class="live-announcer" aria-live="assertive" aria-atomic="true"></div>
  <div class="chat-header">
  <div class="topbar">
    <label for="agent">Agent</label>
    <select id="agent" aria-label="Agent">${options}</select>
    <div class="mode-toggle" role="group" aria-label="Chat mode">
      <button id="planMode" type="button" class="plan" title="Reads and proposes. Changes nothing.">Plan</button>
      <button id="actMode" type="button" class="act" title="Can edit files and run commands.">Act</button>
    </div>
  </div>
  <div class="session-summary" id="sessionSummary" hidden>
    <span class="session-facts" id="sessionFacts"></span>
    <span class="codex-danger" id="codexSessionWarning" hidden>Full access: no sandbox or approval prompts</span>
    <span class="session-actions-row">
      ${container === 'workbench' ? contextMeter : ''}
      <button id="sessionMenuTrigger" type="button" class="icon-btn" aria-label="Session actions" aria-haspopup="menu" aria-expanded="false" aria-controls="sessionMenu">…</button>
      <span id="sessionMenu" class="session-menu" role="menu" aria-label="Session actions" hidden>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.archiveChat"><span class="menu-glyph" aria-hidden="true">🗄️</span>Archive Chat</button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.clearChat"><span class="menu-glyph" aria-hidden="true">🧹</span>Clear Chat</button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.newModelConversation" aria-label="New Model Conversation (keep chat)" aria-describedby="newModelConversationHelp">New Model Conversation (keep chat)<span class="session-item-desc" id="newModelConversationHelp">Agent forgets; your chat stays.</span></button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.toggleChatCompact" aria-label="Compress Chat View" aria-describedby="compressChatViewHelp"><span class="menu-glyph" aria-hidden="true">⇕</span>Compress Chat View<span class="session-item-desc" id="compressChatViewHelp">Denser display. Chat unchanged.</span></button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.exportChat"><span class="menu-glyph" aria-hidden="true">💾</span>Export Chat</button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.importChat"><span class="menu-glyph" aria-hidden="true">📂</span>Import Chat</button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.taskHistory"><span class="menu-glyph" aria-hidden="true">🗂️</span>Task history</button>
        <button type="button" role="menuitem" tabindex="-1" data-chat-command="unode.viewArchivedChats"><span class="menu-glyph" aria-hidden="true">🕘</span>View Archived Chats</button>
      </span>
    </span>
  </div>
  </div>
  <details class="plan" id="plan" open hidden>
    <summary><span>Plan</span><span class="plan-count" id="planCount"></span></summary>
    <ul id="planList"></ul>
  </details>
  <div class="handoff-status" id="handoffStatus" hidden><span id="handoffText" role="status"></span> <button id="reviewHandoff" type="button">Review conversation context</button></div>
  <section id="firstUseReady" class="fu-ready" aria-label="First task started" hidden></section>
  <section id="awaySummaryCard" aria-label="While you were away" hidden></section>
  <div id="transcript" tabindex="-1">
    <div class="pm-live" id="pmLive" hidden><div id="pmLiveLines" role="status" aria-live="polite"></div><div id="pmLiveQuiet" role="status" aria-live="polite" hidden></div></div>
  </div>
  <div class="latest-position">
    <button id="backToLatest" type="button" class="fu-button fu-secondary" aria-controls="transcript" hidden>Back to latest</button>
  </div>
  <div id="approvals" class="approvals" hidden></div>
  <div class="composer-statuses" id="firstUseComposerStatuses"></div>
  <div class="composer-dock" id="composerDock">
   <div class="composer-shell" id="composerShell">
  <div class="attach-status" id="attachmentStatus" hidden></div>
  <div class="attach-warning" id="attachmentWarning" role="status" aria-live="polite" hidden></div>
  <div class="composer-statuses" id="composerStatuses">
    <div class="send-status" id="sendStatus" role="status" aria-live="polite" hidden></div>
    <div class="draft-status" id="draftStatus" role="status" aria-live="polite" hidden></div>
    <div class="credential-repair" id="credentialRepair" hidden>
      <span id="credentialRepairText"></span>
      <button type="button" id="credentialRepairAction" class="fu-button">Open Settings</button>
    </div>
    <div class="credential-repair" id="voiceKeyRepair" hidden>
      <span id="voiceKeyRepairText" role="status"></span>
      <button id="voiceKeySettings" type="button" class="fu-button" title="Open this provider to save a key.">Open Settings</button>
    </div>
  </div>
  <div class="fu-notice" id="firstUseNotice" role="status" aria-live="polite" hidden></div>
  <div id="managedPolicyStatus" role="status" aria-live="polite" hidden></div>
  <div class="attachment-chips" id="attachmentChips" hidden></div>
  <label id="firstUseOwnLabel" for="input" hidden>Your own task</label>
  <div class="composer" id="composer">
    <textarea id="input" placeholder="Message the selected agent" aria-describedby="replySuggestionText"></textarea>
    <div id="voiceDraftPreview" aria-hidden="true" hidden><span id="voiceDraftBefore"></span><span id="voiceDraftWords"></span><span id="voiceDraftAfter"></span></div>
    <span id="replySuggestionText" class="reply-suggestion-status" role="status" aria-live="polite"></span>
    <button type="button" id="replySuggestionAccept" class="reply-suggestion-accept" aria-label="Accept suggested reply (Tab)" hidden>Tab to accept</button>
  </div>
  <div class="voice-accessible">
    <div id="voiceDescription"></div>
    <span id="voiceSetupDescription"></span>
    <span id="voiceStatus" role="status" aria-live="polite"></span>
    <span id="voiceElapsed"></span>
    <div id="voicePreview" role="status" aria-live="polite" hidden></div>
  </div>
  <div class="approval-bar">
    <span class="appr-bar-label" title="What agents may do without asking. Eligible prompts also appear here in the panel." aria-label="Agent permissions">⚙</span>
    <span id="autonomyControl" class="autonomy-control">
      <button id="autonomyButton" type="button" class="autonomy-button" aria-haspopup="menu" aria-expanded="false" aria-controls="autonomyMenu" aria-label="Autonomy for selected agent" title="What the agent may do without asking." disabled>Autonomy</button>
      <span id="autonomyMenu" class="autonomy-menu" role="menu" aria-label="Autonomy for selected agent" hidden></span>
    </span>
    <label id="commandApprovalControl" hidden><span class="appr-word">Commands</span>
      <select id="cmdApproval" aria-label="Command approval">
        <option value="none">Disabled</option>
        <option value="ask">Ask each</option>
        <option value="allowlist">Allowlist</option>
        <option value="all">Automatic</option>
      </select>
    </label>
    <label id="writeApprovalControl" hidden><span class="appr-word">Writes</span>
      <select id="writeApproval" aria-label="Write approval">
        <option value="none">Auto (checkpointed)</option>
        <option value="ask">Ask each</option>
      </select>
    </label>
    <label id="codexPermissionControl" hidden><span class="appr-word">Permissions</span>
      <select id="codexPermissions" aria-label="Codex permissions" title="Codex permissions follow Plan/Act mode" disabled>
        <option value="read-only">Read only</option>
        <option value="ask-for-approval">Ask for approval</option>
        <option value="approve-for-me">Approve for me</option>
        <option value="full-access">Full access (unsafe)</option>
      </select>
    </label>
    <span class="codex-danger" id="codexComposerWarning" hidden>Full access: unsandboxed, network on, no prompts or checkpoints</span>
    <span class="steer-hint" id="steerHint" hidden>${esc('Agent is working — your message will steer it. Use Stop to cancel.')}</span>
    <div class="composer-actions">
      <button class="ctx-compact is-gone" id="ctxCompact" type="button" data-ring="unknown" title="Compact this conversation now" aria-label="Compact this conversation now">
        <svg class="ctx-ring" viewBox="0 0 30 30" aria-hidden="true" focusable="false">
          <circle class="ctx-ring-track" cx="15" cy="15" r="12.5"></circle>
          <circle class="ctx-ring-fill" id="ctxRingFill" cx="15" cy="15" r="12.5" pathLength="100" stroke-dasharray="0 100"></circle>
        </svg>
        <span class="ctx-ring-glyph" id="ctxRingGlyph">⤓</span>
      </button>
      <button class="attach" id="attach" type="button" title="Attach image, text, PDF, or Office file" aria-label="Attach image, text, PDF, or Office file">📎</button>
      <button class="voice-icon" id="voiceStart" type="button" data-state="idle" disabled title="Start dictation" aria-label="Start dictation" aria-describedby="voiceSetupDescription voiceDescription voiceStatus voiceElapsed">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/></svg>
      </button>
      <input id="fileInput" type="file" multiple hidden>
      <button class="send" id="send" title="Send" aria-label="Send">&#8593;</button>
      <button class="stop" id="stop" hidden title="Stop the running agent" aria-label="Stop the running agent">&#9632;</button>
    </div>
  </div>
   </div>
  </div>

  <aside class="inspector" id="inspector" aria-label="Edit history">
    <div class="inspector-head">
      <div class="inspector-title"><span>Edit history</span><span id="inspectorAgent"></span></div>
      <button id="inspectorClose" type="button" class="inspector-close" title="Close edit history" aria-label="Close edit history">×</button>
    </div>
    <div id="inspectorFiles"></div>
  </aside>

  ${container === 'workbench' ? taskHistoryMarkup() : ''}
  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    const APPROVAL_DOCK_HYSTERESIS_PX = ${APPROVAL_DOCK_HYSTERESIS_PX};
    const shouldInlineApprovalDock = ${shouldInlineApprovalDock.toString()};
    const formatLocalInstant = ${formatLocalInstant.toString()};
    const describeNativeSubagent = ${describeNativeSubagent.toString()};
    (${observeSurfaceInteraction.toString()})(() => {
      vscode.postMessage({ command: 'surfaceInteraction' });
      (${observeDisplayedClock.toString()})(facts => vscode.postMessage({ command: 'clockReport', ...facts }));
    });
    // Generated from the same declared host→webview union that types every host send site.
    const declaredHostCommands = new Set(${jsonForScript(CHAT_WEBVIEW_OUTBOUND_COMMANDS)});
    const savedUiState = typeof vscode.getState === 'function' ? (vscode.getState() || {}) : {};
    const initialState = JSON.parse('${initialJson}');
    const initialProjection = JSON.parse('${initialProjectionJson}');
    const projectionRowId = (${transcriptRowId.toString()});
    const projectionReducer = (${createTranscriptReducer.toString()})(initialProjection.page, projectionRowId);
    projectionReducer.apply(initialProjection);
    function projectedRows() { return projectionReducer.current().orderedItems.map(item => item.row); }
    const initialApprovalFocusId = JSON.parse('${initialApprovalFocusId}');
    // The two actions of a request limit card, in the host's order and words.
    const requestLimitActions = JSON.parse('${jsonForScript(REQUEST_LIMIT_ACTIONS)}');
    const agentSelect = document.getElementById('agent');
    const transcript = document.getElementById('transcript');
    const awaySummaryCard = document.getElementById('awaySummaryCard');
    const awayEnabled = ${!!this.deps.away};
    const paintAwayCard = (${renderAwayCard.toString()});
    let awayReceipt = 0;
    let awayCardKey = '';
    function clearAwayCard() {
      awayCardKey = '';
      if (awaySummaryCard && !awaySummaryCard.hidden) paintAwayCard(awaySummaryCard, undefined);
    }
    function reportAwayFocus() {
      if (awayEnabled) vscode.postMessage({ command: 'awayFocus', page: initialProjection.page,
        focused: !document.hidden && document.hasFocus?.() === true });
    }
    function receiveAwaySummary(message) {
      if (!awaySummaryCard || document.hidden || !document.hasFocus() || message.page !== initialProjection.page
        || message.agentId !== state.selectedAgentId || message.transcriptToken !== acceptedProjectionToken
        || message.revision !== projectionReducer.current().revision) return;
      awayReceipt = message.receipt;
      const nextKey = JSON.stringify(message.card || null);
      if (nextKey !== awayCardKey) {
        awayCardKey = nextKey;
        const send = action => vscode.postMessage({ command: 'awayAction', page: initialProjection.page,
          receipt: awayReceipt, action: action.action, index: action.index });
        paintAwayCard(awaySummaryCard, message.card, send, at => formatLocalInstant(at, undefined, SYSTEM_CLOCK_ZONE), document, (id, index) => {
          const req = state.pendingApprovals.find(item => item.id === id && item.kind !== 'request-limit');
          if (!req) return;
          const offered = approvalActions(req).filter(item => item.action === 'once' || item.action === 'deny');
          const original = commandApprovalCard(req, offered, false, false, action => send({ action: action === 'once' ? 'allow' : 'deny', index }));
          original.card.removeAttribute('id');
          original.note?.remove();
          return original.card;
        });
      }
      vscode.postMessage({ command: 'awayApplied', page: initialProjection.page, receipt: awayReceipt });
    }
    const backToLatest = document.getElementById('backToLatest');
    const input = document.getElementById('input');
    const voiceDraftPreview = document.getElementById('voiceDraftPreview');
    voiceDraftPreview.hidden = true;
    const voiceDraftWords = document.getElementById('voiceDraftWords');
    function reportChatVisibility() {
      if (typeof document.hidden === 'boolean') {
        vscode.postMessage({ command: 'chatPageVisibility', page: initialProjection.page, hidden: document.hidden });
      }
    }
    document.addEventListener('visibilitychange', reportChatVisibility);
    const sendButton = document.getElementById('send');
    const firstUseOwnLabel = document.getElementById('firstUseOwnLabel');
    const credentialRepair = document.getElementById('credentialRepair');
    const credentialRepairText = document.getElementById('credentialRepairText');
    const credentialRepairAction = document.getElementById('credentialRepairAction');
    const stopButton = document.getElementById('stop');
    const attachButton = document.getElementById('attach');
    const fileInput = document.getElementById('fileInput');
    const attachmentChips = document.getElementById('attachmentChips');
    const attachmentStatus = document.getElementById('attachmentStatus');
    const attachmentWarning = document.getElementById('attachmentWarning');
    const sendStatus = document.getElementById('sendStatus');
    const pmLive = document.getElementById('pmLive');
    const pmLiveLines = document.getElementById('pmLiveLines');
    const pmLiveQuiet = document.getElementById('pmLiveQuiet');
    const draftStatus = document.getElementById('draftStatus');
    const firstUseNotice = document.getElementById('firstUseNotice');
    const composerDock = document.getElementById('composerDock');
    const composerShell = document.getElementById('composerShell');
    const composerStatuses = document.getElementById('composerStatuses');
    const firstUseComposerStatuses = document.getElementById('firstUseComposerStatuses');
    const firstUseReady = document.getElementById('firstUseReady');
    const composer = document.getElementById('composer');
    const steerHint = document.getElementById('steerHint');
    const ctxCompact = document.getElementById('ctxCompact');
    const ctxMeter = document.getElementById('ctxMeter');
    const ctxRingFill = document.getElementById('ctxRingFill');
    const ctxRingGlyph = document.getElementById('ctxRingGlyph');
    const sessionMenuTrigger = document.getElementById('sessionMenuTrigger');
    const sessionMenu = document.getElementById('sessionMenu');
    const sessionMenuItems = sessionMenu ? Array.from(sessionMenu.querySelectorAll('[role="menuitem"]')) : [];
    // Downward-arrow-to-bar: content driven down into a summary. One character, so it renders identically
    // on every platform — an emoji here would vary in size and baseline between Windows, macOS and Linux.
    const COMPACT_GLYPH = '⤓';
    const COMPACT_BUSY_GLYPH = '⋯';
    // Set the instant the button is pressed and cleared by the next state push. The transcript marker is
    // the real feedback; this only stops a second click landing on a compaction already in flight.
    let compactInFlight = false;
    if (ctxCompact) {
      ctxCompact.addEventListener('click', () => {
        if (compactInFlight || ctxCompact.disabled) { return; }
        compactInFlight = true;
        ctxCompact.disabled = true;
        // The glyph changes rather than the width: a control that resizes mid-press moves everything
        // beside it. The transcript marker is the real feedback; this only marks the button as busy.
        if (ctxRingGlyph) ctxRingGlyph.textContent = COMPACT_BUSY_GLYPH;
        vscode.postMessage({ command: 'compactContext' });
      });
    }
    function setSessionMenuOpen(open, restoreFocus) {
      if (!sessionMenu || !sessionMenuTrigger) return;
      sessionMenu.hidden = !open;
      sessionMenuTrigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (restoreFocus) sessionMenuTrigger.focus();
    }

    function focusSessionMenuItem(index) {
      if (!sessionMenuItems.length) return;
      const wrapped = (index + sessionMenuItems.length) % sessionMenuItems.length;
      sessionMenuItems[wrapped].focus();
    }

    sessionMenuTrigger?.addEventListener('click', () => {
      const opening = sessionMenu.hidden;
      setSessionMenuOpen(opening, false);
      if (opening) focusSessionMenuItem(0);
    });
    sessionMenuTrigger?.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      setSessionMenuOpen(true, false);
      focusSessionMenuItem(event.key === 'ArrowDown' ? 0 : sessionMenuItems.length - 1);
    });
    sessionMenu?.addEventListener('keydown', (event) => {
      const current = sessionMenuItems.indexOf(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault();
        setSessionMenuOpen(false, true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        focusSessionMenuItem(current + (event.key === 'ArrowDown' ? 1 : -1));
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        focusSessionMenuItem(event.key === 'Home' ? 0 : sessionMenuItems.length - 1);
      } else if ((event.key === 'Enter' || event.key === ' ') && current >= 0) {
        event.preventDefault();
        sessionMenuItems[current].click();
      } else if (event.key === 'Tab') {
        setSessionMenuOpen(false, false);
      }
    });

    // Menu items name commands; the host still owns the allowlist boundary. Clicking outside closes the
    // menu, while activating an item closes it and returns focus to the trigger.
    document.addEventListener('click', (event) => {
      const button = event.target.closest('button[data-chat-command]');
      if (button) {
        vscode.postMessage({ command: 'chatCommand', target: button.dataset.chatCommand });
        setSessionMenuOpen(false, true);
        return;
      }
      if (sessionMenu && !sessionMenu.hidden && !sessionMenu.contains(event.target) && !sessionMenuTrigger.contains(event.target)) {
        setSessionMenuOpen(false, false);
      }
    });

    const planMode = document.getElementById('planMode');
    const actMode = document.getElementById('actMode');
    const planEl = document.getElementById('plan');
    const planList = document.getElementById('planList');
    const planCount = document.getElementById('planCount');
    const sessionSummary = document.getElementById('sessionSummary');
    const handoffStatus = document.getElementById('handoffStatus');
    const handoffText = document.getElementById('handoffText');
    document.getElementById('reviewHandoff').addEventListener('click', () => vscode.postMessage({ command: 'reviewHandoff' }));
    const sessionFacts = document.getElementById('sessionFacts');
    const codexSessionWarning = document.getElementById('codexSessionWarning');
    const inspectorFiles = document.getElementById('inspectorFiles');
    const inspectorAgentLabel = document.getElementById('inspectorAgent');
    const inspectorClose = document.getElementById('inspectorClose');
    const inspectorRail = document.getElementById('inspector');
    // v0.9.97: the Review changes button that opened the rail, the first place focus returns to when it closes, and
    // whether this page asked the host to close it. Both are used up by the next open-to-closed transition.
    let inspectorOpener = null;
    let inspectorCloseRequested = false;
    const approvalsEl = document.getElementById('approvals');
    const politeAnnouncement = document.getElementById('announcement-polite');
    const assertiveAnnouncement = document.getElementById('announcement-assertive');
    const cmdApprovalSel = document.getElementById('cmdApproval');
    const writeApprovalSel = document.getElementById('writeApproval');
    const commandApprovalControl = document.getElementById('commandApprovalControl');
    const writeApprovalControl = document.getElementById('writeApprovalControl');
    const codexPermissionControl = document.getElementById('codexPermissionControl');
    const codexPermissionsSel = document.getElementById('codexPermissions');
    const codexComposerWarning = document.getElementById('codexComposerWarning');
    const autonomyControl = document.getElementById('autonomyControl');
    const autonomyButton = document.getElementById('autonomyButton');
    const autonomyMenu = document.getElementById('autonomyMenu');
    let autonomyItems = [];
    let autonomyMenuSig = '';
    if (autonomyMenu) autonomyMenu.hidden = true;
    function setAutonomyMenuOpen(open, restoreFocus) {
      if (!autonomyMenu || !autonomyButton) return;
      if (open && typeof autonomyButton.getBoundingClientRect === 'function') {
        const rect = autonomyButton.getBoundingClientRect();
        const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        const anchorTop = Math.max(8, Math.min(rect.top, viewportHeight - 8));
        const anchorBottom = Math.max(8, Math.min(rect.bottom, viewportHeight - 8));
        const above = Math.max(0, anchorTop - 8); const below = Math.max(0, viewportHeight - anchorBottom - 8);
        const down = below > above;
        const width = Math.max(0, Math.min(360, viewportWidth - 16));
        autonomyMenu.style.position = 'fixed';
        autonomyMenu.style.width = width + 'px';
        autonomyMenu.style.left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8)) + 'px';
        autonomyMenu.style.maxHeight = Math.floor(down ? below : above) + 'px';
        autonomyMenu.style.top = down ? Math.ceil(anchorBottom + 4) + 'px' : 'auto';
        autonomyMenu.style.bottom = down ? 'auto' : Math.ceil(viewportHeight - anchorTop + 4) + 'px';
      }
      autonomyMenu.hidden = !open;
      autonomyButton.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (restoreFocus) autonomyButton.focus();
    }
    function focusAutonomyItem(index) {
      if (!autonomyItems.length) return;
      autonomyItems[(index + autonomyItems.length) % autonomyItems.length].focus();
    }
    function chooseAutonomy(mode) {
      if (mode === 'approval-reviewer') {
        setAutonomyMenuOpen(false, true);
        vscode.postMessage({ command: 'pickApprovalReviewer', page: initialProjection.page });
        return;
      }
      const agentId = state.selectedAgentId;
      setAutonomyMenuOpen(false, true);
      if (!agentId || !['workspace', 'review', 'full-access'].includes(mode)) return;
      vscode.postMessage({ command: 'setAutonomy', agentId, choice: mode });
    }
    // The host sends the selected position and every item's explanation. A declined or failed choice comes back
    // as the unchanged state, which this redraws.
    function renderAutonomyMenu(selected) {
      if (!autonomyButton || !autonomyMenu) return;
      const menu = selected && selected.autonomyMenu;
      const items = menu && Array.isArray(menu.items) ? menu.items : [];
      const current = items.find((item) => item.mode === menu.selected);
      autonomyButton.disabled = !current;
      autonomyButton.textContent = current ? current.label : 'Autonomy';
      autonomyButton.setAttribute('aria-label', current ? 'Autonomy: ' + current.label : 'Autonomy for selected agent');
      if (!current) {
        autonomyItems = [];
        autonomyMenuSig = '';
        autonomyMenu.replaceChildren();
        setAutonomyMenuOpen(false, false);
        return;
      }
      const sig = selected.id + '|' + JSON.stringify(menu);
      if (sig === autonomyMenuSig) return;
      autonomyMenuSig = sig;
      const focused = autonomyItems.indexOf(document.activeElement) >= 0 ? document.activeElement.dataset.mode : undefined;
      autonomyItems = items.map((item) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.tabIndex = -1;
        button.dataset.mode = item.mode;
        button.setAttribute('role', 'menuitemradio');
        button.setAttribute('aria-checked', item.mode === menu.selected ? 'true' : 'false');
        button.setAttribute('aria-label', item.label);
        if (item.refused) button.setAttribute('aria-disabled', 'true');
        const label = document.createElement('span');
        label.className = 'autonomy-item-label';
        label.textContent = item.label;
        const description = document.createElement('span');
        description.className = 'autonomy-item-desc';
        description.id = 'autonomyDesc-' + item.mode;
        description.textContent = item.description;
        button.setAttribute('aria-describedby', description.id);
        button.append(label, description);
        if (item === current && menu.limits?.length) {
          const summary = document.createElement('span');
          summary.className = 'autonomy-item-limits';
          summary.id = 'autonomyLimits-' + item.mode;
          summary.textContent = 'Limited by: ' + menu.limits.map((limit) => limit.name).join(', ') + '. ';
          const icon = document.createElement('span');
          icon.setAttribute('aria-hidden', 'true');
          icon.textContent = 'ⓘ';
          summary.append(icon);
          const details = document.createElement('span');
          details.className = 'autonomy-limit-details';
          details.id = 'autonomyLimitDetails-' + item.mode;
          details.textContent = [...menu.limits.map((limit) => limit.detail), 'Full details: Security.'].join('\\n');
          button.setAttribute('aria-describedby', [description.id, summary.id, details.id].join(' '));
          button.append(summary, details);
        }
        // Keep focus on mouse press so hiding details cannot move the menu before the click lands.
        button.addEventListener('mousedown', (event) => event.preventDefault());
        button.addEventListener('click', () => { if (!item.refused) chooseAutonomy(item.mode); });
        return button;
      });
      const reviewer = document.createElement('button');
      reviewer.type = 'button';
      reviewer.tabIndex = -1;
      reviewer.dataset.mode = 'approval-reviewer';
      reviewer.setAttribute('role', 'menuitem');
      reviewer.textContent = 'AI that checks commands';
      reviewer.addEventListener('mousedown', (event) => event.preventDefault());
      reviewer.addEventListener('click', () => chooseAutonomy('approval-reviewer'));
      autonomyItems.push(reviewer);
      autonomyMenu.replaceChildren(...autonomyItems);
      if (!autonomyMenu.hidden && focused) focusAutonomyItem(autonomyItems.findIndex((button) => button.dataset.mode === focused));
    }
    // v0.9.99: no limit on how many files one message carries, or on their size. Each file goes to the host in pieces
    // as soon as it is added, the next pieces only as the host keeps up; the host keeps it on disk and Send names it.
    const ATTACHMENT_CHUNK_BYTES = ${ATTACHMENT_CHUNK_BYTES};
    const ATTACHMENT_CHUNKS_IN_FLIGHT = ${ATTACHMENT_CHUNKS_IN_FLIGHT};
    let attachmentUploadSequence = 0;
    const attachmentUploads = new Map();
    let reductionQueue = Promise.resolve();
    // v0.9.99: a Send that waits for its files keeps what was sent at the click: recipient, text, mode, files and draft.
    let waitingSend;
    // v0.9.99: the last Stop generation of this host the page has seen; each Send carries the one seen at its click.
    let stopSeen = 0;
    let pendingAttachments = [];
    let pendingSend;
    let sendRequestSequence = 0;
    // F7-13 (v0.9.88): the host answers every send synchronously. If no answer comes (the extension host
    // restarted under this view), the composer is given back with the draft instead of staying on "Sending…".
    const SEND_ACK_TIMEOUT_MS = 10000;
    const SEND_UNCONFIRMED_NOTICE = 'UnodeAi did not confirm this message. Your draft was kept. If it does not '
      + 'appear above, send it again. If this keeps happening, reload the window.';
    let unconfirmedSend;
    let knownHostInstanceId;
    // v0.9.88 attention signal: a short, quiet two-note chime synthesized with Web Audio when a prompt starts
    // waiting on the user. No audio file ships and the Content Security Policy stays default-src 'none'. An id is
    // played at most once, so a re-delivered message never chimes twice.
    let attentionAudio;
    const playedAttentionIds = [];
    async function playAttention(id) {
      if (typeof id !== 'string' || playedAttentionIds.includes(id)) return;
      playedAttentionIds.push(id);
      if (playedAttentionIds.length > 32) playedAttentionIds.shift();
      let audioState = 'unavailable';
      let started = false;
      try {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (AudioContextClass) {
          attentionAudio = attentionAudio || new AudioContextClass();
          if (attentionAudio.state === 'suspended' && typeof attentionAudio.resume === 'function') {
            // Without a user activation Chromium can leave resume() pending for ever; never let that hang the receipt.
            try {
              await Promise.race([attentionAudio.resume(), new Promise((resolve) => setTimeout(resolve, 500))]);
            } catch { /* reported below as suspended */ }
          }
          audioState = attentionAudio.state;
          if (audioState === 'running') {
            const now = attentionAudio.currentTime;
            [[880, 0], [1320, 0.14]].forEach(([frequency, offset]) => {
              const oscillator = attentionAudio.createOscillator();
              const gain = attentionAudio.createGain();
              oscillator.type = 'sine';
              oscillator.frequency.value = frequency;
              gain.gain.setValueAtTime(0.0001, now + offset);
              gain.gain.exponentialRampToValueAtTime(0.12, now + offset + 0.02);
              gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.16);
              oscillator.connect(gain);
              gain.connect(attentionAudio.destination);
              oscillator.start(now + offset);
              oscillator.stop(now + offset + 0.18);
            });
            started = true;
          }
        }
      } catch {
        audioState = 'error';
      }
      vscode.postMessage({ command: 'attentionResult', id, audioState, started });
    }
    // The editor may refuse to start audio outside a user gesture (the v0.9.88 probe). Start it during the first
    // key or pointer press in this view instead: a running AudioContext stays running, so one interaction is
    // enough for every later chime, whichever autoplay rule applies. Nothing starts while the setting is off.
    function primeAttentionAudio() {
      if (!state || state.attentionSound !== true) return;
      try {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;
        attentionAudio = attentionAudio || new AudioContextClass();
        if (attentionAudio.state === 'suspended' && typeof attentionAudio.resume === 'function') {
          attentionAudio.resume().catch(() => {});
        }
      } catch { /* a sound that cannot start never affects the chat */ }
    }
    window.addEventListener('pointerdown', primeAttentionAudio, true);
    window.addEventListener('keydown', primeAttentionAudio, true);
    let state = { ...initialState, ...initialProjection.snapshot.dock, ...initialProjection.snapshot.liveness };
    // v0.9.97: Edit history closes from its own button or Escape. The host closes it (the shown state, the saved state
    // and the title-bar context together) and its state push removes rail-open. The page only asks, and records that
    // it asked: focus moves in finishInspectorClose, once that push has closed the rail and the transcript is rendered.
    function requestInspectorClose() {
      inspectorCloseRequested = true;
      vscode.postMessage({ command: 'closeInspector' });
    }
    function inspectorFocusTarget(opener) {
      const shown = (element) => !!element && element.isConnected && element.getClientRects().length > 0;
      if (shown(opener)) return opener;
      if (shown(sessionMenuTrigger)) return sessionMenuTrigger;
      return input;
    }
    // Resolve focus after the closed state has rendered, when the opener may have changed or disappeared.
    // The page must have requested the close and still hold focus where the close can act on it.
    function finishInspectorClose() {
      const opener = inspectorOpener;
      const requested = inspectorCloseRequested;
      inspectorOpener = null;
      inspectorCloseRequested = false;
      if (!requested || !document.hasFocus()) return;
      const active = document.activeElement;
      const untaken = !active || active === document.body || (!!inspectorRail && inspectorRail.contains(active));
      if (!untaken) return;
      const target = inspectorFocusTarget(opener);
      if (target) target.focus();
    }
    inspectorClose?.addEventListener('click', requestInspectorClose);
    if (document.body.classList.contains('container-workbench')) {
      window.addEventListener('keydown', (event) => {
        // Escape a control already used (the session menu closing) does not also close the rail.
        if (event.key === 'Escape' && !event.defaultPrevented && state.inspectorOpen === true) {
          event.preventDefault();
          requestInspectorClose();
        }
      });
    }
    const MAX_AGENT_DRAFTS = 20;
    const MAX_TOOL_EXPANSION_AGENTS = 20;
    const MAX_EXPANDED_TOOL_IDS_PER_AGENT = 60;
    let draftRevision = 0;
    let lastComposerInsertionRevision = 0;
    // v0.9.96: the Workbench's unsent text also goes to a saved copy in the host, so its composer can be rebuilt
    // when VS Code keeps this tab after the extension host restarted. This page's own state stays the first copy.
    // Null in the sidebar, which VS Code reconnects itself, and when the host keeps no copy.
    const draftSurface = JSON.parse('${initialDraftSurface}');
    const DRAFT_BACKUP_DELAY_MS = 750;
    // Typing without a pause still sends a copy this often, so the copy lags the page by about this much at most.
    const DRAFT_BACKUP_MAX_WAIT_MS = 2000;
    const DRAFT_BACKUP_SLOW_MS = 2000;
    const draftBackupTimers = {};
    const draftBackupFirstUnsent = {};
    const draftBackupStates = {};
    const postedDraftRevisions = {};
    const syncedDraftRevisions = {};
    let draftStatusTimer;
    // Set by pruneDrafts when the selected agent's own draft was dropped, so the composer stops showing it.
    let droppedSelectedDraft = false;
    let draftRecoveryNotice = draftSurface && draftSurface.notice ? draftSurface.notice : '';
    // The newest host sequence this page has heard of. A draft made after it was heard is newer than any send it marks.
    let knownDraftSeq = draftCount(savedUiState.draftSeqKnown);
    const draftsByAgent = readSavedDrafts(savedUiState.draftsByAgent);
    // Cached HTML, even with a different page tag or surface, cannot authorize a saved draft.
    // Keep the original VS Code state untouched until a full live snapshot binds the composer.
    let awaitingDraftState = !!savedUiState.draftsByAgent && typeof savedUiState.draftsByAgent === 'object' &&
      !Array.isArray(savedUiState.draftsByAgent) && Object.keys(savedUiState.draftsByAgent).length > 0;
    let mountedDraft;
    let syncedInitialDrafts = false;
    let requestedPendingDraftSnapshot = false;
    const expandedToolIdsByAgent = readSavedToolExpansion(savedUiState.expandedToolIdsByAgent);
    // A legacy unkeyed draft has no member identity. Keep it unassigned rather than guessing.
    // A new Workbench page has no state of its own; it starts from the host's saved copy, and says so.
    if (draftSurface && Object.keys(draftsByAgent).length === 0 && Array.isArray(draftSurface.seed)) {
      for (const seeded of draftSurface.seed) {
        if (!seeded || typeof seeded.agentId !== 'string' || typeof seeded.text !== 'string' || !seeded.text) continue;
        draftRevision = Math.max(Date.now(), draftRevision + 1);
        draftsByAgent[seeded.agentId] = { text: seeded.text, editedAt: draftRevision, epoch: draftCount(seeded.epoch), basis: draftCount(seeded.basis) };
        knownDraftSeq = Math.max(knownDraftSeq, draftCount(seeded.basis));
      }
    }
    // Keep the card that was brought into view stable across a layout change. The dock's height is
    // measured separately, but scroll-margin only affects a scroll operation; resizing otherwise leaves
    // the previous scroll position in place and can move this card underneath the fixed dock.
    let approvalReservationId = initialApprovalFocusId || '';
    // A restored/revealed container sees the current host state, not a new event. Seed before first
    // render so it never reads a backlog just because it was reopened.
    let lastAnnouncementSeq = announcementSeq(initialState.announcement);
    awaitingDraftState = awaitingDraftState || Object.keys(draftsByAgent).length > 0;
    if (!awaitingDraftState) restoreDraftForAgent(initialState.selectedAgentId);
    const reducedMotionQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

    function announcementSeq(announcement) {
      const seq = Number(announcement && announcement.seq);
      return Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : 0;
    }

    function readSavedDrafts(raw) {
      const result = {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
      for (const [agentId, draft] of Object.entries(raw)) {
        if (!agentId || !draft || typeof draft !== 'object') continue;
        const text = typeof draft.text === 'string' ? draft.text : '';
        if (text) {
          result[agentId] = { text, editedAt: draftCount(draft.editedAt), epoch: draftCount(draft.epoch), basis: draftCount(draft.basis) };
          draftRevision = Math.max(draftRevision, result[agentId].editedAt);
          knownDraftSeq = Math.max(knownDraftSeq, result[agentId].basis);
        }
      }
      return result;
    }

    function draftCount(value) {
      const number = Math.floor(Number(value));
      return Number.isSafeInteger(number) && number > 0 ? number : 0;
    }

    function draftEpoch(agentId) {
      return draftCount(state.draftEpochs && state.draftEpochs[agentId]);
    }

    function readSavedToolExpansion(raw) {
      const result = {};
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
      for (const [agentId, value] of Object.entries(raw).slice(-MAX_TOOL_EXPANSION_AGENTS)) {
        if (!agentId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
        const cards = Array.isArray(value.cards)
          ? Array.from(new Set(value.cards.filter((id) => typeof id === 'string' && id.length <= 240))).slice(-MAX_EXPANDED_TOOL_IDS_PER_AGENT)
          : [];
        const groups = Array.isArray(value.groups)
          ? Array.from(new Set(value.groups.filter((id) => typeof id === 'string' && id.length <= 240))).slice(-MAX_EXPANDED_TOOL_IDS_PER_AGENT)
          : [];
        if (cards.length || groups.length) result[agentId] = { cards, groups };
      }
      return result;
    }

    function toolIds(item) {
      if (item && item.kind === 'toolGroup') {
        return (item.tools || []).map((tool) => tool && tool.id).filter(Boolean);
      }
      return item && item.id ? [item.id] : [];
    }

    function toolExpansion(agentId = state.selectedAgentId) {
      return expandedToolIdsByAgent[agentId] || { cards: [], groups: [] };
    }

    function isToolExpanded(item) {
      const stored = toolExpansion();
      const ids = toolIds(item);
      return item && item.kind === 'toolGroup'
        ? ids.some((id) => stored.cards.includes(id) || stored.groups.includes(id))
        : ids.some((id) => stored.cards.includes(id));
    }

    function setToolExpanded(item, open) {
      const agentId = state.selectedAgentId;
      const ids = toolIds(item);
      if (!agentId || ids.length === 0) return;
      const previous = toolExpansion(agentId);
      let cards = previous.cards.filter((id) => !ids.includes(id));
      let groups = previous.groups.filter((id) => !ids.includes(id));
      if (open) {
        if (item && item.kind === 'toolGroup') groups.push(ids[0]);
        else cards.push(ids[0]);
      }
      cards = cards.slice(-MAX_EXPANDED_TOOL_IDS_PER_AGENT);
      groups = groups.slice(-MAX_EXPANDED_TOOL_IDS_PER_AGENT);
      if (cards.length || groups.length) expandedToolIdsByAgent[agentId] = { cards, groups };
      else delete expandedToolIdsByAgent[agentId];
      persistUiSnapshot();
    }

    function bindableRoster(shell) {
      return !!shell && ((shell.rosterReady === true && shell.rosterFailed === false) ||
        (shell.rosterReady === false && shell.rosterFailed === true)) &&
        (shell.draftCopy === 'available' || shell.draftCopy === 'unavailable') &&
        Array.isArray(shell.agents) && shell.draftEpochs && typeof shell.draftEpochs === 'object' &&
        !Array.isArray(shell.draftEpochs) && typeof shell.selectedAgentId === 'string' &&
        Array.isArray(shell.draftAdopts) && shell.draftAdopts.every(id => typeof id === 'string') &&
        new Set(shell.agents.map(agent => agent && agent.id)).size === shell.agents.length &&
        shell.agents.every(agent => agent && typeof agent.id === 'string' && agent.id) &&
        (!shell.selectedAgentId || shell.agents.some(agent => agent.id === shell.selectedAgentId)) &&
        // A refused roster knows no incarnations; a folderless roster has none. Neither guesses an epoch.
        (shell.rosterFailed || shell.draftCopy === 'unavailable'
          ? Object.keys(shell.draftEpochs).length === 0 && shell.draftAdopts.length === 0
          : shell.agents.every(agent => Object.prototype.hasOwnProperty.call(shell.draftEpochs, agent.id) &&
            Number.isSafeInteger(shell.draftEpochs[agent.id]) && shell.draftEpochs[agent.id] > 0));
    }

    function pruneDrafts() {
      if (awaitingDraftState) return false;
      const rosterKnown = state.rosterReady === true && bindableRoster(state);
      let changed = false;
      // Only the authoritative roster can say which members and incarnations are gone.
      const live = new Set(state.agents.map((agent) => agent.id));
      const adopts = new Set(Array.isArray(state.draftAdopts) ? state.draftAdopts : []);
      for (const agentId of Object.keys(draftsByAgent)) {
        const entry = draftsByAgent[agentId];
        const current = draftEpoch(agentId);
        let drop = !entry.text;
        if (!drop && rosterKnown) {
          if (!live.has(agentId)) {
            drop = true;
          } else if (current && entry.epoch !== current) {
            // A draft made for an earlier agent of the same id goes like a removed agent's. Text saved before
            // incarnations existed is taken over only by an agent that was already there when they began.
            if (entry.epoch === 0 && adopts.has(agentId)) {
              entry.epoch = current;
              changed = true;
            } else {
              drop = true;
            }
          }
        }
        if (drop) {
          if (agentId === state.selectedAgentId) droppedSelectedDraft = true;
          delete draftsByAgent[agentId];
          changed = true;
        }
      }
      const retained = Object.entries(draftsByAgent)
        .sort(([, a], [, b]) => a.editedAt - b.editedAt || a.text.localeCompare(b.text));
      while (retained.length > MAX_AGENT_DRAFTS) {
        const [agentId] = retained.shift();
        delete draftsByAgent[agentId];
        changed = true;
      }
      return changed;
    }

    function restoreDraftForAgent(agentId) {
      if (awaitingDraftState) return;
      mountedDraft = { agentId, epoch: draftEpoch(agentId), revision: draftsByAgent[agentId]?.editedAt || 0 };
      input.value = agentId && draftsByAgent[agentId] ? draftsByAgent[agentId].text : '';
    }

    // v0.9.102 (the PM live strip): what the selected PM's team is doing now. Minutes are counted here from each task's
    // dispatch time, so the host sends nothing just because a minute passed.
    // v0.9.103 (slice 3 §4.4): #pmLive is a plain wrapper. #pmLiveLines holds every line but the silent-teammate one and
    // is rebuilt on each render, as before; #pmLiveQuiet is its sibling, so no rebuild of the lines re-presents it.
    const pmReminderExpanded = new Set();
    let pmReminderAgent;
    let pmReminderFocus = new Map();
    function renderPmLive() {
      if (!pmLive || !pmLiveLines) return;
      const heightBefore = transcript.scrollHeight;
      const follow = pmLive.parentNode === transcript && shouldAutoScroll(isNearBottom());
      const agentId = state.selectedAgentId;
      const focused = pmReminderAgent === agentId
        ? document.activeElement?.dataset?.pmReminderFocus : undefined;
      pmReminderAgent = agentId;
      pmReminderFocus = new Map();
      const strip = state.pmLive;
      const all = strip && Array.isArray(strip.lines) ? strip.lines : [];
      if (!all.some(line => line?.kind === 'reminder-group')) pmReminderExpanded.delete(agentId);
      const lines = all.filter((line) => line && line.kind !== 'quiet'
        && (state.pmTaskActionsEnabled || line.kind !== 'more' || !line.showTasks));
      const quiet = renderPmQuiet(all.find((line) => line && line.kind === 'quiet'));
      const quietRef = pmQuietShown.length === 1 ? pmQuietShown[0].taskControl?.action?.ref : undefined;
      const grouped = state.pmTaskActionsEnabled && !lines.some((line) => line.kind === 'more')
        ? lines.find((line) => line.showTasks) : undefined;
      pmLiveLines.replaceChildren(...lines.map((line) => renderPmLiveLine(line, line === grouped, quietRef, strip.dismissKeys?.[all.indexOf(line)])));
      if (focused) (pmReminderFocus.get(focused) ?? pmReminderFocus.get('details'))?.focus({ preventScroll: true });
      const hidden = lines.length === 0 && !quiet;
      if (pmLive.hidden !== hidden) pmLive.hidden = hidden;
      if (follow && transcript.scrollHeight !== heightBefore) pinTranscriptToBottom('auto');
      updateBackToLatest();
    }
    // v0.9.102 (the Owner, 2026-11-13): every open item has the button that starts its action. A button fills the
    // message box or runs a host command; nothing is sent, and no turn starts, without the person.
    function fillPmPrompt(prompt) {

      input.value = input.value.trimEnd() ? input.value.trimEnd() + '\\n\\n' + prompt : prompt;
      autoGrow();
      persistUiState();
      input.focus();
    }

    // v0.9.103 (slice 3 §4): running teammates whose own turn has shown nothing for DELEGATION_STALLED_AFTER_MS. The host
    // sends each candidate with the time of its last observed activity; the threshold is crossed here, on the strip's own
    // ticker and on each host refresh, so nothing is sent because a minute passed and no timer is added. A clock set back
    // shows nothing until the threshold is crossed again. The line is keyed by its teammates and what each is doing: the
    // same key only moves the minute counts, which assistive tech does not read, in place; a new key replaces the line once.
    const pmQuietAfterMs = ${DELEGATION_STALLED_AFTER_MS};
    let pmQuietKey = '';
    let pmQuietShown = [];
    const pmQuietMinuteNodes = new Map();
    function pmQuietContext(teammate) {
      return teammate.phase === 'provider-wait' ? 'provider-wait' : teammate.phase === 'tool' ? 'tool:' + String(teammate.tool || '') : 'plain';
    }
    function pmQuietDoing(teammate) {
      return teammate.phase === 'provider-wait' ? 'waiting on the model provider'
        : teammate.phase === 'tool' ? 'running ' + (teammate.tool ? String(teammate.tool) : 'a tool') : '';
    }
    function pmQuietMinutes(teammate, now) {
      return Math.floor(Math.max(0, now - Date.parse(String(teammate.quietSince))) / 60000);
    }
    function renderPmQuiet(line) {
      if (!pmLiveQuiet) return false;
      const now = Date.now();
      let silent = (line && Array.isArray(line.teammates) ? line.teammates : []).filter((teammate) => {
        const since = typeof teammate.quietSince === 'string' ? Date.parse(teammate.quietSince) : NaN;
        return Number.isFinite(since) && Math.max(0, now - since) >= pmQuietAfterMs;
      }).sort((a, b) => (String(a.handle) < String(b.handle) ? -1 : String(a.handle) > String(b.handle) ? 1 : 0));
      const dismissKey = state.pmLive?.quietDismissKeys?.[JSON.stringify(silent.map(teammate => teammate.handle))];
      if (state.pmLive?.dismissedQuietKeys?.includes(dismissKey)) silent = [];
      const control = state.pmTaskActionsEnabled && silent.length === 1 ? silent[0].taskControl : undefined;
      const key = JSON.stringify([silent.map((teammate) => [teammate.handle, pmQuietContext(teammate)]), control?.action?.ref, dismissKey]);
      pmQuietShown = silent;
      if (key === pmQuietKey) {
        for (const teammate of silent) {
          const count = pmQuietMinuteNodes.get(String(teammate.handle));
          const label = pmQuietMinutes(teammate, now) + ' min';
          if (count && count.data !== label) count.data = label;
        }
        return silent.length > 0;
      }
      pmQuietKey = key;
      pmQuietMinuteNodes.clear();
      if (!silent.length) {
        pmLiveQuiet.replaceChildren();
        if (!pmLiveQuiet.hidden) pmLiveQuiet.hidden = true;
        return false;
      }
      const row = document.createElement('div');
      row.className = 'pm-live-line';
      row.dataset.kind = 'quiet';
      const said = document.createElement('span');
      said.className = 'pm-live-said';
      said.textContent = 'No activity: ' + silent.map((teammate) => {
        const doing = pmQuietDoing(teammate);
        return String(teammate.agent || 'A teammate') + (doing ? ', ' + doing : '');
      }).join('; ');
      const shown = document.createElement('span');
      shown.setAttribute('aria-hidden', 'true');
      shown.appendChild(document.createTextNode('No activity: '));
      silent.forEach((teammate, index) => {
        const doing = pmQuietDoing(teammate);
        shown.appendChild(document.createTextNode((index ? ', ' : '') + String(teammate.agent || 'A teammate') + ' ('));
        const minutes = document.createElement('span');
        minutes.setAttribute('aria-hidden', 'true');
        const count = document.createTextNode(pmQuietMinutes(teammate, now) + ' min');
        minutes.appendChild(count);
        pmQuietMinuteNodes.set(String(teammate.handle), count);
        shown.appendChild(minutes);
        shown.appendChild(document.createTextNode((doing ? ', ' + doing : '') + ')'));
      });
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Ask the PM';
      button.title = 'Put a message asking the PM to check on these teammates into the message box. Nothing is sent until you press Send, which starts the PM\\'s turn.';
      button.addEventListener('click', () => fillPmPrompt(pmQuietPrompt()));
      row.append(said, shown, button);
      row.appendChild(copyButton(() => mdInline('No activity: ' + pmQuietShown.map(teammate => {
        const doing = pmQuietDoing(teammate);
        return String(teammate.agent || 'A teammate') + ' (' + pmQuietMinutes(teammate, Date.now()) + ' min' + (doing ? ', ' + doing : '') + ')';
      }).join(', ')), 'Copy quiet row'));
      if (control?.action) row.appendChild(pmTaskActionButton(control));
      if (dismissKey) row.appendChild(pmDismissButton(dismissKey));
      if (pmLiveQuiet.hidden) pmLiveQuiet.hidden = false;
      pmLiveQuiet.replaceChildren(row);
      return true;
    }
    function pmQuietPrompt() {
      const now = Date.now();
      return 'Please check whether these teammates are still making progress, and tell me:\\n' + pmQuietShown.map((teammate) => {
        const doing = pmQuietDoing(teammate);
        return '- ' + String(teammate.task || teammate.agent || 'A teammate') + ' (handle ' + String(teammate.handle) + '): '
          + (teammate.phase === 'tool' ? 'no output' : 'no activity') + ' for ' + pmQuietMinutes(teammate, now) + ' min'
          + (doing ? ' (' + doing + ')' : '');
      }).join('\\n');
    }
    function pmTaskActionButton(control) {
      const action = control.action;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.title = action.label === 'Close follow-up'
        ? (control.detail.startsWith('If you close follow-up') ? '' : 'Stop is unverified. ') + 'The PM will no longer continue or report on this task.'
        : 'Cancel this task.';
      button.setAttribute('aria-label', action.label + ': ' + control.label);
      button.addEventListener('click', () => {
        if (button.disabled) return;
        button.disabled = true;
        vscode.postMessage({ command: 'pmTaskAction', ref: action.ref });
      });
      return button;
    }
    function pmDismissButton(noticeKey) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Dismiss';
      button.title = 'Hide this line until its facts change. Nothing is sent or cancelled.';
      const agentId = state.selectedAgentId;
      button.addEventListener('click', () => vscode.postMessage({ command: 'dismissNotice', agentId, noticeKey }));
      return button;
    }
    function rememberPmReminderControl(button, key) {
      button.dataset.pmReminderFocus = key;
      pmReminderFocus.set(key, button);
      return button;
    }
    function renderPmReminderDetails(items) {
      const details = document.createElement('div');
      details.className = 'pm-live-details';
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'pm-live-line';
        const text = document.createElement('span');
        text.textContent = item.label + '. ' + item.detail;
        row.appendChild(text);
        const button = (label, title, click) => {
          const control = document.createElement('button');
          control.type = 'button';
          control.textContent = label;
          control.title = title;
          control.setAttribute('aria-label', label + ': ' + item.label);
          control.addEventListener('click', click);
          row.appendChild(rememberPmReminderControl(control, item.dismissKey + label));
        };
        if (item.savedResult) button('Open result', 'Read the saved task result.', () =>
          vscode.postMessage({ command: 'pmLiveOpenResult', ref: item.dismissKey }));
        button('Ask the PM', 'Draft a message about this task. Press Send to send it.', () => fillPmPrompt(item.prompt));
        if (state.pmTaskActionsEnabled && item.action) {
          row.appendChild(rememberPmReminderControl(pmTaskActionButton(item), item.dismissKey + item.action.label));
        }
        row.appendChild(rememberPmReminderControl(pmDismissButton(item.dismissKey), item.dismissKey + 'Dismiss'));
        details.appendChild(row);
      }
      return details;
    }
    function renderPmLiveLine(line, showTasks, quietRef, dismissKey) {
      const row = document.createElement('div');
      row.className = 'pm-live-line';
      row.dataset.kind = String(line.kind || '');
      const text = document.createElement('span');
      text.textContent = line.kind === 'running' ? formatPmRunning(line.tasks) : String(line.text || '');
      row.appendChild(text);
      const fill = fillPmPrompt;
      const addButton = (label, title, onClick) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.title = title;
        button.addEventListener('click', onClick);
        row.appendChild(button);
        return button;
      };
      const prompt = typeof line.prompt === 'string' && line.prompt ? line.prompt : '';
      if (line.kind === 'reminder-group') {
        const agentId = state.selectedAgentId;
        const expanded = pmReminderExpanded.has(agentId);
        const toggle = addButton(expanded ? 'Hide details' : 'Show details', 'Show or hide the individual tasks.', () => {
          if (expanded) pmReminderExpanded.delete(agentId);
          else pmReminderExpanded.add(agentId);
          renderPmLive();
        });
        toggle.setAttribute('aria-expanded', String(expanded));
        rememberPmReminderControl(toggle, 'details');
        rememberPmReminderControl(addButton('Ask the PM about all', 'Draft one message about these tasks. Press Send to send it.',
          () => fill(prompt)), 'ask-all');
        if (expanded) row.appendChild(renderPmReminderDetails(line.items));
        return row;
      }
      if (line.kind === 'continue' && prompt) {
        addButton(line.button === 'Continue rework' ? 'Continue rework' : 'Continue',
          'Put a message asking the PM to continue into the message box. Nothing is sent until you press Send.', () => fill(prompt));
      }
      const control = state.pmTaskActionsEnabled && line.taskControl?.action?.ref !== quietRef ? line.taskControl : undefined;
      const ask = line.kind === 'reminder' ? prompt : control?.prompt;
      if (ask) {
        const request = line.kind === 'reminder' ? 'inspect this task and settle it' : 'check on this task';
        addButton('Ask the PM', 'Put a message asking the PM to ' + request + ' into the message box. Nothing is sent until you press Send.', () => fill(ask));
      }
      if (control?.action) row.appendChild(pmTaskActionButton(control));
      if (line.kind === 'decision' && line.review) {
        addButton('Review Delivered Work', 'Open UnodeAi: Review Delivered Work to decide.', () => vscode.postMessage({ command: 'pmLiveReview' }));
      }
      if (line.kind === 'more' || showTasks) {
        const groupedTasks = state.pmTaskActionsEnabled && state.pmLive?.taskItems?.length;
        addButton('Show all', groupedTasks ? 'List the individual tasks and their available actions.'
          : 'List every open reminder and update; each reminder has its own Ask the PM.', () => vscode.postMessage({ command: 'pmLiveShowAll' }));
        // v0.9.103 (slice 3 §3): only the reminders; with no reminder hidden there is no message to fill.
        if (line.kind === 'more' && prompt) addButton('Ask the PM about all', 'Put one message about all the reminders into the message box. Nothing is sent until you press Send.', () => fill(prompt));
      }
      if (dismissKey) row.appendChild(pmDismissButton(dismissKey));
      row.appendChild(copyButton(() => mdInline(line.kind === 'running' ? formatPmRunning(line.tasks) : String(line.text || '')), 'Copy PM live row'));
      return row;
    }
    function formatPmRunning(tasks) {
      const shown = (Array.isArray(tasks) ? tasks : []).map((task) => {
        const since = typeof task.since === 'string' ? Date.parse(task.since) : NaN;
        if (task.nativeSubagent) return String(task.agent || 'A teammate') + ': ' + describeNativeSubagent(task.nativeSubagent, Date.now()).slice(0, -1);
        if (!Number.isFinite(since)) return String(task.agent || 'A teammate');
        const minutes = Math.max(0, Math.floor((Date.now() - since) / 60000));
        return String(task.agent || 'A teammate') + ' (' + (minutes < 1 ? 'under 1 min' : minutes + ' min') + ')';
      });
      return 'Running: ' + shown.join(', ') + '.';
    }
    setInterval(() => { if (state && state.pmLive) renderPmLive(); }, 30000);

    function applyComposerInsertion(insertion) {
      if (awaitingDraftState) return;
      const revision = Number(insertion && insertion.revision);
      if (!insertion || insertion.agentId !== state.selectedAgentId || !Number.isSafeInteger(revision) || revision <= lastComposerInsertionRevision) {
        return;
      }
      const text = typeof insertion.text === 'string' ? insertion.text : '';
      if (!text) return;
      lastComposerInsertionRevision = revision;

      input.value = input.value.trimEnd() ? input.value.trimEnd() + '\\n\\n' + text : text;
      autoGrow();
      persistUiState();
      input.focus();
      vscode.postMessage({ command: 'composerInsertionApplied', revision });
    }

    function renderAnnouncement(announcement, deliver) {
      const seq = announcementSeq(announcement);
      if (seq <= lastAnnouncementSeq) return;
      // Every visible document records the event even when it is not the one chosen to speak. If it
      // later gains focus it must not replay history; the host will give it the next sequence instead.
      lastAnnouncementSeq = seq;
      if (!deliver || !announcement || !announcement.text) return;
      const target = announcement.politeness === 'assertive' ? assertiveAnnouncement : politeAnnouncement;
      const other = announcement.politeness === 'assertive' ? politeAnnouncement : assertiveAnnouncement;
      if (!target) return;
      const spoken = announcement.text;
      if (other) other.textContent = '';
      target.textContent = '';
      // The empty state has to be OBSERVED before the text returns. Clearing and rewriting the same string
      // inside one task is not a change at all by the time the accessibility tree is computed — it sees
      // only the final value, identical to the previous one — so a repeated identical announcement was
      // silent. That is exactly the case the sequence number exists for, and it stayed broken because the
      // unit test asserts the host's sequence, which was always correct; only a screen reader could show
      // that nothing was spoken.
      setTimeout(() => {
        if (seq !== lastAnnouncementSeq) return; // a newer announcement took over while we waited
        target.textContent = spoken;
        // Then wipe it once spoken: the region is visually hidden but still in the accessibility tree, so
        // text left behind is read again whenever the page is read, as speech with no visible source.
        setTimeout(() => { if (target.textContent === spoken) target.textContent = ''; }, 1500);
      }, 50);
    }

    function renderedTranscriptSnapshot(snapshot) {
      const items = snapshot ? snapshot.orderedItems : [];
      const seen = new Set();
      const result = [];
      for (const projected of items) {
        const item = projected.row;
        if (!item) continue;
        const id = projected.id;
        if (!id) continue;
        if (seen.has(id)) continue;
        seen.add(id);
        result.push({ id, delivery: item.live === true ? 'live' : 'committed',
          // v0.9.104 (item 3): a delegation card with a task still working is outside the finished window.
          ...(item.kind === 'delegation' && Array.isArray(item.items) && item.items.some((task) => task && task.status === 'working') ? { running: true } : {}) });
        // v0.9.103: a card whose reply is not shown is still shown, in the entry at the top. Moving there is not leaving.
        if (item.kind === 'earlierResults' && Array.isArray(item.cards)) {
          for (const card of item.cards) {
            const cardId = card && projectionRowId(card);
            if (!cardId || seen.has(cardId)) continue;
            seen.add(cardId);
            result.push({ id: cardId, delivery: 'fallback' });
          }
        }
      }
      return result;
    }

    function transcriptObservationStream(item) {
      const separator = item.id.indexOf(':');
      return separator < 0 ? '' : item.id.slice(0, separator);
    }

    function boundedTranscriptStreamLimit(stream) {
      if (stream === 'msg') return ${CHAT_HISTORY_LIMIT};
      if (stream === 'reasoning') return ${CHAT_REASONING_LIMIT};
      if (stream === 'tool') return ${CHAT_TOOLS_LIMIT};
      if (stream === 'delegation') return ${DELEGATION_PROGRESS_SUMMARY_LIMIT};
      if (stream === 'context') return ${CHAT_HISTORY_LIMIT};
      if (stream === 'marker') return ${CHAT_TRANSIENT_ITEM_LIMIT};
      return undefined;
    }

    // Messages, reasoning, tools, delegation summaries, context cards and markers are separate bounded
    // FIFOs merged by seq for display. Their oldest rows are therefore interleaved: a normal message trim
    // is usually NOT a leading run of the merged transcript. Classify each affected FIFO against its own
    // real cap and require every retained row to survive in order. A missing middle/newest/live row still
    // fails this proof and remains an unexplained display-integrity event.
    function isBoundedTranscriptWindowTrim(previousItems, nextItems, missing) {
      const missingIds = new Set(missing.map((item) => item.id));
      const affectedStreams = new Set(missing.map(transcriptObservationStream));
      for (const stream of affectedStreams) {
        // An outcome card has no window of its own: it leaves only together with the reply it follows. A Request summary
        // is placed the same way, after the reply that ended its turn (v0.9.103, 6.2).
        if (stream === 'outcome' || stream === 'summary') {
          if (!affectedStreams.has('msg')) return false;
          continue;
        }
        const limit = boundedTranscriptStreamLimit(stream);
        if (!limit) return false;
        // v0.9.104 (item 3): delegation cards still running are kept outside the window, and never trimmed. Only
        // finished ones are judged against it; a running card that disappears is never a window trim.
        if (missing.some((item) => item.running && transcriptObservationStream(item) === stream)) return false;
        const inWindow = (item) => transcriptObservationStream(item) === stream && !item.running;
        const previousStream = previousItems.filter(inWindow);
        const nextStream = nextItems.filter(inWindow);
        const missingStream = previousStream.filter((item) => missingIds.has(item.id));
        if (previousStream.length < limit || nextStream.length < limit) return false;
        if (missingStream.some((item) => item.delivery !== 'committed')) return false;
        if (!missingStream.every((item, index) => previousStream[index] && previousStream[index].id === item.id)) return false;
        let nextIndex = 0;
        for (const item of previousStream.slice(missingStream.length)) {
          while (nextIndex < nextStream.length && nextStream[nextIndex].id !== item.id) nextIndex += 1;
          if (nextIndex === nextStream.length) return false;
          nextIndex += 1;
        }
      }
      return affectedStreams.size > 0;
    }

    function turnEpochFor(snapshot) {
      const epoch = snapshot && snapshot.turnEpochs && snapshot.turnEpochs[snapshot.selectedAgentId];
      return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : undefined;
    }

    function observeRenderedTranscriptReplacement(previous, next, nextState) {
      if (!previous || !next || JSON.stringify(previous.identity) !== JSON.stringify(next.identity)) return;
      const previousItems = renderedTranscriptSnapshot(previous);
      if (!previousItems.length) return;
      const nextItems = renderedTranscriptSnapshot(next);
      const nextIds = new Set(nextItems.map(item => item.id));
      const disposed = new Set(next.dispositions.filter(item => item.kind !== 'window-trim').map(item => item.id));
      const missing = previousItems.filter(item => !nextIds.has(item.id) && !disposed.has(item.id) && item.delivery !== 'fallback');
      if (!missing.length) return;
      const trimIds = new Set(next.dispositions.filter(item => item.kind === 'window-trim').map(item => item.id));
      const exactTrim = missing.filter(item => trimIds.has(item.id));
      const remainder = missing.filter(item => !trimIds.has(item.id));
      const emit = (cause, missing) => vscode.postMessage({
        command: 'renderedTranscriptItemsMissing',
        agentId: next.identity.agentId,
        cause,
        previousItemCount: previousItems.length,
        nextItemCount: nextItems.length,
        missing,
        previousTurnEpoch: turnEpochFor(state),
        nextTurnEpoch: turnEpochFor(nextState || state),
        epochChanged: turnEpochFor(state) !== turnEpochFor(nextState || state),
      });
      if (exactTrim.length) emit('window-trim', exactTrim);
      if (remainder.length) {
        const cause = isBoundedTranscriptWindowTrim(previousItems, nextItems, remainder) ? 'window-trim' : 'unexplained';
        emit(cause, remainder);
      }
    }

    function renderManagedPolicyStatus(lines) {
      const managedStatus = document.getElementById('managedPolicyStatus');
      if (managedStatus) { managedStatus.textContent = (lines || []).join(' '); managedStatus.hidden = !managedStatus.textContent; }
    }

    function renderState(next, announce, authoritativeRestore = false) {
      noteHostInstance(next);
      const railWasOpen = document.body.classList.contains('rail-open');
      renderManagedPolicyStatus(next.managedPolicy);
      const previousSelectedAgentId = state.selectedAgentId;
      const restoringDraft = awaitingDraftState && authoritativeRestore;
      if (restoringDraft) awaitingDraftState = false;
      const bindingChanged = previousSelectedAgentId !== next.selectedAgentId ||
        draftEpoch(previousSelectedAgentId) !== draftCount(next.draftEpochs && next.draftEpochs[previousSelectedAgentId]);
      if (!restoringDraft && bindingChanged && previousSelectedAgentId && input.value) persistUiState(previousSelectedAgentId);
      if (bindingChanged) {
        if (voiceAttempt) voiceReset(true);
        mountedDraft = undefined;
      }
      state = next;
      droppedSelectedDraft = false;
      if (pruneDrafts()) {
        // An agent can disappear without the user changing the select. Persist that removal immediately
        // so a later agent reusing the id cannot inherit its predecessor's private draft.
        persistUiState('', false);
      }
      if (!awaitingDraftState && (restoringDraft || bindingChanged || droppedSelectedDraft)) {
        restoreDraftForAgent(state.selectedAgentId);
        autoGrow();
      }
      if (restoringDraft) { persistUiSnapshot(); syncDraftsAtStart(); }
      applyComposerInsertion(state.composerInsertion);
      renderFirstUseMode();
      if (
        previousSelectedAgentId !== state.selectedAgentId ||
        state.smoothStreaming === false ||
        !state.runningAgentIds.includes(state.selectedAgentId)
      ) {
        flushAllPacing();
      }
      renderCompact();
      renderAgents();
      if (previousSelectedAgentId !== state.selectedAgentId) renderAttachmentChips();
      renderSessionSummary();
      handoffStatus.hidden = !state.handoffStatus;
      handoffStatus.classList.toggle('handoff-blocked', state.handoffBlocked === true);
      handoffText.textContent = state.handoffStatus || '';
      document.getElementById('reviewHandoff').hidden = state.handoffReviewAvailable === false;
      renderInspector();
      renderMode();
      renderPlan();
      renderTranscript();
      renderPmLive();
      renderApprovalBar();
      renderApprovals();
      updateComposer();
      renderComposerDock();
      renderDraftStatus();
      recomputeApprovalReservation();
      updateBackToLatest();
      renderAnnouncement(state.announcement, announce === true);
      // Last, after every node of the closed state is in place.
      if (railWasOpen && state.inspectorOpen !== true) finishInspectorClose();
    }

    function renderSessionSummary() {
      const agent = state.agents.find((candidate) => candidate.id === state.selectedAgentId);
      sessionSummary.hidden = !agent;
      if (!agent) {
        setSessionMenuOpen(false, false);
        return;
      }
      // No task line and no status here. The Team row states the lifecycle, and the task line spent a
      // whole row telling you there was nothing to tell. What is left is what the row cannot say. The context
      // size is not among it: the meter at the end of this bar is the one reading of it.
      // The requested model, and beside it the model the CLI reported, when it reported one (v0.9.96).
      const model = agent.model && agent.observedModel
        ? agent.model + ' (CLI reports ' + agent.observedModel + ')'
        : agent.model || (agent.observedModel ? 'CLI reports ' + agent.observedModel : '');
      const routeAndModel = [agent.routeLabel || agent.backend, model].filter(Boolean).join(' · ');
      const cost = agent.costLabel || '';
      const turns = Number.isFinite(Number(agent.turns)) && Number(agent.turns) > 0
        ? Number(agent.turns) + (Number(agent.turns) === 1 ? ' turn' : ' turns')
        : '';
      sessionFacts.textContent = [agent.role, routeAndModel, cost, turns].filter(Boolean).join(' · ');
      sessionMenuTrigger.title = sessionFacts.textContent || 'Session actions';
      if (codexSessionWarning) codexSessionWarning.hidden = true;
    }

    // Team edit history, grouped by owner. It reads the same checkpoint-derived state as each agent's
    // own view; selecting a coordinator must not make the crew's edits look like they did not happen.
    // Built with DOM calls rather than innerHTML — these are workspace paths from an agent's edits.
    function renderInspector() {
      document.body.classList.toggle('rail-open', state.inspectorOpen === true);
      if (!inspectorFiles) return;
      const agent = state.agents.find((candidate) => candidate.id === state.selectedAgentId);
      const groups = Array.isArray(state.changedFileGroups) ? state.changedFileGroups : [];
      const selectedGroup = groups.find((group) => group && group.agentId === state.selectedAgentId);
      if (inspectorAgentLabel) inspectorAgentLabel.textContent = groups.length > 0 ? 'Team' : '';
      if (groups.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'inspector-empty';
        empty.textContent = agent
          ? 'Nobody on this team has changed any files yet.'
          : 'No team is selected.';
        inspectorFiles.replaceChildren(empty);
        return;
      }
      const nodes = [];
      if (agent && !selectedGroup) {
        const note = document.createElement('p');
        note.className = 'inspector-empty';
        note.textContent = agent.name + " hasn't changed any files yet. Showing edits from teammates.";
        nodes.push(note);
      }
      for (const group of groups) {
        if (!group || !Array.isArray(group.files) || group.files.length === 0) continue;
        const section = document.createElement('section');
        section.className = 'inspector-group';
        const heading = document.createElement('h3');
        heading.textContent = group.agentName || group.agentId || 'Unknown agent';
        section.append(heading, ...group.files.map((file) => renderInspectorFile(file)));
        nodes.push(section);
      }
      inspectorFiles.replaceChildren(...nodes);
    }

    function renderInspectorFile(file) {
        const row = document.createElement('div');
        row.className = 'inspector-file';

        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'open';
        open.title = file.path + ' — open the diff for this edit';
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = file.path;
        const when = document.createElement('span');
        when.className = 'when';
        when.textContent = relativeTime(file.ts, when);
        open.append(name, when);
        open.addEventListener('click', () => {
          vscode.postMessage({ command: 'openCheckpointDiff', checkpointId: file.checkpointId });
        });

        const restore = document.createElement('button');
        restore.type = 'button';
        restore.className = 'restore';
        const restoreDisabledReason = typeof file.restoreDisabledReason === 'string' ? file.restoreDisabledReason : '';
        restore.disabled = !!restoreDisabledReason;
        restore.title = restoreDisabledReason
          ? 'Restore unavailable: ' + restoreDisabledReason
          : 'Restore ' + file.path + ' to the version before this edit';
        restore.setAttribute('aria-label', 'Restore ' + file.path);
        restore.textContent = '⟲';
        if (!restoreDisabledReason) {
          restore.addEventListener('click', () => {
            vscode.postMessage({ command: 'restoreCheckpoint', checkpointId: file.checkpointId });
          });
        }

        row.append(open, restore);
        if (restoreDisabledReason) {
          const unavailable = document.createElement('span');
          unavailable.className = 'unavailable';
          unavailable.textContent = 'Restore unavailable: ' + restoreDisabledReason;
          row.appendChild(unavailable);
        }
        return row;
    }

    function relativeTime(ts, node) {
      const secs = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
      if (secs < 60) return secs + 's ago';
      const mins = Math.round(secs / 60);
      if (mins < 60) return mins + 'm ago';
      const hrs = Math.round(mins / 60);
      if (hrs < 24) return hrs + 'h ago';
      if (Number.isFinite(Number(ts))) node.dataset.localClock = '';
      return onSystemClock(Number(ts)).toLocaleDateString();
    }

    function renderApprovalBar() {
      const a = state.approvals || { command: 'ask', write: 'none' };
      if (cmdApprovalSel && cmdApprovalSel.value !== a.command) cmdApprovalSel.value = a.command;
      if (writeApprovalSel && writeApprovalSel.value !== a.write) writeApprovalSel.value = a.write;
      const selected = state.agents.find((candidate) => candidate.id === state.selectedAgentId);
      const isCodex = selected && selected.backend === 'codex';
      if (commandApprovalControl) commandApprovalControl.hidden = true;
      if (writeApprovalControl) writeApprovalControl.hidden = true;
      if (codexPermissionControl) codexPermissionControl.hidden = true;
      if (typeof renderAutonomyMenu === 'function') renderAutonomyMenu(selected);
      if (isCodex && codexPermissionsSel) {
        // Read only is a state UnodeAi imposes (Plan, or a trust/folder/tool cap), not an Act choice the host
        // can store. Left selectable, choosing it was rejected silently and the control went on showing Read
        // only while Codex kept running under the stored, writable profile. It stays displayable when forced.
        const readOnlyOption = codexPermissionsSel.querySelector('option[value="read-only"]');
        if (readOnlyOption) readOnlyOption.disabled = true;
        const profile = state.mode === 'plan' ? 'read-only' : (selected.codexPermissionProfile || 'approve-for-me');
        if (codexPermissionsSel.value !== profile) codexPermissionsSel.value = profile;
        const capReason = state.mode === 'plan' ? 'Plan mode is on.' : (selected.codexPermissionCapReason || '');
        codexPermissionsSel.disabled = !!capReason || selectedIsRunning();
        codexPermissionsSel.title = capReason || 'Codex permission profile for this agent';
        if (codexComposerWarning) codexComposerWarning.hidden = true;
      } else if (codexComposerWarning) {
        codexComposerWarning.hidden = true;
      }
    }

    function approvalActions(req) {
      // Returns [{action, label, cls}] for the request kind.
      // A request limit card is checked first: it is not a permission, so no flag below can give it an allow,
      // a grant or a deny. Stop comes first and is the emphasised one.
      if (req.kind === 'request-limit') {
        return requestLimitActions.map((offered, index) => ({
          action: offered.action, label: offered.label, cls: index === 0 ? 'primary' : '',
        }));
      }
      if (req.approveAnyway) {
        return [
          { action: 'once', label: 'Approve anyway', cls: 'primary' },
          { action: 'deny', label: 'Keep denied', cls: 'danger' },
        ];
      }
      if (req.codexComputerUse) {
        // v0.9.105 (D5-1): Codex's own per-app card. Only the lasting choices Codex offered; Codex keeps them.
        const persist = req.codexComputerUse.persist || [];
        const offered = [{ action: 'once', label: 'Allow once', cls: 'primary' }];
        if (persist.indexOf('session') >= 0) offered.push({ action: 'computer-use-session', label: 'Allow for this conversation', cls: '' });
        if (persist.indexOf('always') >= 0) offered.push({ action: 'computer-use-always', label: 'Always allow ' + req.codexComputerUse.app, cls: '' });
        offered.push({ action: 'deny', label: 'Deny', cls: 'danger' });
        return offered;
      }
      if (req.nativeCommandPaused) return [
        { action: 'once', label: 'Run and continue', cls: 'primary' },
        { action: 'deny', label: 'Deny', cls: 'danger' },
      ];
      if (req.singleUseOnly) {
        const single = [{ action: 'once', label: req.packageSessionApproval ? 'Allow this session'
          : req.conversationApproval ? 'Allow in this conversation' : 'Allow once', cls: 'primary' }];
        // v0.9.102 (R2): a Codex command card names the one lasting choice it can make, exactly.
        if (req.codexGrantFolder) {
          single.push({ action: 'grant-folder', label: 'Grant ' + req.codexGrantFolder + ' Read + Write to your team for this session, then run once', cls: '' });
        }
        if (req.codexAllowNetwork) {
          single.push({ action: 'allow-network', label: 'Allow network for ' + req.agentName + ' for this session, then run once', cls: '' });
        }
        if (req.codexSiteRead) {
          single.push({ action: 'codex-site-read', label: 'Allow reading from this site for this conversation', cls: '',
            help: 'UnodeAi can read public HTTPS pages on ' + req.codexSiteRead + '. No command runs and no sign-in information is sent.' });
        }
        if (req.codexCommandRules) {
          single.push({ action: 'codex-command-conversation', label: 'Allow for this conversation', cls: '', help: req.codexCommandRules.conversation });
          if (req.codexCommandRules.project) single.push({ action: 'codex-command-project', label: 'Always allow commands like this', cls: '', help: req.codexCommandRules.project });
        }
        single.push({ action: 'deny', label: 'Deny', cls: 'danger' });
        return single;
      }
      if (req.kind === 'write') {
        return [
          { action: 'once', label: 'Approve this change', cls: 'primary' },
          { action: 'always', label: 'Approve all writes this session', cls: '' },
          { action: 'deny', label: 'Deny', cls: 'danger' },
        ];
      }
      if (req.kind === 'tool') {
        if (req.paidSessionWebSearch || req.crewSessionWebAccess) {
          return [
            { action: 'once', label: 'Allow this request', cls: 'primary' },
            { action: 'always', label: req.paidSessionWebSearch ? 'Allow paid search this session' : 'Allow crew web access this session', cls: '' },
            { action: 'deny', label: 'Deny', cls: 'danger' },
          ];
        }
        return [
          { action: 'once', label: 'Allow once', cls: 'primary' },
          { action: 'always', label: 'Always allow this tool', cls: '' },
          { action: 'deny', label: 'Deny', cls: 'danger' },
        ];
      }
      if (req.packageSessionApproval) return [
        { action: 'once', label: 'Allow this session', cls: 'primary' },
        { action: 'project', label: 'Allow for project', cls: '' },
        { action: 'deny', label: 'Deny', cls: 'danger' },
      ];
      const actions = [
        { action: 'once', label: req.conversationApproval ? 'Allow in this conversation' : 'Allow once', cls: 'primary' },
        // "This session" alone read as ambiguous (allow or deny?). Make every allow option start with
        // "Allow" so the choice is unmistakable and parallel with the native modal's labels.
        { action: 'session', label: 'Allow this session', cls: '', help: 'Allow until this session ends.' },
        { action: 'project', label: 'Allow for project', cls: '', help: 'Always allow in this project.' },
        { action: 'deny', label: 'Deny', cls: 'danger' },
      ];
      if (req.safeCommandOffer) {
        // Deliberately visible and opt-in: the safe list is reviewed policy, not a hidden grant.
        actions.splice(1, 0, { action: 'safe', label: 'Enable safe commands', cls: '', help: 'Stop asking for reviewed safe commands.' });
      }
      return actions;
    }

    // The decision of a reached request limit: the host's question and its paragraphs, then the two actions.
    // It takes no note and none of an approval card's buttons.
    function requestLimitCard(req) {
      const card = document.createElement('div');
      card.className = 'appr-card request-limit';
      card.id = 'approval-' + req.id;
      const title = document.createElement('div');
      title.className = 'appr-title';
      const ico = document.createElement('span');
      ico.className = 'ico';
      ico.textContent = '⚠';
      const titleText = document.createElement('span');
      titleText.textContent = req.limitMessage || 'A request reached a limit you set.';
      title.append(ico, titleText);
      card.appendChild(title);
      if (req.agentId) {
        const owner = document.createElement('div');
        owner.className = 'appr-limit-owner';
        owner.textContent = 'Conversation: ' + req.agentName;
        card.appendChild(owner);
      }
      // The paragraphs scroll inside the card when the container is short, so the two actions stay in view.
      const body = document.createElement('div');
      body.className = 'appr-limit-body';
      for (const paragraph of (Array.isArray(req.limitDetail) ? req.limitDetail : [])) {
        const line = document.createElement('div');
        line.className = 'appr-limit-line';
        line.textContent = String(paragraph);
        body.appendChild(line);
      }
      card.appendChild(body);
      const actions = document.createElement('div');
      actions.className = 'appr-actions';
      for (const a of approvalActions(req)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        if (a.cls) btn.className = a.cls;
        btn.textContent = a.label;
        if (a.help) btn.title = a.help;
        btn.setAttribute('data-approval-action', a.action);
        btn.addEventListener('click', () => sendDockApproval(card, req, a.action));
        actions.appendChild(btn);
      }
      card.appendChild(actions);
      return { card, actions };
    }

    // Preserve draft text and selection if the same approval needs new buttons. A restarted host may reuse an id.
    let approvalNotes = { host: '', inputs: new Map() };
    function captureApprovalNotes() {
      const drafts = new Map();
      let focused;
      if (approvalNotes.host === String(knownHostInstanceId || '')) {
        for (const [id, el] of approvalNotes.inputs) {
          drafts.set(id, el.value);
          if (document.activeElement === el) {
            focused = { id, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection };
          }
        }
      }
      approvalNotes = { host: String(knownHostInstanceId || ''), inputs: new Map() };
      return { drafts, focused };
    }

    function restoreApprovalNoteFocus(focused) {
      // Never take focus while the person works in another window or editor: the note keeps its text either way.
      if (!focused || !document.hasFocus()) return;
      const el = approvalNotes.inputs.get(focused.id);
      if (!el || document.activeElement === el) return;
      el.focus({ preventScroll: true });
      if (typeof focused.start === 'number' && typeof focused.end === 'number') {
        try { el.setSelectionRange(focused.start, focused.end, focused.direction || 'none'); } catch {}
      }
    }

    const approvalCards = new Map();
    let approvalScope;
    let approvalReviews = new Map();
    let approvalGroup;
    let pressedApproval;

    approvalsEl.addEventListener('pointerdown', event => {
      pressedApproval = event.target?.closest?.('.appr-card');
    });
    window.addEventListener('pointerup', () => { pressedApproval = undefined; });
    window.addEventListener('pointercancel', () => { pressedApproval = undefined; });

    function reconcileApprovalRows(parent, rows, anchor) {
      for (const child of Array.from(parent.children)) {
        if (!rows.includes(child)) parent.removeChild(child);
      }
      let before = null;
      for (let index = rows.length - 1; index >= 0; index--) {
        const node = rows[index];
        const siblings = Array.from(parent.children);
        const current = siblings.indexOf(node);
        // Place siblings around the active card. Moving the card itself can cancel a pointer press or blur its input.
        if ((node !== anchor || current < 0) && (current < 0 || (siblings[current + 1] || null) !== before)) {
          parent.insertBefore(node, before);
        }
        before = node;
      }
    }

    function sendDockApproval(card, req, action, note) {
      const entry = approvalCards.get(req.id);
      if (entry?.card !== card) return;
      const text = action === 'deny' && note ? note.value : '';
      if (note) note.value = '';
      vscode.postMessage({
        command: 'approvalDecision',
        id: req.id,
        action,
        ...(note ? { note: text } : {}),
        ...(req.codexCommand ? { page: initialProjection.page } : {}),
      });
    }

    function commandApprovalCard(req, offered, grouped, expanded, onDecision) {
      const card = document.createElement('div');
      card.className = 'appr-card';
      card.id = 'approval-' + req.id;
      if (grouped) card.setAttribute('data-codex-group-row', req.id);

      const title = document.createElement('div');
      title.className = 'appr-title';
      const ico = document.createElement('span');
      ico.className = 'ico';
      ico.textContent = '⚠';
      const titleText = document.createElement('span');
      if (req.kind === 'write') {
        titleText.textContent = req.agentName + ' wants to ' + (req.verb || 'write') + ' ' + req.path;
      } else if (req.kind === 'tool') {
        if (req.paidSessionWebSearch) titleText.textContent = req.agentName + ' wants to run paid web search';
        else if (req.crewSessionWebAccess) titleText.textContent = req.agentName + ' wants to access the public web';
        else titleText.textContent = req.agentName + ' wants to use ' + (req.toolName || 'a tool');
      } else {
        titleText.textContent = req.agentName + ' wants to run a command';
      }
      title.append(ico, titleText);
      card.appendChild(title);

      // Why this is being asked at all when policy would have let it through — e.g. the command names a
      // path outside the agent's folder. The detector reports; the human decides.
      const warning = [req.warning, !req.nativeCommandPaused && (req.packageSessionApproval || req.conversationApproval)].filter(Boolean).join('\\n\\n');
      if (warning) {
        const warn = document.createElement('div');
        warn.className = 'appr-warn';
        warn.textContent = warning;
        card.appendChild(warn);
      }

      const codexCommand = req.kind === 'command' ? req.codexCommand : undefined;
      if (codexCommand) {
        card.tabIndex = -1;
        const crossing = document.createElement('div');
        crossing.className = 'appr-sandbox';
        crossing.textContent = codexCommand.crossing;
        crossing.title = codexCommand.help;
        card.appendChild(crossing);
        const summary = document.createElement('div');
        summary.className = 'appr-summary';
        summary.textContent = codexCommand.summary;
        card.appendChild(summary);
        if (codexCommand.workingDirectory) {
          const cwd = document.createElement('div');
          cwd.className = 'appr-cwd';
          cwd.textContent = 'Working directory: ' + codexCommand.workingDirectory;
          card.appendChild(cwd);
        }
        for (const location of codexCommand.locations || []) {
          const line = document.createElement('div');
          line.className = 'appr-cwd';
          line.textContent = location;
          card.appendChild(line);
        }
      }

      const body = document.createElement('pre');
      if (req.kind === 'write') {
        body.textContent = req.diff || '(no preview)';
      } else if (req.kind === 'tool') {
        body.className = 'appr-cmd';
        body.textContent = req.toolDetail || req.toolName || 'Tool use';
      } else {
        body.className = 'appr-cmd';
        // The shell is a host fact: the approval is for this command in this shell, and a remembered
        // approval is kept for that shell's grammar only.
        body.textContent = (req.command || '')
          + (req.shellLabel ? '\\n\\nShell: ' + req.shellLabel : '')
          + (req.template && !req.singleUseOnly
            ? '\\n\\nAllow for project will save this pattern:\\n' + req.template
            : '');
      }
      if (grouped || codexCommand?.foldCommand) {
        const details = document.createElement('details');
        details.open = !codexCommand?.foldCommand && expanded;
        const label = document.createElement('summary');
        label.textContent = codexCommand?.foldCommand ? 'Show command' : 'Raw command';
        details.append(label, body);
        card.appendChild(details);
      } else card.appendChild(body);

      const note = document.createElement('input');
      note.type = 'text';
      note.className = 'appr-note';
      note.placeholder = 'Optional note to the agent if you deny';

      const actions = document.createElement('div');
      actions.className = 'appr-actions';
      for (const a of offered) {
        const btn = document.createElement('button');
        btn.type = 'button';
        if (a.cls) btn.className = a.cls;
        btn.textContent = a.label;
        if (a.help) btn.title = a.help;
        btn.setAttribute('data-approval-action', a.action);
        btn.addEventListener('click', () => onDecision ? onDecision(a.action) : sendDockApproval(card, req, a.action, note));
        actions.appendChild(btn);
      }
      if (req.kind === 'command' || req.kind === 'tool') {
        card.appendChild(note);
      }
      card.appendChild(actions);
      return { card, actions, note: note.parentElement === card ? note : undefined };
    }

    function renderApprovalEntry(req, grouped, drafts) {
      const offered = approvalActions(req);
      const identity = JSON.stringify([req.kind, req.agentId, req.sessionId, req.command, req.path, req.diff, req.toolName,
        req.toolDetail, req.template, req.codexGrantFolder, req.codexSiteRead, req.codexCommand?.workingDirectory,
        !!req.codexCommand, req.codexComputerUse?.app]);
      const key = JSON.stringify([identity, offered.map(choice => choice.action)]);
      const content = JSON.stringify([req, grouped]);
      let entry = approvalCards.get(req.id);
      if (entry?.content === content) return entry;

      const expanded = entry?.card.querySelector('details')?.open === true;
      const next = req.kind === 'request-limit'
        ? requestLimitCard(req)
        : commandApprovalCard(req, offered, grouped, expanded);
      if (entry?.key === key) {
        // The informational parts may change while the actions and the person's draft stay mounted.
        const before = entry.note || entry.actions;
        for (const child of Array.from(entry.card.children)) {
          if (child === before) break;
          child.remove();
        }
        for (const child of Array.from(next.card.children)) {
          if (child === (next.note || next.actions)) break;
          entry.card.insertBefore(child, before);
        }
        if (grouped) entry.card.setAttribute('data-codex-group-row', req.id);
        else entry.card.removeAttribute('data-codex-group-row');
        const buttons = Array.from(next.actions.children);
        Array.from(entry.actions.children).forEach((button, index) => {
          if (button.textContent !== buttons[index].textContent) button.textContent = buttons[index].textContent;
          button.className = buttons[index].className;
          button.title = buttons[index].title || '';
        });
        entry.content = content;
      } else {
        const keepDraft = !entry || entry.identity === identity;
        entry?.card.remove();
        entry = { ...next, identity, key, content };
        if (keepDraft && entry.note && drafts.has(String(req.id))) entry.note.value = drafts.get(String(req.id));
        approvalCards.set(req.id, entry);
      }
      return entry;
    }

    function renderApprovals() {
      const pending = state.pendingApprovals || [];
      const reviews = state.pendingCodexReviewIds || [];
      const groupIds = state.codexApprovalGroup || [];
      const noteDrafts = captureApprovalNotes();
      const oldFocus = document.activeElement?.closest?.('[data-codex-group-row]');
      const focusedId = oldFocus?.getAttribute('data-codex-group-row');
      const focusedIndex = oldFocus ? [...oldFocus.parentElement.children].indexOf(oldFocus) - 1 : 0;
      const pressedAction = document.activeElement?.getAttribute?.('data-approval-action');
      const scope = JSON.stringify([knownHostInstanceId, state.selectedAgentId]);
      if (approvalScope !== scope) {
        approvalScope = scope;
        for (const entry of approvalCards.values()) entry.card.remove();
        approvalCards.clear();
        approvalReviews = new Map();
        pressedApproval = undefined;
      }
      const pendingIds = new Set(pending.map(req => req.id));
      for (const [id, entry] of approvalCards) {
        if (pendingIds.has(id)) continue;
        entry.card.remove();
        approvalCards.delete(id);
      }
      const selected = (state.agents || []).find((agent) => agent.id === state.selectedAgentId);
      const consentRequired = selected && selected.status === 'consent_required';
      const stillVisible = approvalReservationId === 'consent-required'
        ? consentRequired
        : pending.some((approval) => approval.id === approvalReservationId);
      if (!stillVisible) {
        approvalReservationId = pending[0]?.id || (consentRequired ? 'consent-required' : '');
      }
      approvalsEl.hidden = pending.length === 0 && !consentRequired && reviews.length === 0;
      const rows = [];
      const nextReviews = new Map();
      for (const id of reviews) {
        let row = approvalReviews.get(id);
        if (!row) {
          row = fuText('div', 'Checking the command. ', 'appr-warn');
          const button = fuText('button', 'Choose now', 'fu-button fu-secondary');
          button.type = 'button';
          button.addEventListener('click', () => {
            if (approvalReviews.get(id) !== row) return;
            button.disabled = true;
            vscode.postMessage({ command: 'codexReviewAction', page: initialProjection.page, id });
          });
          row.append(button);
        }
        nextReviews.set(id, row);
        rows.push(row);
      }
      approvalReviews = nextReviews;

      // Host egress consent is a distinct, waiting lifecycle state. It is visible in the same transcript
      // context as a tool approval, but it has no duplicate approve control: the host modal owns it.
      if (consentRequired) {
        const card = document.createElement('div');
        card.className = 'appr-card consent-required';
        card.id = 'consent-required';
        const title = document.createElement('div');
        title.className = 'appr-title';
        title.textContent = '🔐 Network approval needed';
        const detail = document.createElement('div');
        detail.className = 'appr-warn';
        detail.textContent = selected.consentMessage || 'Answer the open network approval dialog to continue.';
        card.append(title, detail);
        rows.push(card);
      }


      const groupedRows = [];
      let groupPosition;
      for (const req of pending) {
        const grouped = groupIds.length > 1 && groupIds.includes(req.id);
        const entry = renderApprovalEntry(req, grouped, noteDrafts.drafts);
        if (entry.note) approvalNotes.inputs.set(String(req.id), entry.note);
        if (grouped) {
          groupPosition ??= rows.length;
          groupedRows.push(entry.card);
        } else rows.push(entry.card);
      }

      const active = pressedApproval || document.activeElement;
      if (groupedRows.length) {
        if (!approvalGroup) {
          const section = document.createElement('section');
          const title = document.createElement('div');
          title.className = 'appr-title';
          const count = document.createElement('span');
          const show = document.createElement('button');
          show.type = 'button';
          show.className = 'fu-button fu-secondary';
          show.textContent = 'Show commands';
          show.addEventListener('click', () => {
            const first = state.codexApprovalGroup?.[0];
            revealApproval(first);
            approvalTarget(first)?.focus({ preventScroll: true });
          });
          title.append(count, show);
          approvalGroup = { section, title, count };
        }
        const { section, title, count } = approvalGroup;
        const label = 'Commands waiting for approval (' + groupIds.length + ')';
        section.setAttribute('aria-label', label);
        if (count.textContent !== label) count.textContent = label;
        reconcileApprovalRows(section, [title, ...groupedRows], groupedRows.find(row => row.contains(active)));
        rows.splice(groupPosition, 0, section);
      } else if (approvalGroup) {
        // A group can disappear and later be reused. Its previous request nodes are already removed.
        approvalGroup.section.remove();
      }
      reconcileApprovalRows(approvalsEl, rows, rows.find(row => row.contains(active)));
      restoreApprovalNoteFocus(noteDrafts.focused);
      if (focusedId && !approvalTarget(focusedId)?.contains(document.activeElement) && document.hasFocus() && (!noteDrafts.focused || !approvalTarget(focusedId))) {
        const same = approvalTarget(focusedId);
        const survivors = groupIds.length ? groupIds : pending.filter((request) => request.codexCommand).map((request) => request.id);
        const next = same || approvalTarget(survivors[Math.min(Math.max(focusedIndex, 0), survivors.length - 1)]);
        const button = same && pressedAction
          ? [...same.querySelectorAll('[data-approval-action]')].find((action) => action.getAttribute('data-approval-action') === pressedAction)
          : undefined;
        (button || next || composer)?.focus({ preventScroll: true });
      }
    }

    function approvalTarget(id) {
      return id === 'consent-required'
        ? document.getElementById('consent-required')
        : document.getElementById('approval-' + id);
    }

    function revealApproval(id, behavior = 'smooth') {
      if (typeof id !== 'string' || !id) return;
      approvalReservationId = id;
      const target = approvalTarget(id);
      target?.scrollIntoView({ block: 'center', behavior });
    }

    // The dock's height as last measured floating (--composer-dock-h). The floating reservations are sized from it.
    let floatingDockHeight = 0;

    function measureApprovalDockHeight() {
      const dock = document.getElementById('composerDock');
      const wasInline = document.body.classList.contains('approval-dock-inline');
      // Measure the dock in the geometry whose height must be reserved. Removing and restoring the
      // class happens synchronously inside one frame, so an already-inline decision cannot paint under
      // the dock while still giving a width change an exact floating height.
      if (wasInline) document.body.classList.remove('approval-dock-inline');
      const height = dock ? Math.max(0, Math.ceil(dock.getBoundingClientRect().height)) : 0;
      if (wasInline) document.body.classList.add('approval-dock-inline');
      floatingDockHeight = height;
      document.body.style.setProperty('--composer-dock-h', String(height) + 'px');
    }

    function cssPixels(value) {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    }

    function minimumApprovalColumnHeight() {
      // The column is judged by its own minimums, not by what the message box's fit took from the transcript.
      const fitMinHeight = transcript.style.minHeight;
      transcript.style.minHeight = '';
      const bodyStyle = getComputedStyle(document.body);
      const dock = document.getElementById('composerDock');
      const inFlow = [];
      const collect = (parent) => {
        for (const element of Array.from(parent.children)) {
          const style = getComputedStyle(element);
          if (element === dock || style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') continue;
          if (style.display === 'contents') { collect(element); continue; }
          inFlow.push({ element, style });
        }
      };
      collect(document.body);

      let required = cssPixels(bodyStyle.paddingTop) + cssPixels(bodyStyle.paddingBottom);
      required += Math.max(0, inFlow.length - 1) * cssPixels(bodyStyle.rowGap);
      for (const item of inFlow) {
        let height = item.element.getBoundingClientRect().height;
        let marginBottom = cssPixels(item.style.marginBottom);
        if (item.element === transcript) {
          // The transcript scrolls internally, so its content does not set the column minimum. Its own
          // measured dock-clearance padding can, however, be taller than min-height (156px in C5-1).
          // v0.9.106: that padding is the floating dock's (its height + 8px); a dock in the column resets it, so
          // it is taken from the floating rule here, as this decision is about floating.
          const paddedBorderBox = cssPixels(item.style.paddingTop) + floatingDockHeight + 8
            + cssPixels(item.style.borderTopWidth) + cssPixels(item.style.borderBottomWidth);
          height = Math.max(cssPixels(item.style.minHeight), paddedBorderBox);
        }
        // Likewise the room a visible decision keeps below itself for the floating dock (its height + 16px).
        if (item.element === approvalsEl) marginBottom = floatingDockHeight + 16;
        required += height + cssPixels(item.style.marginTop) + marginBottom;
      }
      transcript.style.minHeight = fitMinHeight;
      return Math.max(0, Math.ceil(required));
    }

    function recomputeApprovalReservation() {
      if (!document.body.classList.contains('container-workbench')) return;
      measureApprovalDockHeight();
      const id = approvalReservationId || (state.pendingApprovals || [])[0]?.id;
      const hasPendingDecision = (state.pendingApprovals || []).some((approval) => !!approvalTarget(approval.id));
      const currentlyInline = document.body.classList.contains('approval-dock-inline');
      document.body.classList.toggle('approval-dock-inline', shouldInlineApprovalDock({
        viewportHeight: window.innerHeight,
        columnRequiredHeight: hasPendingDecision ? minimumApprovalColumnHeight() : 0,
        hasPendingDecision,
        currentlyInline,
        hysteresisPx: APPROVAL_DOCK_HYSTERESIS_PX,
      }));
      // The dock moved into or out of the column: the message box is fitted to the room it has now.
      if (document.body.classList.contains('approval-dock-inline') !== currentlyInline) autoGrow();
      if (id && approvalTarget(id)) {
        // A resize is an ambient layout update, not a user navigation: retain the card's visibility
        // without a second smooth-scroll animation.
        revealApproval(id, 'auto');
      }
    }

    // A width or composer-height change can reflow the transcript/card after its original reveal.
    // Keep the active decision anchored and update its conditional, measured reservation without
    // restoring a permanent composer band below every transcript.
    if (typeof ResizeObserver === 'function' && document.body.classList.contains('container-workbench')) {
      let reservationQueued = false;
      const approvalReflowObserver = new ResizeObserver(() => {
        if (reservationQueued) return;
        reservationQueued = true;
        requestAnimationFrame(() => {
          reservationQueued = false;
          recomputeApprovalReservation();
        });
      });
      approvalReflowObserver.observe(document.body);
      const composerDockForReservation = document.getElementById('composerDock');
      if (composerDockForReservation) approvalReflowObserver.observe(composerDockForReservation);
      recomputeApprovalReservation();
    }

    const TICK = { completed: '☑', in_progress: '▸', pending: '☐' };
    let hasTodoPlan = false;
    let todoPlanExpanded = false;

    planEl.addEventListener('toggle', () => {
      if (!planEl.hidden && hasTodoPlan) {
        todoPlanExpanded = planEl.open;
      }
    });

    function renderPlan() {
      const todos = (state.todos || []);
      if (!todos.length) {
        hasTodoPlan = false;
        todoPlanExpanded = false;
        planEl.hidden = true;
        planEl.open = false;
        planCount.textContent = '';
        planList.replaceChildren();
        return;
      }
      planEl.hidden = false;
      const done = todos.filter((t) => t.status === 'completed').length;
      const allDone = done === todos.length;
      const current = todos.find((t) => t.status === 'in_progress');
      // This is entirely model-reported state: no TODO snapshot means no summary, and "done" counts
      // only items explicitly marked completed by update_todos.
      planCount.textContent = (allDone ? '✓ ' : '') + done + ' of ' + todos.length + ' done' + (current ? ' · ' + current.content : '');
      // A new genuine plan opens as a single compact line. The user can expand it, and later state
      // refreshes preserve that choice instead of snapping the checklist open/closed mid-read.
      if (!hasTodoPlan) {
        todoPlanExpanded = false;
        hasTodoPlan = true;
      }
      planEl.open = todoPlanExpanded;
      planEl.classList.toggle('done', allDone);
      planList.replaceChildren();
      for (const t of todos) {
        const li = document.createElement('li');
        const cls = t.status === 'completed' ? 'done' : (t.status === 'in_progress' ? 'active' : 'pending');
        li.className = cls;
        const tick = document.createElement('span');
        tick.className = 'tick';
        tick.textContent = TICK[t.status] || '☐';
        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = t.content;
        li.append(tick, label);
        planList.appendChild(li);
      }
    }

    function renderCompact() {
      document.body.classList.toggle('compact', !!state.compact);
    }

    let lastAgentsSig = null;
    function renderAgents() {
      const agents = state.agents.length ? state.agents : [{ id: '', name: 'No agents yet', role: '' }];
      const inWorkbench = document.body.classList.contains('container-workbench');
      const sig = agents.map((a) => a.id + '|' + a.name + '|' + a.role + '|' + (a.icon || '')
        + (inWorkbench && a.pendingStart ? '|queued' : '')).join('~~');
      if (sig !== lastAgentsSig) {
        // The roster actually changed — rebuild the option list.
        lastAgentsSig = sig;
        const previous = agentSelect.value || state.selectedAgentId;
        agentSelect.replaceChildren();
        for (const agent of agents) {
          const option = document.createElement('option');
          option.value = agent.id;
          option.textContent = agent.role ? agent.name + ' (' + agent.role + ')' : agent.name;
          if (inWorkbench && agent.pendingStart) option.textContent += ' · Queued';
          agentSelect.appendChild(option);
        }
        agentSelect.value = state.selectedAgentId || previous || '';
      } else if (state.selectedAgentId && agentSelect.value !== state.selectedAgentId) {
        // Roster unchanged — only sync the selected value. Do NOT rebuild the <select>: during active
        // work there are many state pushes per second, and replaceChildren() on each one wipes an open
        // dropdown (you'd see only the selected agent until activity calmed down).
        agentSelect.value = state.selectedAgentId;
      }
    }

    function renderMode() {
      const mode = state.mode === 'plan' ? 'plan' : 'act';
      planMode.classList.toggle('active', mode === 'plan');
      actMode.classList.toggle('active', mode === 'act');
      planMode.setAttribute('aria-pressed', mode === 'plan' ? 'true' : 'false');
      actMode.setAttribute('aria-pressed', mode === 'act' ? 'true' : 'false');
    }

    // Incremental render: reuse existing DOM nodes keyed by item identity so a state update doesn't
    // rebuild the whole transcript (no flicker, no perf cliff on long chats), and only stick to the
    // bottom when the user is already there (don't yank them down while they read history).
    let nodeByKey = new Map();
    let lastRenderedAgentId = null;
    let disableAutoScroll = false;
    let bottomSettleTimers = [];
    let bottomSettleTop = null;
    let previousTranscriptHeight = transcript.clientHeight;
    const AUTO_SCROLL_RESUME_PX = 10;

    function bottomGap(height = transcript.clientHeight) {
      return transcript.scrollHeight - transcript.scrollTop - height;
    }

    function isNearBottom(threshold = 48, height) {
      return bottomGap(height) < threshold;
    }

    function updateBackToLatest() {
      backToLatest.hidden = !state.selectedAgentId || !!firstUseState()
        || !!(state.repair && state.repair !== 'missing-credential')
        || bottomSettleTop !== null
        || isNearBottom(disableAutoScroll ? AUTO_SCROLL_RESUME_PX : undefined);
    }

    function shouldAutoScroll(wasNearBottom) {
      return !disableAutoScroll && wasNearBottom;
    }

    function onTranscriptResize() {
      const height = transcript.clientHeight;
      // Shrinking the viewport can open a gap even when the reader did not scroll.
      if (height < previousTranscriptHeight && shouldAutoScroll(isNearBottom(undefined, previousTranscriptHeight))) {
        pinTranscriptToBottom('auto');
      }
      previousTranscriptHeight = height;
      updateBackToLatest();
    }

    function clearBottomSettleTimers() {
      for (const timer of bottomSettleTimers) clearTimeout(timer);
      bottomSettleTimers = [];
      bottomSettleTop = null;
      updateBackToLatest();
    }

    function pinTranscriptToBottom(behavior) {
      if (disableAutoScroll) return;
      const top = transcript.scrollHeight;
      try {
        if (typeof transcript.scrollTo === 'function') {
          transcript.scrollTo({ top, behavior: behavior || 'auto' });
        } else {
          transcript.scrollTop = top;
        }
      } catch {
        transcript.scrollTop = top;
      }
      if (bottomSettleTop !== null) bottomSettleTop = transcript.scrollTop;
    }

    function scheduleBottomSettle(smooth) {
      if (disableAutoScroll) return;
      clearBottomSettleTimers();
      pinTranscriptToBottom(smooth ? 'smooth' : 'auto');
      bottomSettleTop = transcript.scrollTop;
      const settle = () => {
        // A timer can run before the browser dispatches the scroll event.
        onTranscriptScroll();
        if (bottomGap() > 1) pinTranscriptToBottom('auto');
      };
      bottomSettleTimers = [
        setTimeout(settle, 40),
        setTimeout(settle, 70),
        setTimeout(() => {
          settle();
          clearBottomSettleTimers();
        }, 500),
      ];
    }

    // Called by the pacing layer after each animation-frame paint of the live tail. A paced paint adds at
    // most a few words, so measuring nearness after it stays inside the threshold; a reader who scrolled
    // up is still respected through shouldAutoScroll.
    function onPacedPaint() {
      if (shouldAutoScroll(isNearBottom())) pinTranscriptToBottom('auto');
      updateBackToLatest();
    }

    function handleToolCardToggle(open) {
      if (open) {
        disableAutoScroll = true;
        clearBottomSettleTimers();
        return;
      }
      disableAutoScroll = false;
      scheduleBottomSettle(false);
    }

    function onTranscriptWheel(event) {
      if (event.deltaY < 0) {
        disableAutoScroll = true;
        clearBottomSettleTimers();
      }
    }

    function onTranscriptScroll() {
      const top = transcript.scrollTop;
      // Smooth following moves down. Growth widens the gap without moving up,
      // and a clamp after shrinkage leaves the viewport at the new bottom.
      if (bottomSettleTop !== null && top < bottomSettleTop && bottomGap() > 1) {
        disableAutoScroll = true;
        clearBottomSettleTimers();
        return;
      }
      if (bottomSettleTop !== null) bottomSettleTop = top;
      if (isNearBottom(AUTO_SCROLL_RESUME_PX)) {
        disableAutoScroll = false;
      }
    }

${WEBVIEW_TRANSCRIPT_RENDERER_SOURCE}

    // The control inside the transcript that has focus, the item that holds it, and the nearest holder with an id.
    function transcriptFocusAnchor(control) {
      const active = control || document.activeElement;
      if (!active || active === document.body || active === transcript || !transcript.contains(active)) return null;
      // The PM reminder renderer keeps its own focus across updates.
      if (typeof pmLive !== 'undefined' && pmLive?.contains(active)) return null;
      let item = active;
      while (item && item.parentNode !== transcript) item = item.parentNode;
      let holder = active.parentNode;
      while (holder && holder !== transcript && !holder.id) holder = holder.parentNode;
      return {
        active,
        label: active.textContent || '',
        holderId: holder && holder !== transcript ? holder.id : '',
        index: item ? Array.prototype.indexOf.call(transcript.children, item) : -1,
      };
    }

    function transcriptFocusables(root) {
      return Array.from(root.querySelectorAll('button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
        .filter((el) => !el.disabled && !el.hidden);
    }

    // Focus goes back where it was, or to what took its place, without scrolling. Nothing is taken back when the person
    // moved focus somewhere else meanwhile, and nothing is pulled into a page that does not hold focus: then the place
    // is kept for when the page gets focus back by itself with focus still lost.
    var pendingTranscriptFocus = null;
    function restoreTranscriptFocus(keep) {
      if (!keep) {
        // Nothing in the transcript holds focus now. A place kept for a page without focus stays kept across later
        // renders (audit of 15d5c3e3, F1), following its card when that is rebuilt, until it is used or superseded.
        if (pendingTranscriptFocus) {
          pendingTranscriptFocus = keptTranscriptFocus(pendingTranscriptFocus);
          return;
        }
        // v0.9.104 (ROADMAP item 4): focus is on the page itself, and the person's place is known (the control they
        // pressed, or what took its place): focus goes there, as when the pressed control itself had focus.
        if (!keptTabStart || inspectorCloseRequested || !onPageItself()) return;
        keptTabStart = keptTranscriptFocus(keptTabStart);
        if (keptTabStart && (typeof document.hasFocus !== 'function' || document.hasFocus())) {
          keptTabStart.target.focus({ preventScroll: true });
        }
        return;
      }
      pendingTranscriptFocus = null;
      // A close of Edit history this page asked for owns focus until the host's closing state (finishInspectorClose).
      if (inspectorCloseRequested) return;
      const now = document.activeElement;
      if (now && now !== document.body && now !== keep.active) return;
      if (now === keep.active && keep.active.isConnected) return;
      const target = transcriptFocusTarget(keep);
      if (!target) return;
      keptTabStart = { keep, target };
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
        pendingTranscriptFocus = { keep, target };
        return;
      }
      target.focus({ preventScroll: true });
    }

    // A kept place after another render: the same target while it is still in the transcript, else what took its place
    // (the rebuilt card's control, the card, or the item now in its place); nothing when focus went somewhere else.
    function keptTranscriptFocus(pending) {
      const now = document.activeElement;
      if (now && now !== document.body) return null;
      if (pending.target.isConnected && transcript.contains(pending.target)) return pending;
      const keep = Object.assign({}, pending.keep, { active: pending.target, label: pending.target.textContent || '' });
      const target = transcriptFocusTarget(keep);
      return target ? { keep, target } : null;
    }

    // The control that was focused, if it is still shown; else the same card's button with the same label, or its first
    // one (Grant access becomes Continue), or the card itself; else the item now in the place of the one that went.
    function transcriptFocusTarget(keep) {
      const shown = (el) => !!el && el.isConnected && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
      const itself = (el) => {
        if (!shown(el)) return null;
        if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
        return el;
      };
      if (keep.active.isConnected && transcript.contains(keep.active)) return shown(keep.active) ? keep.active : null;
      const holder = keep.holderId ? document.getElementById(keep.holderId) : null;
      if (holder && transcript.contains(holder)) {
        const controls = transcriptFocusables(holder).filter(shown);
        return controls.find((el) => (el.textContent || '') === keep.label) || controls[0] || itself(holder);
      }
      const items = transcript.children;
      if (keep.index < 0 || !items.length) return null;
      return itself(items[Math.min(keep.index, items.length - 1)]);
    }
    // The page got focus back by itself: the kept place, once, if focus is still lost and the place is still shown.
    // v0.9.104 (ROADMAP item 4): else the person's place (keptTabStart), if focus is on the page itself.
    function restorePendingTranscriptFocus() {
      const pending = pendingTranscriptFocus || keptTabStart;
      pendingTranscriptFocus = null;
      if (!pending || inspectorCloseRequested) return;
      const kept = keptTranscriptFocus(pending);
      if (!kept) return;
      keptTabStart = kept;
      kept.target.focus({ preventScroll: true });
    }
    window.addEventListener('focus', restorePendingTranscriptFocus);

    // v0.9.104 (ROADMAP item 4, the field run of 63c4c353): after Continue, focus was on the page itself, so Tab started
    // at Earlier results at the top and the chat scrolled there. The person's place is the transcript control they
    // pressed, then what a render put focus on in its place; it is kept until they move on (a pointer press anywhere, or
    // focus on anything else). While it is kept and focus is on the page itself, whatever took focus from it: a render
    // or the page's getting focus back puts focus there, and Tab and Shift+Tab start from there.
    var keptTabStart = null;
    function onPageItself() {
      const now = document.activeElement;
      return !now || now === document.body || now === document.documentElement;
    }
    // A control in the transcript the person pressed (a click, or Enter or Space on it) is their place from now on.
    function keepPressedPlace(event) {
      const control = event && event.target && typeof event.target.closest === 'function'
        ? event.target.closest('button, a[href], summary, input, select, textarea, [tabindex]')
        : null;
      const keep = control ? transcriptFocusAnchor(control) : null;
      keptTabStart = keep ? { keep, target: control } : null;
    }
    function resumeTabFromKeptPlace(event) {
      if (!event || event.key !== 'Tab' || event.defaultPrevented || !keptTabStart || !onPageItself()) return;
      keptTabStart = keptTranscriptFocus(keptTabStart);
      if (keptTabStart) keptTabStart.target.focus({ preventScroll: true });
    }
    function dropKeptTabStart(event) {
      if (!keptTabStart) return;
      if (event && event.type === 'focusin' && (event.target === keptTabStart.target || event.target === document.body)) return;
      keptTabStart = null;
    }
    window.addEventListener('keydown', resumeTabFromKeptPlace, true);
    window.addEventListener('pointerdown', dropKeptTabStart, true);
    window.addEventListener('focusin', dropKeptTabStart, true);
    transcript.addEventListener('click', keepPressedPlace, true);

    // The first item the person can see, where it sits in the transcript's window, and the scroll offset.
    function transcriptViewAnchor() {
      const box = transcript.getBoundingClientRect();
      const top = box.top;
      const children = Array.from(transcript.children);
      for (let index = 0; index < children.length; index++) {
        const node = children[index];
        const rect = node.getBoundingClientRect();
        if (rect.bottom <= top) continue;
        // v0.9.104 (ROADMAP item 4; audit of f6f1af11): the items after it on screen, which hold the place when it is
        // replaced.
        const after = [];
        for (let next = index + 1; next < children.length && after.length < 30; next++) {
          const nextTop = children[next].getBoundingClientRect().top;
          if (nextTop >= box.bottom) break;
          after.push({ node: children[next], offset: nextTop - top });
        }
        return { node, offset: rect.top - top, scrollTop: transcript.scrollTop, after };
      }
      return { node: null, offset: 0, scrollTop: transcript.scrollTop, after: [] };
    }

    // The same item at the same place; when that item was replaced, the first item after it that is still shown, at its
    // place; only when none is, the same scroll offset.
    function restoreTranscriptView(keep) {
      const held = keep.node && keep.node.isConnected && keep.node.parentNode === transcript
        ? keep
        : (keep.after || []).find((entry) => entry.node && entry.node.isConnected && entry.node.parentNode === transcript);
      if (held) {
        const moved = held.node.getBoundingClientRect().top - transcript.getBoundingClientRect().top - held.offset;
        const target = transcript.scrollTop + moved;
        if (Math.abs(transcript.scrollTop - target) >= 1) transcript.scrollTop = target;
        return;
      }
      if (transcript.scrollTop !== keep.scrollTop) transcript.scrollTop = keep.scrollTop;
    }

    function coalesceReadToolRuns(items) {
      const out = [];
      let run = [];
      const flush = () => {
        if (run.length === 1) {
          out.push(run[0]);
        } else if (run.length > 1) {
          const first = run[0];
          const last = run[run.length - 1];
          out.push({
            kind: 'toolGroup',
            key: String(first.seq ?? first.id) + ':' + String(last.seq ?? last.id) + ':' + run.map((t) => t.id + ':' + t.phase + ':' + t.ok + ':' + String(t.completedAt || '')).join('|'),
            seq: first.seq,
            ts: first.ts,
            category: first.category,
            tools: run,
          });
        }
        run = [];
      };
      for (const item of items || []) {
        if (isCoalescableTool(item)) {
          if (run.length && run[0].category !== item.category) {
            flush();
          }
          run.push(item);
        } else {
          flush();
          out.push(item);
        }
      }
      flush();
      return out;
    }

    function isCoalescableTool(item) {
      return item &&
        item.kind === 'tool' &&
        (item.category === 'read' || item.category === 'list' || item.category === 'edit' || item.category === 'run') &&
        item.phase !== 'use' &&
        !item.notRunReason &&
        item.ok !== false;
    }

    function toolGroupTitle(tools) {
      const counts = new Map();
      for (const tool of tools || []) {
        counts.set(tool.name, (counts.get(tool.name) || 0) + 1);
      }
      const category = tools && tools[0] ? tools[0].category : '';
      if (category === 'edit') {
        return 'Changed ' + tools.length + ' item' + (tools.length === 1 ? '' : 's');
      }
      if (category === 'run') {
        return 'Ran ' + tools.length + ' command' + (tools.length === 1 ? '' : 's');
      }
      if (category === 'list') {
        const folders = counts.get('list_dir') || 0;
        const agents = counts.get('list_agents') || 0;
        const parts = [];
        if (folders) parts.push(folders + ' folder' + (folders === 1 ? '' : 's'));
        if (agents) parts.push(agents + ' teammate' + (agents === 1 ? '' : 's'));
        for (const [name, count] of counts.entries()) {
          if (name === 'list_dir' || name === 'list_agents') continue;
          parts.push(count + ' ' + name);
        }
        return 'Listed ' + (parts.length ? parts.join(', ') : ((tools || []).length + ' items'));
      }
      const parts = [];
      const files = counts.get('read_file') || 0;
      const folders = counts.get('list_dir') || 0;
      if (files) parts.push(files + ' file' + (files === 1 ? '' : 's'));
      if (folders) parts.push(folders + ' folder' + (folders === 1 ? '' : 's'));
      for (const [name, count] of counts.entries()) {
        if (name === 'read_file' || name === 'list_dir') continue;
        parts.push(count + ' ' + name);
      }
      return 'Read ' + (parts.length ? parts.join(', ') : ((tools || []).length + ' items'));
    }

    // Kept as a small compatibility seam for existing transcript tests and read-only groups.
    function readGroupTitle(tools) {
      return toolGroupTitle(tools);
    }

    // A duration is a measured pair, never a value inferred from when this DOM node happened to render. The time
    // people took to decide while the call was open is in that pair and in no clock: the duration leaves it out and
    // the card names it, as the turn's footer does.
    function measuredToolTiming(tool) {
      const startedMs = Date.parse(String(tool && tool.ts || ''));
      const completedMs = Date.parse(String(tool && tool.completedAt || ''));
      if (!Number.isFinite(startedMs) || !Number.isFinite(completedMs) || completedMs < startedMs) return undefined;
      const humanWaitMs = Math.min(completedMs - startedMs, Math.max(0, Number(tool.humanWaitMs) || 0));
      return {
        startedAt: tool.ts, completedAt: tool.completedAt, durationMs: completedMs - startedMs - humanWaitMs,
        ...(humanWaitMs > 0 ? { humanWaitMs } : {}),
      };
    }

    function formatMeasuredDuration(durationMs) {
      return (Math.max(0, durationMs) / 1000).toFixed(1) + 's';
    }

    function humanWaitText(timing) {
      return timing.humanWaitMs ? ' · human approval ' + formatMeasuredDuration(timing.humanWaitMs) + ' excluded' : '';
    }

    function measuredToolGroupTiming(tools) {
      const timings = (tools || []).map(measuredToolTiming);
      if (!timings.length || timings.some((timing) => !timing)) return { complete: false };
      const startedMs = Math.min(...timings.map((timing) => Date.parse(timing.startedAt)));
      const completedMs = Math.max(...timings.map((timing) => Date.parse(timing.completedAt)));
      const spanMs = Math.max(0, completedMs - startedMs);
      // Waits of calls that ran one after another add up. Calls that overlapped may have waited on the same decision,
      // so only the longest of their waits is certain to be in the span once.
      const ordered = [...timings].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      const sequential = ordered.every((timing, index) => index === 0
        || Date.parse(timing.startedAt) >= Date.parse(ordered[index - 1].completedAt));
      const waits = timings.map((timing) => timing.humanWaitMs || 0);
      const humanWaitMs = Math.min(spanMs, sequential ? waits.reduce((sum, wait) => sum + wait, 0) : Math.max(...waits));
      return { complete: true, spanMs: spanMs - humanWaitMs, ...(humanWaitMs > 0 ? { humanWaitMs } : {}) };
    }

    const TOOL_ICON_BY_NAME = {
      read_file: { codicon: 'file', fallback: '▤' },
      list_dir: { codicon: 'folder', fallback: '□' },
      list_agents: { codicon: 'organization', fallback: '♙' },
      write_file: { codicon: 'new-file', fallback: '+' },
      apply_edit: { codicon: 'edit', fallback: '✎' },
      apply_patch: { codicon: 'edit', fallback: '✎' },
      delete_file: { codicon: 'trash', fallback: '×' },
      delete_dir: { codicon: 'trash', fallback: '×' },
      search_files: { codicon: 'search', fallback: '⌕' },
      fetch_url: { codicon: 'globe', fallback: '◎' },
      run_command: { codicon: 'terminal', fallback: '›_' },
      check_command: { codicon: 'clock', fallback: '◷' },
      kill_command: { codicon: 'debug-stop', fallback: '■' },
      run_checks: { codicon: 'beaker', fallback: '✓' },
      assign_task: { codicon: 'organization', fallback: '⇄' },
      assign_task_async: { codicon: 'organization', fallback: '⇄' },
      await_tasks: { codicon: 'clock', fallback: '◷' },
      broadcast: { codicon: 'broadcast', fallback: '↗' },
      send_message: { codicon: 'comment-discussion', fallback: '◌' },
      memory_note: { codicon: 'notebook', fallback: '▧' },
      load_skill: { codicon: 'book', fallback: '▤' },
      read_skill_file: { codicon: 'book', fallback: '▤' },
      update_todos: { codicon: 'checklist', fallback: '☑' },
      Read: { codicon: 'file', fallback: '▤' },
      Write: { codicon: 'new-file', fallback: '+' },
      Edit: { codicon: 'edit', fallback: '✎' },
      Bash: { codicon: 'terminal', fallback: '›_' },
      Agent: { codicon: 'organization', fallback: '⇄' },
      ToolSearch: { codicon: 'search', fallback: '⌕' },
    };
    const TOOL_ICON_BY_CATEGORY = {
      read: { codicon: 'file', fallback: '▤' },
      edit: { codicon: 'edit', fallback: '✎' },
      run: { codicon: 'terminal', fallback: '›_' },
      mcp: { codicon: 'plug', fallback: '◌' },
      tool: { codicon: 'tools', fallback: '◆' },
    };
    const TOOL_ICON_FALLBACK = { codicon: 'tools', fallback: '◆' };

    function toolIconSpec(tool) {
      return TOOL_ICON_BY_NAME[tool && tool.name] || TOOL_ICON_BY_CATEGORY[tool && tool.category] || TOOL_ICON_FALLBACK;
    }

    function toolIcon(tool) {
      const spec = toolIconSpec(tool);
      const node = document.createElement('span');
      node.className = 'tool-icon codicon codicon-' + spec.codicon;
      node.dataset.codicon = '$(' + spec.codicon + ')';
      node.dataset.fallback = spec.fallback;
      node.title = '$(' + spec.codicon + ')';
      node.setAttribute('aria-label', node.title);
      return node;
    }

    let livenessTimer;
    const delegationStalledAfterMs = ${DELEGATION_STALLED_AFTER_MS};

    function elapsedSeconds(startedAt) {
      const started = Date.parse(String(startedAt || ''));
      if (!Number.isFinite(started)) return 0;
      return Math.max(0, Math.floor((Date.now() - started) / 1000));
    }

    function elapsedNode(startedAt) {
      const node = document.createElement('span');
      node.className = 'elapsed';
      node.dataset.elapsedStart = String(startedAt || '');
      node.textContent = elapsedSeconds(startedAt) + 's';
      return node;
    }

    function updateLivenessClock() {
      for (const node of transcript.querySelectorAll('[data-native-subagent]')) {
        node.textContent = describeNativeSubagent(JSON.parse(node.dataset.nativeSubagent), Date.now());
      }
      for (const node of transcript.querySelectorAll('[data-elapsed-start]')) {
        node.textContent = elapsedSeconds(node.dataset.elapsedStart) + 's';
      }
      for (const node of transcript.querySelectorAll('[data-delegation-live="true"]')) {
        node.textContent = delegationLiveStatus({
          startedAt: node.dataset.startedAt,
          updatedAt: node.dataset.updatedAt,
          stepCount: Number(node.dataset.stepCount || 0),
          waitingOn: node.dataset.waitingOn || '',
        });
      }
    }

    function clearLivenessClock() {
      if (livenessTimer !== undefined) {
        clearInterval(livenessTimer);
        livenessTimer = undefined;
      }
    }

    function syncLivenessClock() {
      const hasLiveness = !!document.getElementById('thinking-indicator')
        || !!transcript.querySelector('[data-delegation-live="true"]');
      if (hasLiveness && !(typeof document !== 'undefined' && document.hidden)) {
        if (livenessTimer === undefined) {
          updateLivenessClock();
          livenessTimer = setInterval(() => {
            const stick = shouldAutoScroll(isNearBottom());
            updateLivenessClock();
            if (stick) pinTranscriptToBottom('auto');
          }, 1000);
        }
      } else {
        clearLivenessClock();
      }
    }

    function pendingTool(items) {
      for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index];
        if (item && item.kind === 'tool' && item.phase === 'use') return item;
      }
      return undefined;
    }

    function currentLiveness(items) {
      const agentId = state.selectedAgentId;
      if (!agentId) return undefined;
      if (state.queuedStart) return { queuedStart: state.queuedStart };
      // A coordinator that has dispatched is idle on purpose: it ended its turn and the work is elsewhere.
      // Nothing was rendered for that state, so a crew hard at work looked exactly like a crew that stopped.
      if (!state.runningAgentIds.includes(agentId)) {
        const out = (state.delegatingOut || {})[agentId] || [];
        return out.length > 0 ? { delegations: out } : undefined;
      }
      // The phase is the host's observation. Nothing here infers one from which events have reached the view.
      const phase = state.turnPhases && state.turnPhases[agentId];
      // Both clocks count what the finished turn will report: the time a person takes to decide is in neither,
      // so the turn clock stands still while a decision is open and the phase clock resumes where it stopped.
      const turnStartedAt = phase
        ? clockStart(phase, phase.activeMs, phase.turnStartedAt)
        : (state.turnStartedAt && state.turnStartedAt[agentId]);
      const phaseStartedAt = phase ? clockStart(phase, phase.phaseActiveMs, phase.phaseStartedAt) : undefined;
      if (phase && phase.providerStopping) return { label: 'Waiting for Codex to stop', turnStartedAt };
      if (phase && phase.approvalPending) {
        return {
          label: 'Working: waiting for your approval',
          startedAt: phase.approvalStartedAt || phase.phaseStartedAt,
          turnPausedMs: Number(phase.activeMs) || 0,
        };
      }
      if (phase && phase.accessPending) return { label: 'Working: waiting for your access', turnStartedAt };
      if (phase && phase.reconnecting) return { label: 'Reconnecting', turnStartedAt };
      const tool = pendingTool(items);
      if (phase && phase.phase === 'compacting') {
        return { label: 'Working: compacting the conversation', startedAt: phaseStartedAt, turnStartedAt };
      }
      if (phase && phase.phase === 'native-subagent' && phase.nativeSubagent) {
        return { label: describeNativeSubagent(phase.nativeSubagent, Date.now()), nativeSubagent: phase.nativeSubagent, turnStartedAt };
      }
      if (phase && phase.phase === 'tool') {
        // The time beside the label is the host's tool phase, not a card's own start, which would count a
        // decision the person made inside the call. A tool is named only when that time is its own: one call
        // in this tool phase. When calls overlapped the time belongs to none of them, and the line says so.
        const label = phase.phaseToolCalls === 1
          ? (tool ? 'Working: running ' + toolTarget(tool) : 'Working: running a tool')
          : 'Working: tool work, ' + phase.openTools + (phase.openTools === 1 ? ' call open' : ' calls open');
        return { label, startedAt: phaseStartedAt, turnStartedAt };
      }
      if (phase) {
        const quietSeconds = phase.lastActivityAt ? elapsedSeconds(phase.lastActivityAt) : 0;
        if (quietSeconds >= 20) return { label: 'No response for ' + quietSeconds + ' s' + unstreamedToolNote(phase), turnStartedAt };
        return { label: turnPhaseLabel(phase), startedAt: phaseStartedAt, turnStartedAt };
      }
      // No phase has been reported for this turn yet: the card is all there is to go by.
      if (tool) {
        return { label: 'Running ' + toolTarget(tool), startedAt: tool.ts, turnStartedAt };
      }
      const sel = selectedAgent();
      // No phase has been reported for this turn yet. 'Working' claims nothing about the model.
      const label = sel && sel.backend === 'claude' && sel.status === 'starting'
        ? 'Starting Claude…'
        : 'Working';
      return { label, startedAt: turnStartedAt, turnStartedAt };
    }

    // Silence after a request is a wait for the provider. It is never labelled as thinking: the host shows
    // reasoning only when the provider sent a reasoning event.
    function turnPhaseLabel(phase) {
      if (phase.preparingTool) return toolInputLabel(phase.toolInput);
      if (phase.phase === 'provider-wait') return 'Working: waiting for ' + (phase.provider || 'the provider') + unstreamedToolNote(phase);
      if (phase.phase === 'reasoning') return 'Working: thinking';
      if (phase.phase === 'responding') return 'Working: writing a reply';
      return 'Working: preparing the request';
    }

    // v0.9.99: while the model writes a tool call's arguments (for a file write, the file itself): the tool, the
    // target file once its name has arrived, and the amount so far. The host refreshes this once a second.
    function toolInputLabel(input) {
      if (!input || typeof input !== 'object') return 'Working: preparing a tool call';
      const what = input.target ? 'writing ' + input.target : input.tool ? 'preparing ' + input.tool : 'preparing a tool call';
      const bytes = Number(input.bytes) || 0;
      return 'Working: ' + what + (bytes > 0 ? ' · ' + formatToolInputBytes(bytes) + ' so far' : '');
    }

    function formatToolInputBytes(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    // A route that sends a tool call only once it is complete shows nothing while the model writes one. Say so,
    // so a long quiet stretch is not read as a stall.
    function unstreamedToolNote(phase) {
      return phase && phase.toolInputNotStreamed ? ' · this route does not show progress while the model writes a tool call' : '';
    }

    function toolTarget(tool) {
      const title = String(tool.title || tool.name);
      return tool.category === 'run' ? title.replace(/^Run\\s+/, '') : title;
    }

    // The instant a clock would have started to show a time the host reported now: the host gave that time as
    // of one instant, and it has grown by the time since.
    function clockStart(phase, activeMs, fallback) {
      const observedAt = Date.parse(String(phase.observedAt || ''));
      if (!Number.isFinite(observedAt) || typeof activeMs !== 'number') return fallback;
      return new Date(observedAt - activeMs).toISOString();
    }

    function livenessIndicator(liveness) {
      const node = document.createElement('div');
      node.className = 'thinking';
      node.id = 'thinking-indicator';
      if (liveness.queuedStart) {
        renderQueuedStart(node, liveness.queuedStart);
        return node;
      }
      if (liveness.delegations) {
        // One clock per teammate on one line. The shared ticker already updates every [data-elapsed-start]
        // node in the transcript, so several run without any new timing machinery.
        liveness.delegations.forEach((delegation, index) => {
          if (index > 0) {
            const separator = document.createElement('span');
            separator.className = 'thinking-label';
            separator.textContent = '; ';
            node.appendChild(separator);
          }
          const who = document.createElement('span');
          who.className = 'thinking-label';
          who.textContent = 'delegating to ' + delegation.agentName + ', ';
          node.append(who, elapsedNode(delegation.startedAt));
        });
        const dots = document.createElement('span');
        dots.className = 'dots';
        dots.append(document.createElement('span'), document.createElement('span'), document.createElement('span'));
        node.appendChild(dots);
        return node;
      }
      const label = document.createElement('span');
      label.className = 'thinking-label';
      label.textContent = liveness.label + (liveness.startedAt ? ' – ' : '');
      if (liveness.nativeSubagent) label.dataset.nativeSubagent = JSON.stringify(liveness.nativeSubagent);
      const dots = document.createElement('span');
      dots.className = 'dots';
      dots.append(document.createElement('span'), document.createElement('span'), document.createElement('span'));
      node.appendChild(label);
      if (liveness.startedAt) node.appendChild(elapsedNode(liveness.startedAt));
      // The phase clock restarts at each phase; the turn clock beside it never does. While a person is deciding
      // it shows the turn time reached so far and does not move.
      if (typeof liveness.turnPausedMs === 'number') {
        const turn = document.createElement('span');
        turn.className = 'thinking-label';
        turn.textContent = ' · turn ' + Math.floor(liveness.turnPausedMs / 1000) + 's (paused)';
        node.appendChild(turn);
      } else if (liveness.turnStartedAt && liveness.turnStartedAt !== liveness.startedAt) {
        const turn = document.createElement('span');
        turn.className = 'thinking-label';
        turn.textContent = ' · turn ';
        node.append(turn, elapsedNode(liveness.turnStartedAt));
      }
      node.appendChild(dots);
      const phase = (state.turnPhases || {})[state.selectedAgentId];
      if (phase && phase.progressSummary) {
        const progress = document.createElement('div');
        progress.className = 'live-progress-summary';
        progress.style.whiteSpace = 'pre-wrap';
        progress.textContent = phase.progressSummary;
        node.appendChild(progress);
      }
      return node;
    }

    function renderQueuedStart(node, queued) {
      const headline = document.createElement('div');
      headline.textContent = queued.headline;
      const guidance = document.createElement('div');
      guidance.textContent = queued.guidance;
      const actions = document.createElement('div');
      const action = (label, message) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'queued-start-action';
        button.textContent = label;
        button.addEventListener('click', () => vscode.postMessage(message));
        return button;
      };
      for (const agent of queued.idleAgents) {
        actions.append(action('Stop ' + agent.name, { command: 'stopIdleForQueuedStart', agentId: agent.id }));
      }
      actions.append(action('Open setting', { command: 'openConcurrentAgentSetting' }));
      node.append(headline, guidance);
      if (queued.busyNote) {
        const note = document.createElement('div');
        note.textContent = queued.busyNote;
        node.append(note);
      }
      node.append(actions);
    }

    // A running card counts what the turn's clocks count. While a person decides on the only call in flight the card
    // says so instead of counting, and when that call is the tool phase's only one its time is the host's phase
    // time, which leaves the decision out. Calls that overlap each count their own span.
    function runningToolFacts(tool) {
      const phase = state.turnPhases && state.turnPhases[state.selectedAgentId];
      const running = (projectedRows()).filter((item) => item && item.kind === 'tool' && item.phase === 'use');
      const alone = !!phase && phase.phase === 'tool' && phase.openTools === 1
        && running.length === 1;
      const measured = alone && phase.phaseToolCalls === 1;
      if ((measured || (alone && tool.category === 'run')) && phase.approvalPending) {
        return { label: 'Waiting for your approval' };
      }
      return { label: 'Running', start: measured ? clockStart(phase, phase.phaseActiveMs, tool.ts) : tool.ts };
    }
    function fillRunningToolState(stateNode, tool) {
      const facts = runningToolFacts(tool);
      stateNode.dataset.runningTool = String(tool.id);
      stateNode.replaceChildren();
      if (facts.label !== 'Running') stateNode.textContent = facts.label;
      else stateNode.append('Running – ', elapsedNode(facts.start));
    }

    function empty(text) {
      const node = document.createElement('div');
      node.className = 'empty';
      node.textContent = text;
      return node;
    }

    // v0.9.106 (first use): with no agent the Chat is a goal box. The page shows what the host projects and names the
    // person's action; it decides nothing. Send checks the connection; only a start button creates agents and sends.
    const FIRST_USE_TEXT_LIMIT = ${FIRST_USE_TEXT_LIMIT};
    const PAGE_CONTAINER = '${container}';
    let firstUseDraftTimer;
    let firstUseBlockKey = '';
    let lastFirstUseHandover = -1;

    function firstUseState() {
      return state.firstUse && state.firstUse.active ? state.firstUse : null;
    }

    function renderComposerDock() {
      const firstUse = firstUseState();
      const hideDock = !!firstUse && (firstUse.phase !== 'task' || state.firstUseInWorkbench === true);
      if (composerDock.hidden === hideDock) return;
      // Keep send and draft notices in view even when the controls are out of the page's focus order.
      if (hideDock) firstUseComposerStatuses.appendChild(composerStatuses);
      else composerShell.insertBefore(composerStatuses, firstUseNotice);
      composerDock.hidden = hideDock;
      if (!hideDock) autoGrow();
    }

    function scheduleFirstUseDraft() {
      clearTimeout(firstUseDraftTimer);
      firstUseDraftTimer = setTimeout(flushFirstUseDraft, 300);
    }

    function flushFirstUseDraft() {
      if (firstUseDraftTimer === undefined) return;
      clearTimeout(firstUseDraftTimer);
      firstUseDraftTimer = undefined;
      vscode.postMessage({ command: 'firstUseDraft', text: input.value.slice(0, FIRST_USE_TEXT_LIMIT) });
    }

    function postFirstUseAction(action, fields) {
      flushFirstUseDraft();
      vscode.postMessage({ command: 'firstUseAction', page: initialProjection.page, action, ...fields });
    }

    function chooseFirstUseTask() {
      clearTimeout(firstUseDraftTimer);
      firstUseDraftTimer = undefined;
      postFirstUseAction('continue', { text: input.value.slice(0, FIRST_USE_TEXT_LIMIT) });
    }

    function renderFirstUseMode() {
      const firstUse = firstUseState();
      const wasFirstUse = document.body.classList.contains('first-use');
      document.body.classList.toggle('first-use', !!firstUse);
      document.body.classList.toggle('first-use-task', firstUse?.phase === 'task');
      // The goal box's cap differs in first use; measure the box again when the mode changes.
      if (wasFirstUse !== !!firstUse) autoGrow();
      // The goal box shows the host's copy of the goal unless this page holds an edit not yet sent to the host.
      const taskText = firstUse?.phase === 'task' && firstUse.taskKind && firstUse.taskKind !== 'own' ? '' : firstUse?.text;
      if (firstUse && firstUseDraftTimer === undefined && input.value !== taskText) {

        input.value = taskText;
        autoGrow();
      }
      applyFirstUseHandover();
      renderFirstUseNotice();
      renderFirstUseReady();
    }
    // The message box's cap follows the Chat's height, so the box is measured again when the Chat is resized.
    window.addEventListener('resize', () => { autoGrow(); if (autonomyMenu && !autonomyMenu.hidden) setAutonomyMenuOpen(true, false); });

    // An unsent goal handed to the message box of the agent it belongs to. Only the page named by the host takes it,
    // and only into an empty box: a newer draft of that agent is kept, and the goal then stays as an unsent goal.
    function applyFirstUseHandover() {
      const handover = state.firstUse && state.firstUse.handover;
      if (!handover || handover.container !== PAGE_CONTAINER) return;
      if (handover.agentId !== state.selectedAgentId || handover.revision === lastFirstUseHandover) return;
      lastFirstUseHandover = handover.revision;
      const existing = draftsByAgent[handover.agentId];
      const applied = !existing || !existing.text.trim() || existing.text === handover.text;
      if (applied && input.value !== handover.text) {

        input.value = handover.text;
        autoGrow();
        persistUiState(handover.agentId);
      }
      vscode.postMessage({ command: 'firstUseHandover', revision: handover.revision, applied });
    }

    function renderFirstUseNotice() {
      if (!firstUseNotice) return;
      const firstUse = state.firstUse;
      const unsent = firstUse && !firstUse.active ? firstUse.unsent : undefined;
      const error = firstUse && !firstUse.active ? firstUse.error : undefined;
      if (!unsent && !error) {
        firstUseNotice.hidden = true;
        firstUseNotice.replaceChildren();
        return;
      }
      const parts = [];
      if (error) {
        const line = document.createElement('div');
        line.className = 'fu-error';
        line.textContent = error;
        parts.push(line);
      }
      if (unsent) {
        const line = document.createElement('div');
        line.textContent = 'Unsent goal from your first task: ';
        const quote = document.createElement('span');
        quote.className = 'fu-quote';
        quote.textContent = unsent.text.length > 160 ? unsent.text.slice(0, 160) + '…' : unsent.text;
        line.appendChild(quote);
        const move = document.createElement('button');
        move.type = 'button';
        move.className = 'fu-link';
        move.textContent = 'Move to message box';
        move.addEventListener('click', () => postFirstUseAction('move-unsent'));
        line.append(' ', move);
        parts.push(line);
      }
      firstUseNotice.replaceChildren(...parts);
      firstUseNotice.hidden = false;
    }

    function renderFirstUseReady() {
      if (!firstUseReady) return;
      const kind = state.firstUse?.readyStrip;
      firstUseReady.hidden = !kind;
      const pm = mainContact();
      const name = pm?.name || 'Project Manager';
      const key = JSON.stringify([kind, name]);
      if (key === firstUseReady.dataset.rendered) return;
      firstUseReady.dataset.rendered = key;
      if (!kind) { firstUseReady.replaceChildren(); return; }
      const text = document.createElement('p');
      text.setAttribute('role', 'status');
      text.append(fuText('strong', kind === 'team' ? 'Your team is ready.' : 'Solo is ready.'));
      if (kind === 'team' && pm) text.append(name === 'Project Manager' ? ' Talk to your ' : ' Talk to ', fuText('strong', name), '. It brings in the rest of the team.');
      if (kind === 'solo') text.append(' Talk to it here.');
      text.append(' Keys and models are in Settings.');
      const buttons = document.createElement('div');
      buttons.className = 'fu-row';
      buttons.append(fuCommand('Show sidebar', 'firstUseShowSidebar', 'fu-button fu-secondary'),
        fuCommand('Open Settings', 'firstUseOpenSettings', 'fu-button fu-secondary'),
        fuButton('Got it', 'dismiss-ready', 'fu-link'));
      firstUseReady.replaceChildren(text, buttons);
    }

    function fuButton(label, action, className, fields) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.textContent = label;
      button.dataset.firstUseAction = action;
      if (fields && fields.connectionId) button.dataset.connectionId = fields.connectionId;
      button.addEventListener('click', () => postFirstUseAction(action, fields));
      return button;
    }

    function fuText(tag, text, className) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      node.textContent = text;
      return node;
    }

    function fuIcon(name) {
      const paths = {
        terminal: 'M2 4h20v16H2z M6 9l3 3-3 3m7 0h5',
        key: 'M8 19a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM10.8 12.2 20 3M16 7l3 3M13 10l2 2',
        plus: 'M12 4v16M4 12h16',
        book: 'M12 6c-3-2-6-2-10-1v14c4-1 7-1 10 1 3-2 6-2 10-1V5c-4-1-7-1-10 1v14',
        bug: 'M8 6l-2-3m10 3 2-3M3 9l4 2m14-2-4 2M3 18l4-2m14 2-4-2M2 13h5m10 0h5M12 5a5 5 0 0 0-5 5v5a5 5 0 0 0 10 0v-5a5 5 0 0 0-5-5zm0 7v8',
        chart: 'M3 3v18h18M8 16v-4m5 4V8m5 8V5',
        chat: 'M3 4h18v12H9l-6 5z',
      };
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'fu-icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.6');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', paths[name]);
      svg.appendChild(path);
      return svg;
    }

    function fuChoice(node, icon, title, detail) {
      const copy = document.createElement('span');
      copy.className = 'fu-copy';
      copy.append(fuText('strong', title), fuText('small', detail, 'fu-note'));
      node.textContent = '';
      node.append(fuIcon(icon), copy);
    }

    function fuCommand(label, command, style = 'fu-link') {
      const button = fuText('button', label, style);
      button.type = 'button';
      button.addEventListener('click', () => vscode.postMessage({ command, page: initialProjection.page }));
      return button;
    }

    function firstUseHeader(phase, busy, taskChosen) {
      const header = document.createElement('header');
      const steps = document.createElement('ol');
      steps.className = 'fu-steps';
      steps.setAttribute('aria-label', 'Setup steps');
      const names = ['Task', 'Connect', 'Start'];
      const hints = ['Choose a task.', 'Choose how to connect.', 'Review your task and team.'];
      const current = ['task', 'connect', 'start'].indexOf(phase);
      names.forEach((name, index) => {
        const item = document.createElement('li');
        const canGoBack = index < current || (index === 1 && current === 0);
        const complete = index < current && (index !== 0 || taskChosen);
        const step = canGoBack
          ? fuButton('', index === 0 ? 'change-task' : 'change-connection', 'fu-step')
          : fuText('span', '', 'fu-step');
        const number = fuText('span', complete ? '✓' : String(index + 1), 'fu-step-number');
        number.setAttribute('aria-hidden', 'true');
        step.append(number, fuText('span', name, 'fu-step-name'));
        if (complete) item.className = 'fu-done';
        if (canGoBack) {
          step.disabled = !!busy;
          step.setAttribute('aria-label', name + (complete ? ', completed' : ''));
        } else {
          item.setAttribute('aria-label', name);
          if (index === current) item.setAttribute('aria-current', 'step');
        }
        step.title = hints[index];
        item.appendChild(step);
        steps.appendChild(item);
      });
      header.appendChild(steps);
      return header;
    }

    function firstUseBrand() {
      const logo = document.createElement('img');
      logo.src = ${jsonForScript(firstUseLogo)};
      logo.alt = '';
      return logo;
    }

    const firstUseTasks = [
      ['project', 'book', 'Explain this project', 'See the project without connecting.'],
      ['bug', 'bug', 'Find and fix a bug', 'Investigate a bug and check the fix.'],
      ['spreadsheet', 'chart', 'Turn a spreadsheet into a slide', 'Make an editable chart from your numbers.'],
    ];

    function fuAction(label, action, title, style = 'fu-button fu-secondary', fields, accessibleName) {
      const button = fuButton(label, action, style, fields);
      button.title = title;
      if (accessibleName) button.setAttribute('aria-label', accessibleName);
      return button;
    }

    function fuStatus(text, urgent = false) {
      const status = fuText('p', text, urgent ? 'fu-error' : 'fu-note');
      status.setAttribute('role', urgent ? 'alert' : 'status');
      return status;
    }

    function fuGroup(title, buttons, detail) {
      const row = document.createElement('div');
      row.className = 'fu-connect-group';
      const actions = document.createElement('div');
      actions.className = 'fu-row';
      actions.append(...buttons);
      const heading = fuText('h3', title);
      if (detail) {
        const copy = fuText('div', '', 'fu-connect-copy');
        copy.append(heading, detail);
        row.classList.add('fu-connect-detail');
        row.append(copy, actions);
      } else row.append(heading, actions);
      return row;
    }

    function firstUseConnect(section, firstUse) {
      const options = firstUse.connections || [];
      const keys = ['unode', 'roam', 'openrouter'].map(id => options.find(option => option.id === id)).filter(Boolean);
      const ready = options.filter(option => option.installCommand ? option.usable
        : option.status === 'saved' || option.status === 'environment');
      const preferred = options.find(option => option.preferred && !option.installCommand && !ready.includes(option));
      const clis = options.filter(option => option.installCommand)
        .sort((a, b) => Number(b.status === 'found') - Number(a.status === 'found'));
      const connection = firstUse.connection?.label || 'this connection';
      const pane = document.createElement('div');
      pane.className = 'fu-connect-pane';
      const withId = (option) => ({ connectionId: option.id });
      const paste = firstUse.pasteKey;
      const retry = firstUse.keySaveFailed;
      const secondary = 'fu-button fu-secondary';
      const keyLinks = [];
      const keyPageId = firstUse.keyPageConnectionId;
      if (keyPageId) keyLinks.push(fuAction('Create a key', 'create-key-page', 'Open the provider’s key page.',
        secondary, { connectionId: keyPageId }));
      if (keyPageId === 'unode') keyLinks.push(fuAction('Add funds', 'add-funds-page', 'Open the provider’s funding page.',
        secondary, { connectionId: keyPageId }));
      if (ready.length) {
        const group = fuGroup('Use an existing connection', ready.map(option => {
          const source = option.installCommand ? 'Ready' : option.status === 'saved' ? 'Saved key' : 'Key from your environment';
          const button = fuAction('', 'connect', 'Use this connection and return.', secondary, withId(option),
            'Use ' + option.label + ' (' + source.toLowerCase() + ')');
          button.append(fuText('strong', option.label), fuText('small', source, 'fu-key-source'));
          return button;
        }));
        group.classList.add('fu-existing');
        pane.appendChild(group);
      }

      if (firstUse.checking) pane.appendChild(fuStatus('Checking ' + connection + '…'));
      if (!firstUse.checking && retry) {
        const provider = options.find(option => option.id === retry.id)?.label || connection;
        pane.appendChild(fuGroup(provider, [
          fuAction('Paste ' + provider + ' key', retry.retryRepair ? 'repair' : 'paste-key',
            'Reopen the secure key box.', 'fu-button', retry.retryRepair ? undefined : withId(retry)),
          ...keyLinks,
        ], fuStatus('We couldn’t save your API key. Paste it again.', true)));
      } else if (firstUse.connectionCheckFailed) {
        pane.appendChild(fuGroup(connection, [
          fuAction('Try again', 'retry-connection', 'Repeat this connection check.', 'fu-button'),
          ...(paste ? [fuAction('Paste ' + paste.label + ' key', 'paste-key', 'Open the secure key box.', secondary, withId(paste))] : []),
          ...keyLinks,
        ], fuStatus(firstUse.error, true)));
      } else if (paste) {
        const style = firstUse.canRetryConnection ? secondary : 'fu-button';
        pane.appendChild(fuGroup(paste.label, [
          fuAction('Paste ' + paste.label + ' key', 'paste-key', 'Open the secure key box.', style, withId(paste)),
          ...keyLinks,
        ], fuStatus(firstUse.openingWebsite ? 'Opening the provider’s website…'
          : firstUse.error ? 'Paste your API key here.' : 'The provider’s website is open. Paste your API key when you return.')));
      } else if (!firstUse.checking && !firstUse.error) {
        const repair = firstUse.repair;
        const missing = clis.find(option => option.id === firstUse.installCli);
        if (repair?.cli || missing) {
          const tool = clis.find(option => option.id === repair?.cli)?.label || missing?.label || connection;
          const signIn = repair?.kind === 'cli-login';
          const issue = repair?.cliIssue || (missing ? 'missing' : 'failed');
          const detail = signIn ? (repair.outside ? 'Run the sign-in command in the terminal, then check again.' : 'Sign in to continue.')
            : issue === 'missing' ? 'We couldn’t find it on this computer.'
            : issue === 'version' ? 'Update it to continue.' : 'We couldn’t start it. Choose a program or check again.';
          const buttons = [];
          if (signIn && !repair.outside) buttons.push(fuAction('Sign in', 'repair', 'Open the sign-in terminal.', 'fu-button'));
          if (!signIn && issue !== 'failed') buttons.push(fuAction((issue === 'version' ? 'Update ' : 'Install ') + tool,
            'cli-instructions', 'Open the official instructions.', 'fu-button'));
          if (!signIn) buttons.push(fuAction('Choose program…', 'choose-program', 'Choose from the programs on this computer.',
            issue === 'failed' ? 'fu-button' : secondary));
          buttons.push(fuAction('Check again', 'check-program', 'Check the current connection.',
            signIn && repair.outside ? 'fu-button' : secondary));
          pane.appendChild(fuGroup(tool, buttons, fuStatus(detail)));
        } else if (repair) {
          const needsKey = repair.kind === 'set-api-key' || repair.kind === 'unode-onboarding';
          const needsModel = repair.kind === 'choose-model';
          const openSettings = repair.kind === 'open-providers';
          const detail = repair.missingKey ? (repair.outside ? 'Add your API key in Settings, then check again.'
            : 'Add your ' + connection + ' API key in Settings.')
            : repair.outside ? 'Check again after reviewing your settings.'
            : needsKey ? 'Add your ' + connection + ' API key to continue.'
              : needsModel ? 'Choose a model to continue.'
                : openSettings ? 'Review your connection in Settings.' : 'We couldn’t connect. Try again.';
          const buttons = [fuAction(repair.outside ? 'Check again' : needsKey ? 'Paste ' + connection + ' key'
            : needsModel ? 'Choose a model…' : openSettings ? 'Open Settings' : 'Try again',
            'repair', repair.outside ? 'Repeat this connection check.' : needsKey ? 'Open the secure key box.'
              : needsModel ? 'Open the model picker.' : openSettings ? 'Open this provider’s settings.' : 'Repeat this connection check.', 'fu-button')];
          buttons.push(...keyLinks);
          pane.appendChild(fuGroup(connection, buttons, fuStatus(detail)));
        } else if (preferred) {
          pane.appendChild(fuGroup('Your selected connection', [
            fuAction(preferred.label, 'connect', 'Check this connection or show its setup.', secondary, withId(preferred),
              'Set up ' + preferred.label),
          ]));
        }
      }

      pane.append(
        fuGroup('New here? Sign up', keys.filter(option => option.website && option.id !== 'openrouter').map(option =>
          fuAction(option.label, 'provider-website', 'Open the provider’s signup page.',
            option.id === 'unode' && !paste && !retry && !firstUse.repair && !firstUse.installCli && !firstUse.error
              && !ready.length && !clis.some(cli => cli.status === 'found') ? 'fu-button' : secondary, withId(option),
            'Sign up for ' + option.label))),
        fuGroup('I have a key', [
          ...keys.map(option => fuAction(option.label, 'paste-key', 'Open the secure key box.', secondary, withId(option),
            'Paste your ' + option.label + ' key')),
          fuAction('Add my own provider', 'other-service', 'Use another OpenAI-compatible service.', secondary,
            undefined, 'Add my own provider'),
        ]),
        fuGroup('Use a coding tool', clis.map(option => {
          const button = fuAction(option.label, 'connect', 'Check the tool or show its setup.', secondary, withId(option),
            'Check or set up ' + option.label);
          button.dataset.cli = option.id;
          if (option.status === 'found' && !option.usable) button.appendChild(fuText('small', 'Found', 'fu-key-source'));
          return button;
        })),
      );
      section.appendChild(pane);
    }

    let overviewFocusTask = false;

    function renderProjectOverview(section, firstUse) {
      if (firstUse.taskKind !== 'project' || firstUse.workspace === 'folder') return;
      const overview = firstUse.overview;
      const card = fuText('section', '', 'fu-card fu-overview');
      card.setAttribute('aria-label', 'Project overview');
      card.setAttribute('aria-live', 'polite');
      const actions = fuText('div', '', 'fu-overview-actions');
      const action = (label, name, hint) => actions.appendChild(fuAction(label, name, hint, 'fu-button fu-secondary'));
      const note = (text) => card.appendChild(fuText('p', text, 'fu-note'));
      if (!overview) {
        note('Your task is saved.');
        action('Show project overview', 'overview-show', 'Read the workspace folder again.');
      } else if (overview.kind === 'choose') {
        note('Choose a folder to describe.');
        action('Choose folder…', 'overview-choose', 'Pick a workspace folder.');
      } else if (overview.kind === 'loading') {
        note('Reading ' + overview.folder + '…');
      } else {
        const facts = overview.facts;
        if (facts.kind === 'empty') {
          note('This folder is empty. You can write your own task.');
          const own = fuText('button', 'Write your own task', 'fu-button fu-secondary');
          own.type = 'button';
          own.addEventListener('click', () => {
            if (firstUse.phase === 'task') input.focus();
            else {
              overviewFocusTask = true;
              postFirstUseAction('change-task');
            }
          });
          actions.appendChild(own);
        } else if (facts.kind === 'unreadable') {
          card.appendChild(fuText('h3', 'Project overview · ' + overview.folder));
          note('We couldn’t read this folder. You can still choose a task.');
          action('Try again', 'overview-show', 'Retry the local overview.');
        } else {
          renderProjectFacts(card, overview.folder, facts, note);
        }
        if (firstUse.phase === 'start' && overview.teamFolder) note('The team will work in ' + overview.teamFolder + '.');
        if (overview.canChoose) action('Choose folder…', 'overview-choose', 'Pick a workspace folder.');
      }
      if (actions.children.length) card.appendChild(actions);
      section.appendChild(card);
    }

    function renderProjectFacts(card, folder, facts, note) {
      const labels = [['Word file', 'Word files'], ['spreadsheet', 'spreadsheets'], ['slide file', 'slide files']];
      const counts = facts.office.flatMap((count, index) => count ? [count + ' ' + labels[index][count === 1 ? 0 : 1]] : []);
      if (!facts.description && !facts.folders.length && !facts.commands.length && !counts.length) {
        card.appendChild(fuText('p', facts.partial
          ? 'No description or start commands found in the first 160 items checked.'
          : 'No description or start commands found.'));
        return;
      }
      card.appendChild(fuText('h3', 'Project overview · ' + folder));
      const fact = (label, value) => {
        const row = fuText('div', '', 'fu-overview-fact');
        row.append(fuText('strong', label), ...value);
        card.appendChild(row);
      };
      if (facts.description) fact('Description (' + facts.description.source + ')', [fuText('span', facts.description.text)]);
      if (facts.folders.length) fact('Folders (top level)', [fuText('span', facts.folders.join(', '))]);
      if (facts.commands.length) {
        fact('Start commands (' + facts.commands[0].source + ')', facts.commands.map(command => {
          const row = fuText('div', '', 'fu-overview-command');
          row.append(fuText('code', command.invocation), fuText('code', command.text, 'fu-note'));
          return row;
        }));
      }
      if (counts.length) card.appendChild(fuText('p', counts.join(', ')));
      if (facts.partial) note('Counts show only the first 160 items checked.');
    }

    let renderedFirstUsePhase;
    let firstUseRoleFocus;
    function firstUseRoleButton(row, label, action, hint, className, fields) {
      const button = fuText('button', label, className || 'fu-link');
      button.type = 'button';
      button.title = hint;
      button.dataset.firstUseAction = action;
      button.dataset.roleIndex = String(row.roleIndex);
      button.setAttribute('aria-label', label + ' for ' + row.label);
      button.addEventListener('click', () => {
        if (button.disabled) return;
        firstUseRoleFocus = row.roleIndex;
        postFirstUseAction(action, { roleIndex: row.roleIndex, ...(fields ? fields() : {}) });
      });
      return button;
    }

    function renderFirstUseRoleEditor(row, editor, defaultId) {
      const panel = document.createElement('div');
      panel.className = 'fu-role-editor';
      const connection = document.createElement('select');
      const model = document.createElement('input');
      model.type = 'text';
      model.maxLength = 512;
      model.placeholder = 'Enter a model';
      connection.setAttribute('aria-label', 'Connection for ' + row.label);
      model.setAttribute('aria-label', 'Model for ' + row.label);
      if (editor.connectionId && !editor.connections.some(choice => choice.id === editor.connectionId)) {
        const unavailable = fuText('option', 'Unavailable connection');
        unavailable.value = editor.connectionId;
        unavailable.disabled = true;
        connection.appendChild(unavailable);
      }
      for (const choice of editor.connections) {
        const option = fuText('option', choice.label);
        option.value = choice.id;
        connection.appendChild(option);
      }
      connection.value = editor.connectionId;
      model.value = editor.model;
      const connectionLabel = fuText('label', '');
      connectionLabel.append(fuText('span', 'Connection'), connection);
      const modelLabel = fuText('label', '');
      modelLabel.append(fuText('span', 'Model'), model);
      const tools = fuText('div', '', 'fu-row');
      const actions = fuText('div', '', 'fu-row');
      const fields = () => ({ connectionId: connection.value, model: model.value.trim() });
      const apply = firstUseRoleButton(row, 'Apply', 'role-apply', 'Save this role on the plan.', 'fu-button', fields);
      const browse = firstUseRoleButton(row, 'Browse models…', 'role-browse', 'Open model choices for this connection.', 'fu-link', fields);
      const reason = fuText('small', '', 'fu-note fu-role-detail');
      reason.id = 'fu-role-edit-status-' + row.roleIndex;
      apply.setAttribute('aria-describedby', reason.id);
      const update = () => {
        const available = editor.connections.some(choice => choice.id === connection.value);
        apply.disabled = !available || (!!connection.value && !model.value.trim());
        browse.disabled = !available || !(connection.value || defaultId);
        reason.textContent = !available ? 'Choose an available connection.' :
          apply.disabled ? 'Enter a model or browse models.' : '';
        apply.title = reason.textContent || 'Save this role on the plan.';
        reason.hidden = !reason.textContent;
      };
      const resetModel = () => {
        model.value = editor.connections.find(choice => choice.id === connection.value)?.model || '';
        update();
      };
      connection.addEventListener('change', resetModel);
      model.addEventListener('input', () => {
        if (!connection.value && defaultId) connection.value = defaultId;
        update();
      });
      tools.append(firstUseRoleButton(row, 'Connect another…', 'role-connect', 'Set up another connection for this role.', 'fu-link', fields), browse);
      actions.append(apply, firstUseRoleButton(row, 'Cancel', 'role-cancel', 'Return to the plan with the prior choice.'));
      panel.append(connectionLabel, modelLabel, tools, reason, actions);
      update();
      return { panel, connection };
    }

    function renderFirstUseStart(section, firstUse, busy) {
      const focusTargets = new Map();
      const secondary = 'fu-button fu-secondary';
      const goal = fuText('div', '', 'fu-goal');
      const task = fuText('div', '', 'fu-row');
      task.append(fuText('small', 'Your task', 'fu-note'),
        fuAction('Change task', 'change-task', 'Open Task with this goal.', 'fu-link'));
      const fallback = fuText('div', '', 'fu-row');
      const roles = firstUse.roles || [];
      const defaultMissing = firstUse.defaultMissing;
      const defaultLabel = firstUse.connection?.label;
      const needsConnection = defaultMissing && firstUse.teamBlocked && firstUse.teamBlocked === firstUse.soloBlocked
        && firstUse.workspace !== 'folder' && !firstUse.roleEditor;
      const summary = fuText('strong', firstUse.text.trim(), 'fu-task-summary');
      summary.title = summary.textContent;
      goal.append(task, summary);
      if (!needsConnection) {
        fallback.append(fuText('span', 'Default connection' + (defaultLabel && !defaultMissing ? ' · ' + defaultLabel : ''), 'fu-note'),
          fuAction('Change', 'change-connection', 'Open Connect for the default.', 'fu-link'));
        goal.appendChild(fallback);
      }
      section.appendChild(goal);
      renderProjectOverview(section, firstUse);
      const plan = fuText('div', '', 'fu-card fu-plan');
      const planHead = fuText('div', '', 'fu-row fu-plan-head');
      planHead.appendChild(fuText('h3', 'Starter Team'));
      if (firstUse.canMixConnections && !busy && !firstUse.roleEditor) {
        planHead.appendChild(fuAction('Use my other connections too', 'mix-connections',
          'Use your other connections for roles you have not set.', 'fu-link'));
      }
      plan.appendChild(planHead);
      const roleDescriptions = {
        pm: 'Your main contact.', generalist: 'Does the work.', reviewer: 'Checks the work.', solo: 'Works alone, outside the team.',
      };
      const hasOverrides = roles.some(row => row.usesDefault === false);
      const status = busy ? firstUse.roleBrowsing ? 'Choosing a model…'
        : firstUse.checking ? 'Checking your connections…' : 'Starting your task…' : '';
      const teamReason = status || firstUse.teamBlocked;
      const soloReason = status || firstUse.soloBlocked;
      for (const row of roles) {
        const item = fuText('div', '', 'fu-role');
        item.setAttribute('role', 'group');
        const problem = needsConnection && row.usesDefault ? '' : row.problem;
        item.setAttribute('aria-label', row.label + (row.usesDefault ? ', uses default' : '') + (row.problem ? '. ' + row.problem : ''));
        const name = fuText('div', '', 'fu-role-name');
        name.appendChild(fuText('strong', row.label));
        if (problem) {
          const note = fuText('p', '', 'fu-error fu-role-problem');
          const sign = fuText('span', '!');
          sign.setAttribute('aria-hidden', 'true');
          note.append(sign, fuText('span', row.problemSummary || problem));
          name.appendChild(note);
        }
        name.appendChild(fuText('small', roleDescriptions[row.roleKey], 'fu-note'));
        const assignment = fuText('div', '');
        if (row.connectionLabel) {
          assignment.appendChild(fuText('span', row.connectionLabel, 'fu-tag'));
          if (row.model) assignment.append(fuText('span', ' · '), fuText('code', row.model));
        }
        if (hasOverrides && row.usesDefault) assignment.appendChild(fuText('small', 'Uses default', 'fu-note'));
        if (row.unchecked) assignment.appendChild(fuText('small', 'Connection will be checked at Start.', 'fu-note'));
        const rowActions = fuText('div', '', 'fu-row fu-role-actions');
        const repairStyle = !busy && row.problem && row.problem === teamReason && row.problem === soloReason ? 'fu-button' : secondary;
        if (row.repair === 'trust') {
          const trust = fuCommand('Manage Workspace Trust', 'firstUseManageTrust', 'fu-link');
          trust.title = 'Review trust for this folder in VS Code.';
          trust.setAttribute('aria-label', 'Manage Workspace Trust for ' + row.label);
          rowActions.appendChild(trust);
        } else if (row.repair === 'model') {
          rowActions.appendChild(firstUseRoleButton(row, 'Choose a model…', 'role-repair', 'Open this role’s model choices.', repairStyle));
        } else if (row.repair && problem) {
          rowActions.appendChild(firstUseRoleButton(row, 'Fix connection', 'role-repair', 'Open Connect for this choice.', repairStyle));
        }
        const edit = firstUseRoleButton(row, 'Edit', 'edit-role', 'Edit this role here.');
        edit.setAttribute('aria-expanded', String(firstUse.roleEditor?.roleIndex === row.roleIndex));
        rowActions.appendChild(edit);
        focusTargets.set(row.roleIndex, edit);
        item.append(name, assignment, rowActions);
        if (firstUse.roleEditor?.roleIndex === row.roleIndex) {
          const editor = renderFirstUseRoleEditor(row, firstUse.roleEditor, firstUse.plan?.connectionId);
          focusTargets.set(row.roleIndex, editor.connection);
          item.appendChild(editor.panel);
        }
        plan.appendChild(item);
      }
      section.appendChild(plan);
      const options = fuText('div', '', 'fu-row fu-plan-actions');
      const sharedReason = teamReason && teamReason === soloReason;
      const begin = (label, action, hint, blocked, primary) => {
        const control = fuText('div', '');
        control.title = blocked || hint;
        const button = fuButton(label, action, 'fu-button fu-page-action' + (primary ? '' : ' fu-secondary'),
          { offerId: firstUse.startOfferId });
        button.title = control.title;
        button.disabled = !!blocked;
        if (blocked) button.setAttribute('aria-describedby', sharedReason ? 'fu-start-blocked' : 'fu-' + action + '-blocked');
        control.appendChild(button);
        return control;
      };
      if (needsConnection) {
        options.appendChild(fuAction('Connect an AI', 'change-connection', 'Open the default connection setup.', 'fu-button fu-page-action'));
        section.appendChild(options);
        section.appendChild(fuText('p', 'Choose a default connection to continue.', 'fu-note fu-plan-note'));
        return focusTargets;
      }
      options.append(begin('Start with a team', 'start-team', 'Start this task with the team shown.', teamReason, !teamReason),
        begin('Start with one agent', 'start-solo', 'Start this task with Solo.', soloReason, !!teamReason && !soloReason));
      section.appendChild(options);
      const showReason = (text, id) => {
        const note = fuStatus(text);
        note.classList.add('fu-plan-note');
        note.id = id;
        section.appendChild(note);
      };
      if (sharedReason) {
        showReason(teamReason, 'fu-start-blocked');
      } else {
        if (teamReason) showReason('Team: ' + teamReason, 'fu-start-team-blocked');
        if (soloReason) showReason('One agent: ' + soloReason, 'fu-start-solo-blocked');
      }
      section.appendChild(fuText('p', 'A team uses more model calls than one agent.', 'fu-note fu-plan-note'));
      return focusTargets;
    }

    function renderFirstUseBlock(firstUse) {
      if (state.firstUseInWorkbench) {
        if (firstUseBlockKey === 'workbench' && transcript.firstChild?.className === 'first-use-block') return;
        const section = document.createElement('section');
        section.className = 'first-use-block';
        section.append(fuText('p', 'Setup is open in Workbench.', 'fu-note'),
          fuCommand('Show Workbench', 'firstUseShowWorkbench', 'fu-button fu-secondary'));
        transcript.replaceChildren(section);
        firstUseBlockKey = 'workbench';
        return;
      }
      const busy = firstUse.starting || firstUse.checking || firstUse.roleBrowsing;
      const taskReturn = firstUse.connectReturn;
      const taskChosen = !!firstUse.taskKind && !!firstUse.text.trim()
        && (firstUse.phase !== 'connect' || taskReturn?.kind !== 'task' || taskReturn.resume === true);
      const key = JSON.stringify([firstUse.phase, taskChosen, firstUse.taskKind, firstUse.savedOwnTask, firstUse.connectionReady,
        firstUse.phase === 'task' ? !!firstUse.text.trim() : firstUse.text, firstUse.connection, firstUse.hasUsableConnection,
        firstUse.repair, firstUse.error, firstUse.returning,
        firstUse.suggestions, firstUse.checking, firstUse.starting, firstUse.roleBrowsing, firstUse.connections, firstUse.keyPageConnectionId,
        firstUse.pasteKey, firstUse.openingWebsite, firstUse.installCli, firstUse.keySaveFailed, firstUse.canRetryConnection,
        firstUse.connectionCheckFailed,
        firstUse.workspace, firstUse.startOfferId, firstUse.connectReturn, firstUse.roles, firstUse.roleEditor,
        firstUse.teamBlocked, firstUse.soloBlocked, firstUse.overview]);
      if (key === firstUseBlockKey && transcript.firstChild?.className.startsWith('first-use-block')) return;
      const active = document.activeElement;
      const focusWasInside = !!active && transcript.contains(active) && active !== transcript;
      const phaseChanged = renderedFirstUsePhase !== firstUse.phase;
      renderedFirstUsePhase = firstUse.phase;
      firstUseBlockKey = key;
      const section = document.createElement('section');
      section.className = 'first-use-block';
      section.className += ' fu-onboarding fu-' + firstUse.phase;
      section.setAttribute('aria-label', 'Your first task');
      section.appendChild(firstUseHeader(firstUse.phase, busy, taskChosen));
      if (firstUse.returning) {
        const back = document.createElement('div');
        back.className = 'fu-card';
        const load = fuButton(firstUse.returning.label, 'load-team', firstUse.phase === 'start' ? 'fu-button fu-secondary' : 'fu-button', { offerId: firstUse.returning.id });
        const other = fuButton('Other saved teams…', 'other-teams', 'fu-link');
        load.title = 'Load ' + firstUse.returning.label.replace(/^Load your team: /, '') + '.';
        other.title = 'Choose a saved team.';
        load.disabled = other.disabled = !!busy;
        back.append(fuText('p', 'Use a team you saved before.', 'fu-note'), load, other);
        section.appendChild(back);
      }
      const heading = fuText('h2', firstUse.phase === 'connect' ? 'Choose your AI'
        : firstUse.phase === 'task' ? 'What should we do first?'
          : firstUse.teamBlocked && firstUse.soloBlocked && !firstUse.roleEditor ? 'Almost ready' : 'Ready to start');
      heading.id = 'firstUseHeading';
      heading.tabIndex = -1;
      if (firstUse.phase === 'task') {
        const hero = document.createElement('div');
        hero.className = 'fu-task-hero';
        hero.append(heading, firstUseBrand());
        section.appendChild(hero);
      } else section.appendChild(heading);
      if (firstUse.workspace) {
        const missing = firstUse.workspace === 'folder';
        const card = document.createElement('div');
        card.className = 'fu-card fu-workspace';
        card.appendChild(fuText('p', missing ? 'Open a folder for this task.'
          : 'This folder is in Restricted Mode. You can view the project overview.'));
        const command = fuCommand(missing ? 'Open Folder' : 'Manage Workspace Trust',
          missing ? 'firstUseOpenFolder' : 'firstUseManageTrust', firstUse.phase === 'start' ? 'fu-button fu-secondary' : 'fu-button');
        command.title = missing ? 'Choose a folder in VS Code.' : 'Review trust for this folder in VS Code.';
        command.addEventListener('click', flushFirstUseDraft, { capture: true });
        if (missing && firstUse.text.trim()) {
          const copy = fuText('button', 'Copy task', 'fu-link');
          copy.type = 'button';
          copy.title = 'Copy your task to the clipboard.';
          const status = fuStatus('');
          copy.addEventListener('click', () => {
            const text = firstUse.phase === 'task' && firstUse.taskKind === 'own' ? input.value : firstUse.text;
            void writeChatClipboard(text).then(
              () => { status.textContent = 'Task copied.'; },
              () => { status.textContent = 'We couldn’t copy your task. Try again.'; });
          });
          card.append(fuText('p', 'Copy task before opening a folder.', 'fu-note'), copy, status);
        }
        card.appendChild(command);
        section.appendChild(card);
      }
      if (firstUse.phase === 'connect') {
        const toPlan = firstUse.connectReturn && firstUse.connectReturn.kind !== 'task';
        const back = fuAction(toPlan ? 'Back to team plan' : 'Back to task', 'back', 'Return with your choices saved.', 'fu-link fu-back');
        section.appendChild(back);
        if (firstUse.text.trim()) {
          const taskLabel = firstUseTasks.find(([kind]) => kind === firstUse.taskKind)?.[2] || firstUse.text.trim();
          const summary = fuText('p', 'Your task · ' + taskLabel, 'fu-task-summary');
          summary.title = taskLabel;
          section.appendChild(summary);
        }
        if (firstUse.savedOwnTask) section.appendChild(fuText('p', 'Your own task is saved on the Task page.', 'fu-note'));
        renderProjectOverview(section, firstUse);
        firstUseConnect(section, firstUse);
      }
      if (firstUse.phase === 'task') {
        const list = document.createElement('ul');
        list.className = 'fu-suggestions fu-grid';
        list.setAttribute('aria-label', 'Suggestions');
        for (const [kind, icon, title, detail] of firstUseTasks.slice(0, firstUse.suggestions?.length ?? 0)) {
          const item = document.createElement('li');
          const fill = fuAction('', 'choose-' + kind, detail, 'fu-suggestion');
          const art = fuText('span', '', 'fu-art fu-art-' + kind);
          art.setAttribute('aria-hidden', 'true');
          art.appendChild(fuIcon(icon));
          const copy = fuText('span', '', 'fu-copy');
          copy.append(fuText('strong', title), fuText('small', detail, 'fu-note'));
          fill.append(art, copy);
          fill.setAttribute('aria-pressed', String(firstUse.taskKind === kind));
          item.appendChild(fill);
          list.appendChild(item);
        }
        section.appendChild(list);
        renderProjectOverview(section, firstUse);
        if (firstUse.savedOwnTask) {
          const restore = fuAction('Restore my task', 'restore-own-task', 'Put your saved text back in the task box.', 'fu-link fu-task-link');
          restore.addEventListener('click', () => input.focus());
          section.append(fuStatus('Your own task is saved.'), restore);
        }
        if (firstUse.checking) section.appendChild(fuStatus('Checking your connections…'));
        if (firstUse.error) {
          section.appendChild(fuAction('Choose a connection', 'change-connection', 'Open Connect with this task.', 'fu-link fu-task-link'));
        } else {
          if (firstUse.connectionReady) section.appendChild(fuStatus(firstUse.connectionReady + ' is ready.'));
          else if (!firstUse.hasUsableConnection && !firstUse.checking) {
            section.appendChild(fuText('p', 'Connect an AI when you’re ready.', 'fu-note'));
          }
          section.appendChild(fuAction('Connect your AI first', 'change-connection', 'Open connection setup.', 'fu-link fu-task-link'));
        }
      }
      const roleFocus = firstUse.phase === 'start' ? renderFirstUseStart(section, firstUse, busy) : undefined;
      if (firstUse.error && !firstUse.connectionCheckFailed) {
        section.appendChild(fuStatus(firstUse.error, true));
        if (firstUse.canRetryConnection) {
          section.appendChild(fuAction('Try again', 'retry-connection', 'Repeat this connection check.', 'fu-button'));
        }
      }
      // v0.9.106 (setup guide, the Owner's Q1): the footer opens setup options without advancing a step.
      const guide = document.createElement('div');
      guide.className = 'fu-note fu-guide fu-row';
      const guideLink = fuCommand('More setup options', 'firstUseSetupGuide');
      guideLink.title = 'Open the Setup Guide.';
      guideLink.dataset.setupGuide = 'open';
      guide.appendChild(fuAction('Custom team…', 'custom-team', 'Open the team builder.', 'fu-link'));
      guide.appendChild(guideLink);
      section.appendChild(guide);
      if (busy) section.querySelectorAll('button, input, select').forEach(control => { control.disabled = true; });
      transcript.replaceChildren(section);
      if (overviewFocusTask && firstUse.phase === 'task') {
        overviewFocusTask = false;
        updateComposer();
        input.focus();
        return;
      }
      if (roleFocus && !busy) {
        const index = firstUse.roleEditor?.roleIndex ?? firstUseRoleFocus;
        firstUseRoleFocus = undefined;
        const target = roleFocus.get(index);
        if (target && (phaseChanged || focusWasInside || index !== undefined)) {
          target.focus();
          return;
        }
      }
      if (focusWasInside || (phaseChanged && active === input)) heading.focus();
    }

    function repairCard(kind) {
      // The host owns this copy so the visible repair and its polite announcement cannot drift.
      const copy = state.repairCopy;
      if (!copy) return empty('Finish setup before sending a task.');
      const card = document.createElement('section');
      card.className = 'repair';
      const title = document.createElement('h2');
      title.textContent = copy.title;
      const detail = document.createElement('p');
      detail.textContent = copy.detail;
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = copy.action;
      action.addEventListener('click', () => vscode.postMessage({ command: 'repairAction', kind }));
      card.append(title, detail, action);
      return card;
    }

    function mainContact() {
      const managers = (state.agents || []).filter(agent => agent.role === 'pm');
      return managers.length === 1 ? managers[0] : undefined;
    }

    function teammateHint(member, pm) {
      const node = document.createElement('div');
      node.className = 'fu-main-contact fu-teammate';
      const name = pm.name === 'Project Manager' ? 'the Project Manager' : pm.name;
      const choice = document.createElement('div');
      choice.className = 'fu-choice';
      fuChoice(choice, 'chat', 'Your main contact is ' + name + '.',
        'You can message ' + member.name + ' directly. For most work, ask ' + name + ': it knows the whole task.');
      const button = fuText('button', 'Talk to ' + name, 'fu-button');
      button.type = 'button';
      button.addEventListener('click', () => vscode.postMessage({ command: 'selectAgent', agentId: pm.id }));
      node.append(choice, button);
      return node;
    }

    // First-run nudge shown in the PM's empty chat: the PM orchestrates the whole crew, so for a quick
    // one-off the user can go straight to the standalone Solo agent instead. Deterministic UI (no tokens),
    // with a one-click switch to Solo.
    function pmSoloHint(soloId) {
      const node = document.createElement('div');
      node.className = 'empty pm-hint';
      const base = document.createElement('div');
      base.textContent = 'Your main contact. Say what you want, and it brings in the team.';
      node.appendChild(base);
      if (!soloId) return node;
      const hint = document.createElement('div');
      hint.className = 'solo-hint';
      const tip = document.createElement('div');
      tip.textContent = 'For a quick task in one file, choose Switch to Solo.';
      const btn = document.createElement('button');
      btn.className = 'solo-hint-btn';
      btn.type = 'button';
      btn.textContent = 'Switch to Solo';
      btn.addEventListener('click', () => {
        vscode.postMessage({ command: 'selectAgent', agentId: soloId });
      });
      hint.appendChild(tip);
      hint.appendChild(btn);
      node.appendChild(hint);
      return node;
    }


    let nextClipboardRequest = 0;
    const clipboardRequests = new Map();
    function writeChatClipboard(text) {
      if (typeof text !== 'string' || text.length > ${CHAT_WEBVIEW_PROTOCOL_LIMITS.clipboardText}) return Promise.reject();
      return new Promise((resolve, reject) => {
        const id = ++nextClipboardRequest;
        const timer = setTimeout(() => {
          clipboardRequests.delete(id);
          reject();
        }, 3000);
        clipboardRequests.set(id, { resolve, reject, timer });
        try {
          vscode.postMessage({ command: 'copyChatText', page: initialProjection.page, id, text });
        } catch {
          clearTimeout(timer);
          clipboardRequests.delete(id);
          reject();
        }
      });
    }

    function receiveClipboardResult(message) {
      if (message.page !== initialProjection.page || typeof message.ok !== 'boolean') return;
      const pending = clipboardRequests.get(message.id);
      if (!pending) return;
      clipboardRequests.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve();
      else pending.reject();
    }

    function copyButton(text, label) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = label ? 'copy-msg copy-card' : 'copy-msg';
      btn.title = label || 'Copy reply';
      if (label) btn.setAttribute('aria-label', label);
      btn.textContent = '⧉';
      let reset;
      let baseText;
      let attempt = 0;
      btn.addEventListener('click', async (e) => {
        e.preventDefault?.();
        e.stopPropagation();
        clearTimeout(reset);
        baseText ??= btn.textContent;
        const current = ++attempt;
        btn.textContent = baseText;
        if (label) btn.setAttribute('aria-label', label);
        try {
          await writeChatClipboard(typeof text === 'function' ? text() : text);
          if (current !== attempt) return;
          btn.textContent = '✓';
          if (label) btn.setAttribute('aria-label', label + ': Copied');
        } catch {
          if (current !== attempt) return;
          btn.textContent = 'Copy failed';
          if (label) btn.setAttribute('aria-label', label + ': Copy failed');
        }
        reset = setTimeout(() => {
          btn.textContent = baseText;
          if (label) btn.setAttribute('aria-label', label);
        }, 1200);
      });
      return btn;
    }

    function mdInline(value) {
      return String(value ?? '').replace(/[\\\\\\x60*_{}\\[\\]#|<>~]/g, '\\\\$&');
    }

    function mdField(label, value, shortened) {
      if (value === undefined || value === null || value === '') return '';
      return mdInline(label) + ':\\n' + mdInline(value) + (shortened ? '\\n(shortened by UnodeAi)' : '');
    }

    function mdLiteral(label, value, shortened) {
      if (!value) return '';
      let length = 3;
      for (const match of String(value).matchAll(/\`+/g)) length = Math.max(length, match[0].length + 1);
      const fence = String.fromCharCode(96).repeat(length);
      return label + ':\\n' + fence + '\\n' + value + '\\n' + fence + (shortened ? '\\n(shortened by UnodeAi)' : '');
    }

    function mdJoin(parts) {
      return parts.filter(Boolean).join('\\n\\n');
    }

    function toolFieldCapped(value) {
      return /(?:^|\\r?\\n)\\[detail truncated [1-9]\\d* chars\\]\\s*$|(?:^|\\r?\\n)… \\[(?:output|diff) truncated — [\\d,. \\u00a0\\u202f]+ more characters not kept in the transcript\\]\\s*$/.test(String(value || ''));
    }

    function toolMarkdown(tool) {
      const timing = measuredToolTiming(tool);
      const running = tool.phase === 'use' ? runningToolFacts(tool) : undefined;
      const label = running ? running.label + (running.start && Number.isFinite(Date.parse(running.start)) ? ' – ' + elapsedSeconds(running.start) + 's' : '')
        : finishedToolLabel(tool);
      const summary = tool.summary || tool.name;
      return mdJoin([
        '### ' + mdInline(tool.title || tool.name),
        mdField('Status', label),
        tool.detail !== summary ? mdField('Summary', summary) : '',
        mdInline(toolTimingText(timing)),
        mdLiteral('Input', tool.input),
        mdLiteral('Diff', tool.diff, toolFieldCapped(tool.diff)),
        mdLiteral(tool.category === 'run' ? 'Output' : Array.isArray(tool.detailBlocks) ? 'Markdown preview' : 'Details',
          tool.detail, tool.detailTruncatedChars > 0 || toolFieldCapped(tool.detail)),
      ]);
    }

    function groupMarkdown(group) {
      const tools = group.tools || [];
      const timing = measuredToolGroupTiming(tools);
      return mdJoin(['## ' + mdInline(toolGroupTitle(tools)), mdField('Status', groupTimingLabel(timing)),
        mdField('Timing', groupTimingText(timing)), ...tools.map(toolMarkdown)]);
    }

    function delegationContextSourceLine(source) {
      return [source.kind.replaceAll('-', ' '), source.label, source.location,
        source.bytes.toLocaleString() + ' bytes'].join(' · ');
    }

    function delegationRowMarkdown(item, includeContext = false) {
      const facts = delegationRowFacts(item);
      const capped = value => typeof value === 'string' && value.length >= 160;
      const projected = [item.instruction, item.activity, item.result, item.dispositionReason, item.stopReason];
      const fields = ['Instruction', 'Activity', 'Result', 'Disposition reason', 'Stop reason'];
      const task = facts.taskText;
      const gap = item.taskState?.kind === 'context-gap' ? item.taskState : undefined;
      return mdJoin(['### ' + mdInline(item.agentName), mdField('Status', facts.evidenceBesideAttempt ? item.attemptCard.title : facts.statusText),
        facts.evidenceBesideAttempt ? mdInline(facts.statusText) : '',
        item.inputHeadline ? mdInline(item.inputHeadline.text) : '',
        mdField('Task', task, [gap?.reason, gap?.purpose, ...projected].some(value => capped(value) && task.includes(value))),
        mdField('Scope', facts.scopeText, capped(item.scope)),
        ...(item.attemptCard?.files || []).map(file => mdInline(file.text)),
        ...projected.map((value, index) => value && !task.includes(value) && projected.indexOf(value) === index ? mdField(fields[index], value, capped(value)) : ''),
        includeContext && item.contextSources?.length
          ? ['Context supplied:', ...item.contextSources.map(source => '- ' + mdInline(delegationContextSourceLine(source)))].join('\\n') : '',
      ]);
    }

    function delegationMarkdown(summary) {
      return mdJoin(['## ' + mdInline(delegationTitle(summary)), mdInline(delegationCount(summary)),
        ...(summary.items || []).map(item => delegationRowMarkdown(item))]);
    }

    function sandboxCheckHint() {
      return 'Codex reported a sandbox setup error. The folder owner is one possible cause; this is not a confirmed diagnosis. Optional check: run this read-only command in a Windows PowerShell terminal (VS Code: Terminal > New Terminal):';
    }

    function sandboxCheckCommand(detail) {
      return "(Get-Acl -LiteralPath '" + detail.codexSandboxFolder.replace(/'/g, "''") + "').Owner";
    }

    function noticeMarkdown(message) {
      const detail = message.interruptionDetail;
      return mdJoin([
        message.interruptedReply ? 'Partial reply (turn interrupted)' : message.incompleteReply ? 'Incomplete reply fragment (automatically retried)' : '',
        mdLiteral('Text', message.text),
        message.notice?.count > 1 ? mdField('Identical notices', message.notice.count) : '',
        message.interruption ? mdJoin([
          '### Original error details (sensitive values may be redacted)',
          detail ? mdJoin([mdField('Name', detail.name), mdField('Code', detail.code), mdLiteral('Message', detail.message, detail.message?.length >= 1000)])
            : 'No live error details are retained here. See the local UnodeAi log.',
          'Review logs before sharing. Redaction cannot identify every sensitive value.',
          detail?.codexSandboxFolder ? mdJoin([sandboxCheckHint(), mdLiteral('Read-only check', sandboxCheckCommand(detail))]) : '',
        ]) : '',
        message.compactionSummary ? mdLiteral('What the agent now remembers (a model-written summary, not evidence)', message.compactionSummary) : '',
      ]);
    }

    function repairMarkdown(repair, notice) {
      return mdJoin(['## ' + mdInline(repair.title), mdLiteral('Details', repair.detail),
        notice?.count > 1 ? mdField('Identical notices', notice.count) : '',
        ...(repair.actions || (repair.action ? [repair.action] : [])).map(action => mdField('Action', action.label))]);
    }

    function outcomeHeadline(headline) {
      return (headline || []).map(segment => String(segment?.text || '')).join(' · ');
    }

    function outcomeSectionMarkdown(section, item) {
      const view = item?.view || {};
      const actions = (view.actions || []).filter(action => action?.section === section.title);
      const entries = (item?.entries || []).filter(action => action?.section === section.title);
      return mdJoin(['### ' + mdInline(section.title),
        ...(section.rows || []).map(row => mdField(row.label, outcomeRowValue(row))),
        ...(section.items || []).map(entry => '- ' + mdInline(entry)),
        section.note ? mdInline(section.note) : '',
        ...actions.map(action => mdField('Action', action.label)),
        ...entries.flatMap(entry => [mdField('File', entry.label + (entry.openRefusal ? ': ' + entry.openRefusal : '')),
          ...(entry.actions || []).map(action => mdField('Action', action.label))]),
      ]);
    }

    function earlierReportMarkdown(report, index) {
      return mdJoin(['### ' + mdInline(earlierReportTitle(report, index)), ...(report.sections || []).map(section => outcomeSectionMarkdown(section))]);
    }

    function jobMarkdown(item, name, badge) {
      const view = item.view || {};
      return mdJoin(['## ' + mdInline(name || 'Job outcome'), mdInline(badge || 'Host-observed'),
        mdInline(outcomeHeadline(view.headline)),
        item.notVerifiedAfterRestore ? 'Not verified after restore' : '',
        Number(item.reports) > 1 ? 'Latest of ' + Number(item.reports) + ' reports' : '',
        ...(view.sections || []).map(section => outcomeSectionMarkdown(section, item)),
        ...(item.earlier || []).map(earlierReportMarkdown),
        item.revertFrom ? 'Revert to before this request…' : '',
      ]);
    }

    function earlierResultsMarkdown(item) {
      return mdJoin(['## Earlier results', mdInline(earlierResultsLine(item.cards || [])), ...(item.cards || []).flatMap(card => [
        earlierResultReason(card), card.kind === 'requestSummary' ? jobMarkdown(card, 'Request summary', 'Observed by UnodeAi') : jobMarkdown(card),
      ])]);
    }

    function selectedAgent() {
      return (state.agents || []).find((agent) => agent.id === state.selectedAgentId);
    }

    function renderOutcomeCard(repair, notice) {
      const card = document.createElement('div');
      card.className = 'appr-card outcome-repair ' + repair.state;
      card.id = 'outcome-repair-' + repair.outcomeId;
      const title = document.createElement('div');
      title.className = 'appr-title';
      title.textContent = repair.title;
      const detail = document.createElement('div');
      detail.textContent = repair.detail;
      card.append(title, detail);
      if (repair.expandedDetail) {
        const evidence = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Show details';
        const text = document.createElement('div');
        text.textContent = repair.expandedDetail;
        evidence.append(summary, text);
        card.appendChild(evidence);
      }
      card.appendChild(copyButton(() => repairMarkdown(repair, notice), 'Copy repair notice'));
      const actions = repair.actions || (repair.action ? [repair.action] : []);
      if (actions.length) {
        const row = document.createElement('div');
        row.className = 'appr-actions outcome-actions';
        for (const offered of actions) {
          const action = document.createElement('button');
          action.type = 'button';
          action.textContent = offered.label;
          action.addEventListener('click', () => vscode.postMessage({
            command: 'repairAction', kind: offered.kind, outcomeId: repair.outcomeId,
          }));
          row.appendChild(action);
        }
        card.appendChild(row);
      }
      return card;
    }

    function renderMessage(message) {
      const node = renderMessageContent(message);
      if (!message.notice) return node;
      node.classList.add('dismissible-notice');
      const close = document.createElement('button');
      close.type = 'button'; close.className = 'notice-close'; close.textContent = '×';
      close.setAttribute('aria-label', 'Close this notice'); close.title = 'Close this notice';
      const agentId = state.selectedAgentId;
      close.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        vscode.postMessage({ command: 'dismissNotice', agentId, noticeKey: message.notice.key });
      });
      node.appendChild(close);
      if (message.notice.count > 1) {
        const count = document.createElement('span'); count.className = 'notice-count';
        count.textContent = '×' + message.notice.count;
        count.setAttribute('aria-label', message.notice.count + ' identical notices');
        node.prepend(count);
      }
      return node;
    }

    function renderMessageContent(message) {
      if (message.outcomeCard) return renderOutcomeCard(message.outcomeCard, message.notice);
      if (message.kind === 'historyTrimmed') {
        // v0.9.103 (6.2): one line, never one per message (the Owner, 2026-08-11).
        const line = document.createElement('div');
        line.className = 'history-trimmed';
        line.setAttribute('role', 'note');
        line.textContent = 'Older messages are hidden here.\\nUse UnodeAi: Export Messages to save the team’s most recent messages.';
        return line;
      }
      if (message.kind === 'tool') {
        return renderTool(message);
      }
      if (message.kind === 'toolGroup') {
        return renderToolGroup(message);
      }
      if (message.kind === 'reasoning') {
        return renderReasoning(message);
      }
      if (message.kind === 'delegation') {
        return renderDelegation(message);
      }
      if (message.kind === 'jobOutcome') {
        return renderJobOutcome(message);
      }
      if (message.kind === 'requestSummary') {
        return renderJobOutcome(message, 'Request summary', 'Observed by UnodeAi');
      }
      if (message.kind === 'earlierResults') {
        return renderEarlierResults(message);
      }
      if (message.kind === 'contextManifest') {
        return renderContextManifest(message);
      }
      if (message.kind === 'soloSuggestion') {
        return renderSoloSuggestion(message);
      }
      if (message.kind === 'marker') {
        const marker = document.createElement('div');
        marker.className = 'marker';
        marker.textContent = message.text;
        return marker;
      }
      const node = document.createElement('div');
      if (message.codexReview) {
        const review = message.codexReview;
        node.className = 'msg agent';
        node.append(fuText('span', message.text + ' '));
        if (review?.kind === 'notice') node.title = review.help;
        if (message.codexReviewAction) {
          const action = message.codexReviewAction;
          const button = fuText('button', action.label, 'fu-button fu-secondary');
          button.type = 'button';
          button.addEventListener('click', () => {
            button.disabled = true;
            vscode.postMessage({ command: 'codexReviewAction', page: initialProjection.page, id: action.id });
          });
          node.append(button);
        }
        if (review?.kind === 'receipt') {
          const details = document.createElement('details');
          details.append(fuText('summary', 'Details'));
          const receipt = review.receipt;
          details.append(fuText('p', receipt.model + ' · ' + receipt.destination + ' · ' + receipt.cost));
          details.append(fuText('p', 'Reason: Routine command.' + (review.exitCode === undefined
            ? '' : ' Command exited with code ' + review.exitCode + '.')));
          if (review.activityId) {
            const activity = fuText('button', 'Show command activity', 'fu-button fu-secondary');
            activity.type = 'button';
            activity.addEventListener('click', () => {
              const target = [...document.querySelectorAll('[data-codex-activity]')]
                .find(card => card.dataset.codexActivity === review.activityId);
              if (target) {
                const group = target.closest('.tool-group');
                if (group && !group.classList.contains('expanded')) group.querySelector('.tool-head')?.click();
                target.scrollIntoView({ block: 'center' });
                target.focus();
              }
              else { activity.textContent = 'Command activity is unavailable'; activity.disabled = true; }
            });
            details.append(activity);
          }
          node.append(details);
        }
        return node;
      }
      // Only the reply the host marked as ending a turn is its conclusion. Text flushed before each tool call is a
      // finalized message too, but it is a working step: styling every finalized message as an answer is exactly
      // what made the end of a turn unfindable (v0.9.87 field step R4). Rows written before v0.9.88 carry no
      // marker; a recorded turn timing was only ever attached to a terminal reply, so it identifies them.
      const endsTurn = message.role === 'agent' && !message.live && !message.runtimeNotice && !message.incompleteReply && !message.interruptedReply
        && (message.turnFinal === true || isRecordedTurnTiming(message.turnTiming));
      const isConclusion = endsTurn && !message.isError && !!message.text;
      node.className = 'msg ' + (message.role === 'user' ? 'user' : 'agent')
        + (message.isError ? ' error' : '') + (isConclusion ? ' conclusion' : '');
      if (isConclusion) {
        node.setAttribute('role', 'group');
        node.setAttribute('aria-label', 'Conclusion');
      }
      // No per-message name header: right-aligned bubble = you, left-aligned = the agent you're chatting
      // with. The identity is already clear from alignment, so we save that whole line.
      if (message.role === 'agent' && message.live) {
        node.id = 'live-message';
        node.appendChild(renderLiveBlocks(message.blocks || [], 'liveBody'));
      } else if (message.role === 'agent') {
        if (message.incompleteReply || message.interruptedReply) {
          const label = document.createElement('div');
          label.className = 'turn-footer';
          label.textContent = message.interruptedReply ? 'Partial reply (turn interrupted)' : 'Incomplete reply fragment (automatically retried)';
          node.appendChild(label);
        }
        // Copy button (top-right) so a finalized agent reply can be copied and relayed.
        if (message.isError || message.runtimeNotice || message.interruption || message.notice) {
          node.appendChild(copyButton(() => noticeMarkdown(message), 'Copy notice'));
        } else if (message.text) {
          node.appendChild(copyButton(message.text));
        }
        node.appendChild(renderBlocks(message.blocks || []));
        if (message.gatewayRepair) {
          const action = message.gatewayRepair;
          const repair = document.createElement('div');
          repair.className = 'fu-gateway';
          const button = fuText('button', action.label, 'fu-button fu-secondary');
          button.type = 'button';
          button.addEventListener('click', () => vscode.postMessage({ command: 'repairLiveError', page: initialProjection.page, id: action.id }));
          repair.append(fuText('p', action.text), button);
          node.appendChild(repair);
        }
        if (message.reportActionId) {
          const report = document.createElement('button');
          report.type = 'button';
          report.className = 'fu-button fu-secondary';
          report.textContent = 'Report a problem';
          report.addEventListener('click', () => vscode.postMessage({ command: 'reportLiveError', page: initialProjection.page, id: message.reportActionId }));
          node.appendChild(report);
        }
        if (message.interruption) {
          const details = document.createElement('details');
          details.className = 'compaction-summary';
          const label = document.createElement('summary');
          label.textContent = 'Original error details (sensitive values may be redacted)';
          const original = document.createElement('div'); original.className = 'body';
          const detail = message.interruptionDetail;
          if (detail && detail.name === 'GatewayRedirectRefusedError') details.open = true;
          if (detail && message.interruption.kind === 'provider-content-filter') details.open = true;
          original.textContent = detail
            ? detail.name + (detail.code ? ' [' + detail.code + ']' : '') + (detail.message ? '\\n' + detail.message : '')
            : 'No live error details are retained here. See the local UnodeAi log.';
          const warning = document.createElement('div'); warning.className = 'turn-footer';
          warning.textContent = 'Review logs before sharing. Redaction cannot identify every sensitive value.';
          details.append(label, original, warning); node.appendChild(details);
          if (detail && detail.codexSandboxFolder) {
            const hint = document.createElement('p');
            hint.textContent = sandboxCheckHint();
            const command = sandboxCheckCommand(detail);
            const check = document.createElement('pre'); check.textContent = command;
            const copy = copyButton(command);
            copy.className = 'diagnostic-copy'; copy.textContent = 'Copy read-only check'; copy.title = 'Copy read-only check';
            copy.setAttribute('aria-label', 'Copy read-only folder owner check');
            details.append(hint, check, copy);
          }
        }
        if (message.compactionSummary) {
          // A compaction receipt's summary: collapsed, and labelled as the model's words rather than evidence.
          const details = document.createElement('details');
          details.className = 'compaction-summary';
          const label = document.createElement('summary');
          label.textContent = 'What the agent now remembers (a model-written summary, not evidence)';
          const text = document.createElement('div');
          text.className = 'body';
          text.textContent = message.compactionSummary;
          details.append(label, text);
          node.appendChild(details);
        }
        if (endsTurn) {
          const footer = renderTurnFooter(message);
          if (footer) node.appendChild(footer);
        }
      } else {
        const body = document.createElement('div');
        body.className = 'body';
        body.textContent = message.text;
        node.appendChild(body);
        if (message.attachments && message.attachments.length) {
          node.appendChild(renderMessageAttachments(message.attachments));
        }
        if (message.revertFrom) node.appendChild(revertButton('Revert to here…', message.revertFrom,
          'Put the files this request and every later request of this member changed back to before it. A preview comes first.'));
      }
      return node;
    }

    // v0.9.110: Revert to here / Revert to before this request. The host previews the revert and asks first.
    function revertButton(label, historyId, title) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary revert-to-request';
      button.textContent = label;
      button.title = title;
      const agentId = state.selectedAgentId;
      button.addEventListener('click', () => vscode.postMessage({ command: 'revertToRequest', agentId, historyId }));
      return button;
    }

    function renderMessageAttachments(attachments) {
      const wrap = document.createElement('div');
      wrap.className = 'message-attachments';
      for (const attachment of attachments || []) {
        wrap.appendChild(renderAttachmentChip(attachment));
      }
      return wrap;
    }

    /**
     * One footer per turn, in a fixed order, each line only when the host recorded it. Nothing is ever shown as
     * "not recorded": an absent fact is simply absent. Each fact is its own line, so no decorative separator sits
     * between them.
     */
    function renderTurnFooter(message) {
      const lines = [];
      if (message.turnTrigger) lines.push(formatTurnTrigger(message.turnTrigger));
      if (message.delegationReceipt) lines.push(formatDelegationReceipt(message.delegationReceipt));
      let timeRow = -1;
      if (isRecordedTurnTiming(message.turnTiming)) {
        if (hasInstant(message.turnTiming.settledAt)) timeRow = lines.length;
        lines.push(formatTurnTiming(message.turnTiming, message.turnStopped === true));
        // A turn recorded before phases existed has no such line: not recorded is never shown as zero.
        const phases = formatTurnTimingPhases(message.turnTiming.phases);
        if (phases) lines.push(phases);
      }
      if (!lines.length) return undefined;
      const footer = document.createElement('div');
      footer.className = 'turn-footer';
      for (const [index, line] of lines.entries()) {
        const row = document.createElement('div');
        row.textContent = line;
        if (index === timeRow) row.dataset.localClock = '';
        footer.appendChild(row);
      }
      return footer;
    }

    function isRecordedTurnTiming(timing) {
      return !!timing && typeof timing === 'object' && typeof timing.durationMs === 'number';
    }

    function hasInstant(value) {
      return Number.isFinite(new Date(value).getTime());
    }

    // Why the host started this turn on its own. Several results in one wake are named, never one picked at random.
    function formatTurnTrigger(trigger) {
      const sources = trigger.sources || [];
      const total = sources.length + (trigger.more || 0);
      if (total === 1) {
        const only = sources[0];
        return 'Triggered by ' + only.agentName + (only.reason === 'rework-reply' ? "'s rework reply"
          : only.reason === 'task-message' ? "'s message" : "'s result");
      }
      // v0.9.103: a wake that carries a teammate's message names results and messages together as updates.
      const what = sources.some((source) => source.reason === 'task-message') ? 'updates' : 'results';
      if (total === 2) return 'Triggered by ' + what + ' from ' + sources[0].agentName + ' and ' + sources[1].agentName;
      return 'Triggered by ' + total + ' ' + what + ' (' + sources[0].agentName + ', ' + sources[1].agentName
        + ', +' + (total - 2) + ' more)';
    }

    // The v0.9.80 B1 wording: shown on every coordinator turn, including 0 accepted · 0 refused.
    function formatDelegationReceipt(receipt) {
      return 'Delegations this turn: ' + receipt.accepted + ' accepted · ' + receipt.refused + ' refused'
        + (receipt.pending > 0 ? ' · ' + receipt.pending + ' pending' : '') + '.';
    }

    // v0.9.105: a turn the person stopped says when it stopped, not that it finished.
    function formatTurnTiming(timing, stopped) {
      const finished = formatTurnFinishedAt(timing.settledAt);
      const duration = formatTurnTimingDuration(timing.durationMs);
      const turnTime = !timing.approvalWaitMs
        ? 'Turn time: ' + duration
        : 'Turn time: ' + duration + ' · human approval: ' + formatTurnTimingDuration(timing.approvalWaitMs) + ' excluded';
      return finished ? (stopped ? 'Stopped ' : 'Finished ') + finished + ' · ' + turnTime : turnTime;
    }

    // Where the turn time went, as the host observed it. A provider wait is only the absence of a later event.
    function formatTurnTimingPhases(phases) {
      if (!phases || typeof phases !== 'object' || typeof phases.providerWaitMs !== 'number') return '';
      const parts = [];
      const waits = Number(phases.providerWaitCount) || 0;
      parts.push('waiting for provider ' + formatTurnTimingDuration(phases.providerWaitMs)
        + (waits > 1 ? ' (' + waits + ' waits, longest ' + formatTurnTimingDuration(phases.longestProviderWaitMs) + ')' : ''));
      if (phases.reasoningMs > 0) parts.push('reasoning ' + formatTurnTimingDuration(phases.reasoningMs));
      if (phases.respondingMs > 0) parts.push('responding ' + formatTurnTimingDuration(phases.respondingMs));
      // v0.9.99: part of the provider time above, so it is named as such and never added to the total.
      if (phases.preparingToolMs > 0) parts.push('of which writing tool calls ' + formatTurnTimingDuration(phases.preparingToolMs));
      if (phases.toolMs > 0) parts.push('running tools ' + formatTurnTimingDuration(phases.toolMs));
      if (phases.hostMs > 0) parts.push('host ' + formatTurnTimingDuration(phases.hostMs));
      if (phases.queuedMs > 0) parts.push('queued ' + formatTurnTimingDuration(phases.queuedMs));
      parts.push(typeof phases.compactingMs === 'number' ? 'compacting ' + formatTurnTimingDuration(phases.compactingMs) : 'compacting not recorded');
      if (phases.nativeSubagentMs > 0) parts.push('native subagent open ' + formatTurnTimingDuration(phases.nativeSubagentMs));
      else if (typeof phases.nativeSubagentMs !== 'number') parts.push('native subagent not recorded');
      return 'Observed: ' + parts.join(' · ');
    }

    // v0.9.100 (field): the system clock, when this runtime's zone is not it. A runtime that agrees shifts nothing.
    // v0.9.104 (L1, L2): replaced when the host reads Windows again (systemClock), by this page's own comparison.
    let SYSTEM_UTC_BIAS = ${JSON.stringify(systemClockBias() ?? null)};
    let SYSTEM_CLOCK_ZONE = ${JSON.stringify(systemClockZone(systemClockBias()) ?? null)} || undefined;
    const systemClockZoneOf = ${systemClockZone.toString()};
    const correctionFor = ${correctionFor.toString()};
    // Returns whether this page's correction changed.
    function applySystemClock(windowsBias) {
      const next = correctionFor(windowsBias, new Date().getTimezoneOffset());
      const bias = next === undefined ? null : next;
      if (bias === SYSTEM_UTC_BIAS) return false;
      SYSTEM_UTC_BIAS = bias;
      SYSTEM_CLOCK_ZONE = systemClockZoneOf(next) || undefined;
      return true;
    }
    function onSystemClock(ms) {
      return new Date(ms + (SYSTEM_UTC_BIAS === null ? 0 : (new Date(ms).getTimezoneOffset() - SYSTEM_UTC_BIAS) * 60000));
    }
    // Every time on screen was drawn with the old correction: the items are drawn again, once. A disclosure the person
    // had open or closed stays so (Codex's audit of 5ab8dfb0, F2), matched by its item and its place in that item.
    function redrawTimes() {
      const disclosures = (node) => {
        if (!node || typeof node.querySelectorAll !== 'function') return [];
        const inside = Array.from(node.querySelectorAll('details'));
        return node.tagName === 'DETAILS' ? [node].concat(inside) : inside;
      };
      const opened = new Map();
      nodeByKey.forEach((node, key) => {
        const list = disclosures(node);
        if (list.length) opened.set(key, list.map((details) => details.open));
      });
      nodeByKey.clear();
      renderTranscript();
      opened.forEach((states, key) => {
        const list = disclosures(nodeByKey.get(key));
        if (list.length !== states.length) return;
        list.forEach((details, index) => { if (details.open !== states[index]) details.open = states[index]; });
      });
    }
    function formatTurnFinishedAt(settledAt) {
      const finished = onSystemClock(new Date(settledAt).getTime());
      if (Number.isNaN(finished.getTime())) return '';
      const now = onSystemClock(Date.now());
      const time = finished.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const isToday = finished.getFullYear() === now.getFullYear()
        && finished.getMonth() === now.getMonth()
        && finished.getDate() === now.getDate();
      if (isToday) return time;
      const date = finished.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      return date + ' ' + time;
    }

    function formatTurnTimingDuration(ms) {
      const totalSeconds = Math.max(0, Math.round(Number(ms) / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return minutes ? minutes + 'm ' + seconds + 's' : seconds + 's';
    }

    function coordinatorDispositionLabel(disposition) {
      return disposition === 'accepted' ? 'Coordinator accepted'
        : disposition === 'rejected' ? 'Coordinator changed the result to Rejected'
        : disposition === 'needs-human' ? 'Your decision needed'
        : disposition === 'needs-rework' ? 'Coordinator asked for changes'
        : disposition === 'deferred' ? 'Coordinator deferred'
        : disposition === 'accepted-with-caveat' ? 'Coordinator accepted with an exception'
        : disposition === 'accepted-after-rework' ? 'Coordinator accepted after changes'
        : disposition === 'accepted-despite-framework-no-evidence' ? 'Coordinator accepted without evidence'
        : disposition === 'superseded' ? 'Coordinator replaced the task'
        : disposition === 'abandoned' ? 'Coordinator abandoned the task'
        : '';
    }

    function coordinatorDispositionTask(item) {
      if (item.coordinatorDisposition === 'needs-rework' && item.reworkReplyAt) {
        return item.agentName + ' sent the changes the PM requested. Ask the PM to review them.';
      }
      if (!item.coordinatorDisposition) return '';
      const label = coordinatorDispositionLabel(item.coordinatorDisposition);
      if (item.coordinatorDisposition === 'rejected') {
        return label + '.' + (item.dispositionReason ? ' ' + item.dispositionReason : '');
      }
      const replacement = item.replacementHandle ? ' Replacement: ' + item.replacementHandle + '.' : '';
      return (item.dispositionReason ? label + ': ' + item.dispositionReason : label) + replacement;
    }

    function interruptionStatusLabel(item) {
      if (item.status !== 'interrupted') return '';
      const disposition = item.coordinatorDisposition ? coordinatorDispositionLabel(item.coordinatorDisposition) : '';
      return ['Work interrupted', disposition].filter(Boolean).join(' · ');
    }

    function interruptionTask(item) {
      if (item.status !== 'interrupted' || !item.interruption) return '';
      const reason = item.interruption.reason === 'host-restarted' ? 'The editor window restarted'
        : item.interruption.reason === 'host-stopped' ? 'UnodeAi stopped the session' : 'The agent stopped before reporting a result';
      const facts = reason + '. Last update: ' + item.interruption.lastObservedAt + '.';
      const disposition = coordinatorDispositionTask(item);
      return disposition ? facts + ' ' + disposition : facts;
    }

    function delegationStatusLabel(status) {
      return status === 'working' ? 'Working'
        : status === 'cancelled' ? 'Cancelled'
        : status === 'interrupted' ? 'Work interrupted'
        : status === 'blocked' ? 'Blocked'
        : status === 'not-started' ? 'Did not start'
        : status === 'verified' ? 'Task checks passed'
        : status === 'no-applicable-sensor' ? 'No automatic check applies'
        : status === 'verification-failed' ? 'Verification failed'
        : status === 'tool-activity-recorded' ? 'Delivery hasn’t been checked'
        : status === 'replied-not-verified' ? 'Replied, not verified'
        : status === 'no-evidence' ? 'No evidence'
        : status === 'required-input-read-not-observed' ? 'Required read not confirmed'
        : status === 'timed-out' ? 'Timed out waiting for teammate'
        : status === 'coordinator-accepted' ? 'Coordinator accepted'
        : status === 'coordinator-rejected' ? 'Coordinator changed the result to Rejected'
        : status === 'human-intervention-required' ? 'Your decision needed'
        : status === 'done' ? 'Done'
        : 'Unknown';
    }

    function delegationMinutes(ms) {
      return ms < 60000 ? '<1 min' : Math.floor(ms / 60000) + ' min';
    }

    function delegationLiveStatus(item) {
      const started = Date.parse(String(item.startedAt || ''));
      const updated = Date.parse(String(item.updatedAt || item.startedAt || ''));
      const elapsed = Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
      const quiet = Number.isFinite(updated) ? Math.max(0, Date.now() - updated) : 0;
      return item.waitingOn
        ? 'Waiting on ' + item.waitingOn + ' · step ' + Number(item.stepCount || 0) + ' · ' + delegationMinutes(elapsed)
        : quiet >= delegationStalledAfterMs
        ? 'Stalled · no activity for ' + delegationMinutes(quiet)
        : !item.updatedAt && Number(item.stepCount || 0) === 0
          ? 'Assigned · ' + delegationMinutes(elapsed)
          : 'Working · step ' + Number(item.stepCount || 0) + ' · ' + delegationMinutes(elapsed);
    }

    function delegationTitle(summary) {
      return summary.coordinatorName + ' ' + (summary.working > 0 ? 'delegating' : 'delegated') + ' to the crew';
    }
    function delegationCount(summary) {
      return (summary.done || 0) + ' complete · ' + (summary.partial || 0) + ' partial · ' + (summary.blocked || 0) + ' blocked' + ((summary.cancelled ?? 0) > 0 ? ' · ' + summary.cancelled + ' cancelled' : '') + ((summary.notStarted ?? 0) > 0 ? ' · ' + summary.notStarted + ' did not start' : '') + ((summary.historical ?? 0) > 0 ? ' · ' + summary.historical + ' in history' : '') + (summary.closeoutCompletionState === 'partial' ? ' · run partial' : '');
    }
    function neutralDelegationDecision(item) {
      return item.status !== 'working' && (item.coordinatorDisposition === 'needs-rework' || item.coordinatorDisposition === 'deferred'
        || item.coordinatorDisposition === 'superseded' || item.coordinatorDisposition === 'abandoned');
    }

    function renderDelegation(summary) {
      const node = document.createElement('div');
      node.className = 'delegation-card';
      const head = document.createElement('div');
      head.className = 'delegation-head';

      const title = document.createElement('div');
      title.className = 'delegation-title';
      const needsEvidence = summary.closeoutCompletionState === 'partial' || (summary.items || []).some((item) => !neutralDelegationDecision(item) && (
        item.evidenceHeadline?.tone === 'negative' || item.completionState === 'partial' || item.taskState?.kind === 'context-gap'
        || item.status === 'interrupted' || item.status === 'verification-failed' || item.status === 'required-input-read-not-observed'
        || item.status === 'timed-out' || item.status === 'coordinator-rejected' || item.status === 'human-intervention-required'
        || (!item.evidencePresentation?.review && (item.status === 'replied-not-verified' || item.status === 'no-evidence')))
      );
      const unsuccessful = needsEvidence || summary.blocked > 0 || (summary.cancelled ?? 0) > 0 || (summary.notStarted ?? 0) > 0;
      const neutral = (summary.items || []).some((item) => neutralDelegationDecision(item) || item.status === 'tool-activity-recorded' || item.status === 'no-applicable-sensor'
        || item.evidenceHeadline?.tone === 'neutral' || item.evidenceHeadline?.tone === 'caution' || item.evidencePresentation?.review);
      title.appendChild(statusDot(summary.working > 0, unsuccessful ? false : neutral ? undefined : true));
      const titleText = document.createElement('span');
      titleText.textContent = delegationTitle(summary);
      title.appendChild(titleText);

      const count = document.createElement('div');
      count.className = 'delegation-count';
      count.textContent = delegationCount(summary);
      head.append(title, count, copyButton(() => delegationMarkdown(summary), 'Copy delegation summary'));

      const list = document.createElement('div');
      list.className = 'delegation-list';
      for (const item of summary.items || []) {
        const row = document.createElement('div');
        row.className = 'delegation-row';
        row.id = 'delegation-attempt-' + item.id;
        const agent = document.createElement('span');
        agent.className = 'delegation-agent';
        agent.textContent = item.agentName;
        const status = document.createElement('span');
        const decision = neutralDelegationDecision(item);
        status.className = 'delegation-status ' + (decision ? 'coordinator-neutral' : item.status)
          + (item.completionState === 'partial' ? ' completion-partial' : '');
        const showProgress = decision || item.status === 'coordinator-rejected' || (item.status === 'working' && item.coordinatorDisposition === 'needs-rework');
        const live = item.attemptCard && !showProgress ? document.createElement('span') : status;
        if (item.status === 'working') {
          live.dataset.delegationLive = 'true';
          live.dataset.startedAt = item.startedAt || '';
          live.dataset.updatedAt = item.updatedAt || item.startedAt || '';
          live.dataset.stepCount = String(item.stepCount || 0);
          live.dataset.waitingOn = item.waitingOn || '';
        }
        const { statusText, taskText, scopeText, evidenceBesideAttempt } = delegationRowFacts(item);
        const evidenceInStatus = item.evidenceHeadline && !evidenceBesideAttempt;
        status.textContent = showProgress || evidenceInStatus || !item.attemptCard ? statusText : item.attemptCard.title;
        if (evidenceInStatus) {
          status.className += ' evidence-' + item.evidenceHeadline.tone;
          status.title = item.evidenceHeadline.hover;
        }
        const inputLine = item.inputHeadline && document.createElement('span');
        const retainedHeadline = !item.evidenceHeadline && item.evidencePresentation?.review && item.evidencePresentation.headline?.text;
        if (inputLine) {
          inputLine.className = 'delegation-evidence evidence-' + item.inputHeadline.tone;
          inputLine.textContent = item.inputHeadline.text;
          inputLine.title = item.inputHeadline.hover;
        }
        const task = document.createElement('span');
        task.className = 'delegation-task';
        task.title = [taskText, scopeText].filter(Boolean).join(' — ');
        task.textContent = taskText;
        const copyRow = copyButton(() => delegationRowMarkdown(item, true), 'Copy task row');
        let details;
        if (item.attemptCard || item.evidenceHeadline || item.inputHeadline || retainedHeadline) {
          if (!evidenceInStatus && item.attemptCard?.hover) status.title = item.attemptCard.hover;
          const detail = document.createElement('span');
          detail.className = 'delegation-attempt-lines';
          detail.textContent = (item.attemptCard?.lines || []).join(String.fromCharCode(10));
          row.append(agent, status, detail);
          if (item.status === 'working' && live !== status) {
            live.textContent = statusText;
            row.appendChild(live);
          }
          if (inputLine) row.appendChild(inputLine);
          const evidence = document.createElement('details');
          details = evidence;
          evidence.className = 'delegation-scope';
          const toggle = document.createElement('summary');
          toggle.textContent = 'Show details';
          const facts = document.createElement('div');
          facts.textContent = [...new Set([statusText, showProgress && taskText, showProgress && item.attemptCard?.title,
            retainedHeadline, ...(item.evidencePresentation?.details || []),
            ...(item.attemptCard?.evidence || [])].filter(Boolean))].join(' \u00b7 ');
          evidence.append(toggle, facts);
          const deliveredPaths = [];
          for (const file of item.attemptCard?.files || []) {
            const fileRow = document.createElement('div');
            fileRow.className = 'delegation-attempt-file';
            const label = document.createElement('span');
            label.textContent = file.text;
            if (file.deliveryPath) deliveredPaths.push(file.deliveryPath);
            fileRow.appendChild(label);
            if (file.reference) {
              const open = document.createElement('button');
              open.type = 'button';
              open.textContent = 'Open file';
              open.setAttribute('aria-label', 'Open file · ' + file.text);
              open.addEventListener('click', () => vscode.postMessage({
                command: 'openDelegationFile', handle: item.id, reference: file.reference,
              }));
              fileRow.appendChild(open);
            }
            evidence.appendChild(fileRow);
          }
          if (deliveredPaths.length) {
            const copyFiles = copyButton(deliveredPaths.join('\\n'), 'Copy file list');
            copyFiles.className = 'fu-button fu-secondary delegation-copy-files';
            copyFiles.textContent = 'Copy file list';
            evidence.appendChild(copyFiles);
          }
          evidence.append(task, copyRow);
          row.appendChild(evidence);
          if (item.attemptCard?.canAskPm) {
            const ask = document.createElement('button');
            ask.type = 'button';
            ask.textContent = 'Ask the PM';
            ask.title = 'Draft a message to the PM. Press Send to send it.';
            ask.addEventListener('click', () => fillPmPrompt('Please check the existing work for task ' + item.id
              + ', verify any file changes, and tell me what still needs to be done.'));
            row.appendChild(ask);
          }
          if (item.attemptCard && (item.attemptCard.canContinue || item.attemptCard.canRetry || item.attemptCard.replacementHandle)) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = item.attemptCard.canContinue ? 'Continue task' : item.attemptCard.canRetry ? 'Try again' : 'Open new attempt';
            button.disabled = !!item.recoveryPending && !item.attemptCard.replacementHandle;
            if (item.attemptCard.canRetry) button.title = 'Starts a new attempt for the work still needed.';
            button.addEventListener('click', () => {
              if (item.attemptCard.canContinue || item.attemptCard.canRetry) {
                if (button.disabled) return;
                button.disabled = true;
                vscode.postMessage({ command: 'recoverDelegationAttempt', handle: item.id, action: item.attemptCard.canContinue ? 'continue' : 'retry' });
              } else {
                const next = document.getElementById('delegation-attempt-' + item.attemptCard.replacementHandle);
                if (next) {
                  next.tabIndex = -1;
                  next.focus();
                  next.scrollIntoView({ block: 'nearest' });
                } else button.textContent = 'New attempt is unavailable here.';
              }
            });
            row.appendChild(button);
          }
        } else {
          row.append(agent, status, task, copyRow);
        }
        if (item.contextSources || item.contextMissing) {
          if (!details) {
            details = document.createElement('details');
            details.className = 'delegation-scope';
            const toggle = document.createElement('summary');
            toggle.textContent = 'Show details';
            details.appendChild(toggle);
            row.appendChild(details);
          }
          const context = document.createElement('div');
          context.className = 'context-manifest-body';
          const heading = document.createElement('div');
          heading.className = 'context-entry-title';
          heading.textContent = 'Context supplied';
          heading.title = 'Sources supplied for the original turn of this task attempt.';
          context.appendChild(heading);
          const sources = document.createElement('ul');
          sources.className = 'context-manifest-list';
          for (const source of item.contextSources || []) {
            const line = document.createElement('li');
            line.className = 'context-entry-meta';
            line.textContent = delegationContextSourceLine(source);
            sources.appendChild(line);
          }
          if (item.contextMissing) {
            const line = document.createElement('li');
            line.textContent = item.contextMissing;
            sources.appendChild(line);
          }
          context.appendChild(sources);
          details.appendChild(context);
        }
        if (item.recoveryNotice) {
          const notice = document.createElement('div');
          notice.setAttribute('role', 'status');
          notice.textContent = item.recoveryNotice;
          row.appendChild(notice);
        }
        if (scopeText) {
          const scope = document.createElement('span');
          scope.className = 'delegation-scope';
          scope.textContent = scopeText;
          scope.title = scope.textContent;
          row.appendChild(scope);
        }
        const documentCoverage = item.evidencePresentation?.documentCoverage;
        if (documentCoverage) {
          const line = document.createElement('span');
          line.className = 'delegation-scope';
          line.textContent = documentCoverage.text;
          line.title = documentCoverage.hover;
          line.setAttribute('aria-label', documentCoverage.hover);
          row.appendChild(line);
          if (details) {
            const explanation = document.createElement('div');
            explanation.textContent = documentCoverage.hover;
            details.appendChild(explanation);
          }
        }
        if (item.temporaryFolderHasFiles) {
          const line = document.createElement('div');
          line.className = 'delegation-scope';
          line.textContent = 'Temporary folder still has files';
          const show = document.createElement('button');
          show.type = 'button';
          show.textContent = 'Show';
          show.addEventListener('click', () => vscode.postMessage({ command: 'openTaskTemporaryFolders', handle: item.id }));
          line.append(' ', show);
          (details || row).appendChild(line);
        }
        if (item.documentReads?.inputs?.length) {
          const sources = document.createElement('span');
          sources.className = 'delegation-scope';
          const inputDetails = item.evidenceHeadline || item.inputHeadline ? details : undefined;
          const inputs = inputDetails ? [...item.documentReads.inputs].sort((left, right) =>
            Number(left.status === 'Read' || left.status === 'Partly read') - Number(right.status === 'Read' || right.status === 'Partly read')) : item.documentReads.inputs;
          if (!documentCoverage) {
            const noun = inputs.some(input => input.wordView) ? 'document inputs' : 'files';
            sources.appendChild(document.createTextNode(inputs.filter(input => input.status === 'Read').length + ' of ' + inputs.length + ' ' + noun + ' read'));
          }
          for (const input of inputs) {
            const line = document.createElement('span');
            line.textContent = ' · ' + input.label + ' · ' + input.status;
            if (input.status === 'Read') line.title = ${JSON.stringify(TASK_DOCUMENT_READ_TITLE)};
            if (input.wordView) {
              const size = typeof input.wordView.textBytes === 'number' ? humanSize(input.wordView.textBytes) + ' of extracted text.' : 'Size estimate unavailable.';
              line.title = [line.title, size, 'Source version ' + input.wordView.sourceVersion].filter(Boolean).join(' ');
            }
            sources.appendChild(line);
          }
          if (inputs.some(input => input.wordView?.coverageLimits.length || input.versions.some(version => version.coverageLimits?.length))) {
            sources.appendChild(document.createTextNode(' · ' + ${JSON.stringify(TASK_DOCUMENT_COVERAGE)}));
          }
          for (const citation of item.documentReads.citations) {
            const line = document.createElement('span');
            line.textContent = ' · ' + citation.label + ' · lines ' + citation.first + '–' + citation.last;
            const wordView = inputs.find(input => input.inputId === citation.inputId)?.wordView;
            line.title = (wordView ? 'Rendered text version ' : 'Source version ') + citation.version;
            sources.appendChild(line);
          }
          (inputDetails || row).appendChild(sources);
        }
        list.appendChild(row);
      }
      node.append(head, list);
      return node;
    }

    function delegationRowFacts(item) {
        const partialFacts = item.completionState === 'partial'
          ? [item.stopped ? 'Stopped' : 'Partial', item.evidenceOutcome ? delegationStatusLabel(item.evidenceOutcome) : '', item.coordinatorDisposition ? coordinatorDispositionLabel(item.coordinatorDisposition) : ''].filter(Boolean)
          : [];
        let statusText = item.evidenceHeadline?.text || (item.taskState?.kind === 'context-gap' ? 'Context gap · ' + item.taskState.reason
          : item.coordinatorDisposition === 'needs-rework' && item.reworkReplyAt ? 'Rework reply awaiting PM review'
          : partialFacts.length ? partialFacts.join(' · ')
          : item.status === 'working' ? delegationLiveStatus(item)
          : interruptionStatusLabel(item) || (item.coordinatorDisposition ? coordinatorDispositionLabel(item.coordinatorDisposition)
          : delegationStatusLabel(item.status)));
        // An attempt the host retried is kept in the card and counted in no total; say which one it is.
        if (item.historical === 'retried') statusText += ' · retried by the host';
        const taskText = item.taskState?.kind === 'context-gap'
          ? 'Required input ' + item.taskState.inputId + ' (' + item.taskState.reason + '): ' + item.taskState.purpose + '.'
          : interruptionTask(item) || coordinatorDispositionTask(item) || (item.status === 'coordinator-rejected'
          ? 'Coordinator changed the result to Rejected.' + (item.dispositionReason ? ' ' + item.dispositionReason : '')
          : item.status === 'human-intervention-required'
            ? 'Your decision needed: ' + (item.dispositionReason || 'coordinator requested a human decision')
            : item.activity || item.instruction || '(no instruction)');
        const scopeText = item.requestedScopeNotEnforced
          ? ${JSON.stringify(REQUESTED_SCOPE_NOT_ENFORCED)}
          : item.scope
          ? (item.scopeMode === 'per-turn-enforced'
            ? (item.status === 'working' ? 'Temporary scope enforced: ' : 'Temporary scope ended: ')
            : 'Temporary scope requested (not yet host-confirmed): ') + item.scope
          : item.scopeMode === 'fixed-session-permissions'
            ? 'Fixed session permissions used (not task-level isolation)'
            : '';
        // Recovery may already have a more specific delivery or execution state for this attempt.
        const evidenceBesideAttempt = !!(item.evidenceHeadline && item.attemptCard
          && (item.attemptCard.hover || (item.attemptCard.files?.length && item.evidencePresentation?.output && !item.evidencePresentation.review)));
        return { statusText, taskText, scopeText, evidenceBesideAttempt };
    }

    // Which outcome cards the person has opened. Kept by card id, so a card that is replaced because its facts
    // changed stays as it was: an update never closes, opens or focuses a card.
    const expandedJobOutcomes = new Set();

    function jobOutcomeTone(tone) {
      return tone === 'positive' || tone === 'caution' || tone === 'negative' || tone === 'info' || tone === 'purple' ? tone : 'neutral';
    }

    // The card renders the host's view and nothing else: every word, state and action comes in that value.
    // Nothing here decides whether a job is complete, verified or unfinished.
    // One renderer for both host-observed cards. The Request summary passes its own name and badge; nothing
    // else differs, so a fact reads the same way on either card.
    function renderJobOutcome(item, cardName, cardBadge) {
      const view = item.view || {};
      const name = cardName || 'Job outcome';
      const node = document.createElement('section');
      node.className = 'job-outcome' + (cardName ? ' request-summary' : '') + (view.available ? '' : ' unavailable');
      node.setAttribute('role', 'group');
      node.setAttribute('aria-label', name + ', host-observed');
      const details = document.createElement('details');
      details.open = expandedJobOutcomes.has(item.id);
      details.addEventListener('toggle', () => {
        if (details.open) expandedJobOutcomes.add(item.id);
        else expandedJobOutcomes.delete(item.id);
      });
      const summary = document.createElement('summary');
      const label = document.createElement('span');
      label.className = 'job-outcome-label';
      label.textContent = name;
      const badge = document.createElement('span');
      badge.className = 'job-outcome-badge';
      badge.textContent = cardBadge || 'Host-observed';
      const line = document.createElement('span');
      line.className = 'job-outcome-line';
      const segments = Array.isArray(view.headline) ? view.headline : [];
      segments.forEach((segment, index) => {
        if (index > 0) line.appendChild(document.createTextNode(' · '));
        const part = document.createElement('span');
        part.className = 'job-outcome-segment tone-' + jobOutcomeTone(segment && segment.tone);
        part.textContent = String((segment && segment.text) || '');
        if (segment && typeof segment.title === 'string' && segment.title) part.title = segment.title;
        line.appendChild(part);
      });
      summary.append(label, badge, line, copyButton(() => jobMarkdown(item, name, cardBadge), 'Copy ' + name.toLowerCase()));
      // v0.9.110 (§4.3): files were put back after this report; its checks describe the files as they were.
      if (item.notVerifiedAfterRestore) {
        const restored = document.createElement('span');
        restored.className = 'job-outcome-restored';
        restored.textContent = 'Not verified after restore';
        restored.title = 'Files were put back after this result. Its checks describe the files as they were then.';
        summary.appendChild(restored);
      }
      // v0.9.103: a request that reported more than once shows its latest report; the earlier ones are in the details.
      const reports = Number(item.reports) > 1 ? Number(item.reports) : 0;
      const reportsText = reports ? 'Latest of ' + reports + ' reports' : '';
      if (reports) {
        const count = document.createElement('span');
        count.className = 'job-outcome-reports';
        count.textContent = reportsText;
        summary.appendChild(count);
      }
      summary.setAttribute('aria-label', name + ', host-observed. '
        + segments.map((segment) => String((segment && segment.text) || '')).join(', ') + (reports ? '. ' + reportsText : '')
        + (item.notVerifiedAfterRestore ? '. Not verified after restore' : '') + '. Show details');
      const body = document.createElement('div');
      body.className = 'job-outcome-body';
      // The view's actions, then the files the request wrote. At most one of them is the card's main action.
      const actions = (Array.isArray(view.actions) ? view.actions : []).map((action) => ({ action, entry: false }))
        .concat((Array.isArray(item.entries) ? item.entries : []).map((action) => ({ action, entry: true })));
      for (const section of Array.isArray(view.sections) ? view.sections : []) {
        const block = renderOutcomeSection(section);
        const offered = actions.filter((offer) => offer.action && offer.action.section === section.title);
        if (offered.length) {
          const bar = document.createElement('div');
          bar.className = 'job-outcome-actions';
          for (const offer of offered) {
            const action = offer.action;
            const blocked = offer.entry && action.openRefusal;
            const button = document.createElement(blocked ? 'span' : 'button');
            if (!blocked) button.type = 'button';
            button.className = item.primary && action.id === item.primary ? 'primary' : 'secondary';
            button.textContent = String(action.label || '');
            button.title = String(action.title || '');
            if (blocked) button.textContent += ': ' + action.openRefusal;
            else button.addEventListener('click', () => {
              if (offer.entry) {
                // The record and the entry only: the host finds the path in the record of a card it shows.
                vscode.postMessage({ command: 'requestCardOpen', agentId: state.selectedAgentId, recordId: item.recordId, entry: action.id });
                return;
              }
              // This exact button, not a report found again by its text, gets focus back when the rail closes.
              if (action.id === 'reviewChanges') inspectorOpener = button;
              vscode.postMessage({ command: 'jobOutcomeAction', outcomeId: item.id, action: action.id });
            });
            const more = offer.entry && Array.isArray(action.actions) ? action.actions : [];
            if (!more.length) {
              bar.appendChild(button);
              continue;
            }
            // v0.9.108 (L1): a file's own actions stay beside its Open button, and wrap together with it.
            const group = document.createElement('span');
            group.className = 'job-outcome-file';
            group.setAttribute('role', 'group');
            group.setAttribute('aria-label', String(action.label || ''));
            group.appendChild(button);
            for (const extra of more) {
              const side = document.createElement('button');
              side.type = 'button';
              side.className = 'secondary';
              side.textContent = String(extra.label || '');
              side.title = String(extra.title || '');
              side.addEventListener('click', () => {
                // The record, the entry and the action only: the host checks that this card offers it.
                vscode.postMessage({ command: 'requestCardFileAction', agentId: state.selectedAgentId, recordId: item.recordId, entry: action.id, action: extra.id });
              });
              group.appendChild(side);
            }
            bar.appendChild(group);
          }
          block.appendChild(bar);
        }
        body.appendChild(block);
      }
      const earlier = Array.isArray(item.earlier) ? item.earlier : [];
      if (earlier.length) body.appendChild(renderEarlierReports(item.id, earlier));
      if (item.revertFrom) {
        const bar = document.createElement('div');
        bar.className = 'job-outcome-actions';
        bar.appendChild(revertButton('Revert to before this request…', item.revertFrom,
          'Put the files this request and every later request of this member changed back to before this request. A preview comes first.'));
        body.appendChild(bar);
      }
      details.append(summary, body);
      node.appendChild(details);
      return node;
    }

    // One section of a host-observed card: its title, its rows, its list and its note, as the host gave them.
    function outcomeRowValue(row) {
      return (row.instant ? formatLocalInstant(row.instant, undefined, SYSTEM_CLOCK_ZONE) : '') || String(row.value || '');
    }
    function renderOutcomeSection(section) {
      const block = document.createElement('div');
      block.className = 'job-outcome-section';
      const title = document.createElement('div');
      title.className = 'job-outcome-section-title';
      title.textContent = String(section.title || '');
      block.appendChild(title);
      const rowsData = Array.isArray(section.rows) ? section.rows : [];
      if (rowsData.length) {
        const rows = document.createElement('dl');
        rows.className = 'job-outcome-rows';
        for (const row of rowsData) {
          const name = document.createElement('dt');
          name.textContent = String(row.label || '');
          const value = document.createElement('dd');
          value.className = 'tone-' + jobOutcomeTone(row.tone);
          // The host states an instant in UTC. This view is on the person's machine, so it shows that instant
          // in local time and names the zone; the UTC text an exported report carries stays one hover away.
          const localInstant = row.instant ? formatLocalInstant(row.instant, undefined, SYSTEM_CLOCK_ZONE) : '';
          value.textContent = outcomeRowValue(row);
          if (localInstant) {
            value.dataset.localClock = '';
            value.title = String(row.value || '') + ' (UTC)';
          } else if (row.title) value.title = row.title;
          rows.append(name, value);
        }
        block.appendChild(rows);
      }
      const itemsData = Array.isArray(section.items) ? section.items : [];
      if (itemsData.length) {
        const list = document.createElement('ul');
        list.className = 'job-outcome-items';
        for (const entry of itemsData) {
          const row = document.createElement('li');
          row.textContent = String(entry);
          list.appendChild(row);
        }
        block.appendChild(list);
      }
      if (section.note) {
        const note = document.createElement('div');
        note.className = 'job-outcome-note';
        note.textContent = String(section.note);
        block.appendChild(note);
      }
      return block;
    }

    // v0.9.103: the earlier reports of a request, oldest first, each as the host reads it now and with no action.
    function earlierReportTitle(report, index) {
      const when = report && report.recordedAt ? formatLocalInstant(report.recordedAt, undefined, SYSTEM_CLOCK_ZONE) : '';
      const number = report && Number(report.report) > 0 ? Number(report.report) : index + 1;
      return 'Report ' + number + (report && report.revised ? ', as it read earlier' : '') + (when ? ' · ' + when : '') + ': '
        + outcomeHeadline(report?.headline);
    }
    function renderEarlierReports(cardId, earlier) {
      const block = document.createElement('div');
      block.className = 'job-outcome-section job-outcome-earlier';
      const title = document.createElement('div');
      title.className = 'job-outcome-section-title';
      title.textContent = 'Earlier reports';
      block.appendChild(title);
      earlier.forEach((report, index) => {
        const key = cardId + '#' + String((report && report.id) || index);
        const entry = document.createElement('details');
        entry.className = 'job-outcome-earlier-report';
        entry.open = expandedJobOutcomes.has(key);
        entry.addEventListener('toggle', () => {
          if (entry.open) expandedJobOutcomes.add(key);
          else expandedJobOutcomes.delete(key);
        });
        const head = document.createElement('summary');
        head.textContent = earlierReportTitle(report, index);
        if (report?.recordedAt && hasInstant(report.recordedAt)) head.dataset.localClock = '';
        head.appendChild(copyButton(() => earlierReportMarkdown(report, index), 'Copy earlier report'));
        const inner = document.createElement('div');
        inner.className = 'job-outcome-earlier-body';
        for (const section of report && Array.isArray(report.sections) ? report.sections : []) inner.appendChild(renderOutcomeSection(section));
        entry.append(head, inner);
        block.appendChild(entry);
      });
      return block;
    }

    // v0.9.103: the cards whose reply this chat does not show, in one entry at its top. Each says why its reply is not
    // here; its own actions work as they do after the reply. The cards are built when the entry is opened.
    function earlierResultReason(card) {
      return card.reply === 'trimmed'
        ? 'Its reply is older than the ${CHAT_HISTORY_LIMIT} messages this chat keeps.'
        : 'Its reply is not in this chat.';
    }
    function earlierResultsLine(cards) {
      return cards.length + (cards.length === 1 ? ' result whose reply is' : ' results whose replies are') + ' no longer shown in this chat';
    }
    function renderEarlierResults(item) {
      const cards = Array.isArray(item.cards) ? item.cards : [];
      const node = document.createElement('section');
      node.className = 'earlier-results';
      node.setAttribute('role', 'group');
      node.setAttribute('aria-label', 'Earlier results');
      const details = document.createElement('details');
      details.open = expandedJobOutcomes.has(item.id);
      const summary = document.createElement('summary');
      const label = document.createElement('span');
      label.className = 'job-outcome-label';
      label.textContent = 'Earlier results';
      const line = document.createElement('span');
      line.className = 'earlier-results-line';
      line.textContent = earlierResultsLine(cards);
      summary.append(label, line, copyButton(() => earlierResultsMarkdown(item), 'Copy earlier results'));
      summary.setAttribute('aria-label', 'Earlier results, ' + line.textContent + '. Show them');
      const body = document.createElement('div');
      body.className = 'earlier-results-body';
      let filled = false;
      const fill = () => {
        if (filled) return;
        filled = true;
        for (const card of cards) {
          const why = document.createElement('div');
          why.className = 'earlier-results-reason';
          why.textContent = earlierResultReason(card);
          body.appendChild(why);
          body.appendChild(card.kind === 'requestSummary' ? renderJobOutcome(card, 'Request summary', 'Observed by UnodeAi') : renderJobOutcome(card));
        }
      };
      details.addEventListener('toggle', () => {
        if (details.open) {
          expandedJobOutcomes.add(item.id);
          fill();
        } else {
          expandedJobOutcomes.delete(item.id);
        }
      });
      if (details.open) fill();
      details.append(summary, body);
      node.appendChild(details);
      return node;
    }

    function renderContextManifest(item) {
      const manifest = item.manifest || {};
      const node = document.createElement('details');
      node.className = 'context-manifest';
      const summary = document.createElement('summary');
      const count = Number(manifest.sourceCount || 0);
      const tokens = Number(manifest.estimatedTextTokens || 0);
      // "Attached", not "Context": this number never included the conversation, the system prompt, or the
      // tool definitions, and read as the whole turn's context beside an overflow error that contradicted it.
      summary.textContent = 'Attached context: ' + count + ' source' + (count === 1 ? '' : 's')
        + ' · ~' + tokens.toLocaleString() + ' text tokens (estimate, attached sources only)';
      summary.setAttribute('aria-label', summary.textContent + '. Show context source breakdown');
      const body = document.createElement('div');
      body.className = 'context-manifest-body';
      const note = document.createElement('p');
      note.className = 'context-manifest-note';
      note.textContent = manifest.tokenEstimateLabel
        || 'Attached sources only — the conversation, system prompt, and tool definitions are not counted here. '
          + 'Text token estimate is derived from bytes; non-text sources are excluded.';
      const list = document.createElement('div');
      list.className = 'context-manifest-list';
      for (const entry of manifest.entries || []) {
        const row = document.createElement('div');
        row.className = 'context-entry';
        const title = document.createElement('div');
        title.className = 'context-entry-title';
        title.textContent = String(entry.label || 'Context source');
        const metrics = document.createElement('div');
        metrics.className = 'context-entry-meta';
        const tokenText = entry.estimatedTokens === undefined
          ? 'token estimate unavailable'
          : '~' + entry.estimatedTokens + ' tokens (estimate)';
        metrics.textContent = String(entry.bytes || 0) + ' bytes · ' + tokenText;
        const from = document.createElement('div');
        from.className = 'context-entry-meta';
        from.textContent = 'From: ' + String(entry.location || 'unknown') + ' · Why: ' + String(entry.reason || 'not recorded');
        const sourceFacts = document.createElement('div');
        sourceFacts.className = 'context-entry-meta';
        const staleness = entry.staleness === 'unchanged-90-days-or-more'
          ? 'unchanged for ' + String(entry.ageDays ?? '90+') + ' days (filesystem fact; not a correctness judgement)'
          : entry.staleness === 'modified-within-90-days'
            ? 'modified ' + String(entry.ageDays ?? 0) + ' days ago (filesystem fact)'
            : 'unavailable (not a workspace file source)';
        const sensitivity = entry.sensitivity === 'potentially-sensitive'
          ? 'possible — ' + (Array.isArray(entry.sensitivitySignals) ? entry.sensitivitySignals.join('; ') : 'mechanical signal')
          : entry.sensitivity === 'no-mechanical-signal'
            ? 'no mechanical signal'
            : 'unavailable (not a workspace file source)';
        sourceFacts.textContent = 'Staleness: ' + staleness + ' · Sensitivity: ' + sensitivity;
        row.append(title, metrics, from, sourceFacts);
        list.appendChild(row);
      }
      body.append(note, list);
      node.append(summary, body);
      return node;
    }

    function renderSoloSuggestion(item) {
      const node = document.createElement('section');
      node.className = 'solo-suggestion';
      const title = document.createElement('div');
      title.className = 'solo-suggestion-title';
      title.textContent = 'This fits Solo better.';
      const copy = document.createElement('div');
      copy.className = 'solo-suggestion-copy';
      copy.textContent = 'Send a copy to Solo? The PM keeps working unless you stop it.';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Send to Solo';
      button.addEventListener('click', () => vscode.postMessage({ command: 'handoffToSolo', id: item.id }));
      node.append(title, copy, button);
      return node;
    }

    function statusDot(running, ok) {
      const dot = document.createElement('span');
      dot.className = 'dot ' + (running ? 'running' : (ok === false ? 'err' : (ok === undefined ? 'unknown' : 'ok')));
      return dot;
    }

    function renderReasoning(item) {
      const node = document.createElement('details');
      node.className = 'reasoning';
      if (item.live) {
        node.id = 'live-reasoning';
        node.open = true;
      }
      // The turn ended with no reply: what it showed stays open and says what it is.
      if (!item.live && item.nonConclusion) {
        node.className = 'reasoning non-conclusion';
        node.open = true;
      }
      const summary = document.createElement('summary');
      summary.appendChild(statusDot(!!item.live, true));
      const label = document.createElement('span');
      label.textContent = item.live ? 'Analyzing' : (item.nonConclusion ? 'Work shown; no conclusion recorded' : 'Analysis');
      summary.appendChild(label);
      const body = document.createElement('div');
      body.className = 'reasoning-body';
      body.dataset.reasonBody = 'true';
      if (item.live) {
        body.appendChild(renderLiveBlocks(item.blocks || [], 'reasonBlocks'));
      } else if (item.blocks && item.blocks.length) {
        body.appendChild(renderBlocks(item.blocks));
      } else {
        body.textContent = item.text;
      }
      node.append(summary, body);
      return node;
    }

    function renderMarkdownDocumentTool(tool) {
      const node = document.createElement('div');
      const card = tool.documentCard;
      node.className = 'tool-card edit expanded' + (tool.ok === false ? ' failed' : '');
      const head = document.createElement('div');
      head.className = 'tool-head';
      const title = document.createElement('strong');
      title.className = 'tool-title-text';
      const body = document.createElement('div');
      body.className = 'tool-body';
      if (tool.documentUnavailable) {
        title.textContent = 'File unavailable';
        body.textContent = 'The saved file is no longer at that location.';
      } else if (tool.documentFormatting) {
        title.textContent = 'Creating document';
        body.textContent = 'Formatting text for ' + (tool.documentFormatting === 'docx' ? 'Word.' : 'PDF.');
      } else if (card.state === 'draft') {
        title.textContent = 'Draft part saved';
        body.textContent = 'The document will be created when the final part is ready.';
      } else if (card.state === 'saved') {
        const word = card.receipt.format === 'docx';
        title.textContent = word ? 'Word document saved' : 'PDF saved';
        const file = document.createElement('div');
        file.textContent = tool.documentFilename;
        body.append(file);
        if (word) {
          const detail = document.createElement('div');
          detail.textContent = 'Open it in Word to check the page layout.';
          body.append(detail);
        }
        if (tool.canOpenFile) {
          const actions = document.createElement('div');
          actions.className = 'tool-receipt-actions';
          const open = document.createElement('button');
          open.type = 'button';
          open.className = 'tool-open-file';
          open.textContent = 'Open file';
          open.addEventListener('click', () => vscode.postMessage({ command: 'openToolFile', agentId: state.selectedAgentId, toolId: tool.id }));
          actions.append(open);
          body.append(actions);
        }
      } else {
        title.textContent = 'Document not created';
        if (card.state === 'invalid') {
          body.textContent = "The agent's document used formatting that cannot be converted. It can fix it and try again.";
          const summary = document.createElement('button');
          summary.type = 'button';
          summary.textContent = 'Show details';
          summary.title = 'Show the lines that need to change.';
          summary.setAttribute('aria-expanded', 'false');
          const list = document.createElement('ul');
          list.hidden = true;
          summary.addEventListener('click', () => {
            list.hidden = !list.hidden;
            summary.setAttribute('aria-expanded', String(!list.hidden));
            summary.textContent = list.hidden ? 'Show details' : 'Hide details';
          });
          for (const line of card.lines) {
            const row = document.createElement('li');
            row.textContent = line;
            list.append(row);
          }
          body.append(summary, list);
        } else if (card.state === 'body') {
          body.textContent = 'Use Markdown for an ordinary report, or use structured blocks for this document.';
        } else {
          body.textContent = tool.detail || tool.summary;
          if (card.draftKept) {
            const kept = document.createElement('div');
            kept.textContent = 'The original draft is available.';
            body.append(kept);
          }
        }
      }
      head.append(title);
      node.append(head, body);
      return node;
    }

    function renderTool(tool) {
      if (tool.documentFormatting || tool.documentCard) return renderMarkdownDocumentTool(tool);
      const node = document.createElement('div');
      if (tool.name === 'command_execution' && tool.callId) { node.dataset.codexActivity = tool.callId; node.tabIndex = -1; }
      const failureKind = tool.ok === false ? (tool.failureKind || 'error') : undefined;
      const blocked = failureKind === 'blocked';
      node.className = 'tool-card ' + (tool.category || 'tool') + (blocked ? ' blocked' : (failureKind ? ' failed' : ''));
      const head = document.createElement('div');
      head.className = 'tool-head';
      const running = tool.phase === 'use';
      const title = document.createElement('div');
      title.className = 'tool-title';
      const titleText = document.createElement('span');
      titleText.className = 'tool-title-text';
      titleText.textContent = tool.title || tool.name;
      title.append(toolIcon(tool), statusDot(running, tool.ok), titleText);
      const stateNode = document.createElement('div');
      stateNode.className = 'tool-state';
      if (tool.notRunReason) stateNode.title = tool.notRunReason;
      if (running) {
        fillRunningToolState(stateNode, tool);
      } else {
        const label = finishedToolLabel(tool);
        const timing = measuredToolTiming(tool);
        stateNode.textContent = timing
          ? label + ' · ' + formatMeasuredDuration(timing.durationMs) + humanWaitText(timing)
          : label + ' · duration not recorded';
      }

      // Collapsed by default so the title row is all a healthy call costs. A blocked call starts open:
      // its error is the reason the card exists.
      if (blocked || isToolExpanded(tool)) { node.classList.add('expanded'); }
      const expand = document.createElement('button');
      expand.className = 'tool-expand';
      expand.type = 'button';
      expand.textContent = '▶'; // CSS rotates it 90° while the card is open
      const syncExpandLabel = () => {
        const open = node.classList.contains('expanded');
        expand.setAttribute('aria-expanded', String(open));
        expand.title = open ? 'Hide details' : 'Show details';
        expand.setAttribute('aria-label', expand.title);
      };
      syncExpandLabel();

      const right = document.createElement('div');
      right.className = 'tool-head-right';
      right.append(stateNode, copyButton(() => toolMarkdown(tool), 'Copy tool card'), expand);
      head.append(title, right);

      // The whole title row is the hit target — the 9px chevron alone is a hard thing to click.
      head.addEventListener('click', () => {
        node.classList.toggle('expanded');
        setToolExpanded(tool, node.classList.contains('expanded'));
        syncExpandLabel();
        handleToolCardToggle(node.classList.contains('expanded'));
      });

      const body = document.createElement('div');
      body.className = 'tool-body';
      body.textContent = tool.summary || tool.name;
      body.appendChild(renderToolTiming(tool));
      if (tool.input) {
        body.appendChild(renderToolDetail('Input', tool.input)); // args — least important, stays collapsed
      }
      if (tool.diff) {
        body.appendChild(renderDiffDetail(tool.diff)); // G-004: expanded + colored
      }
      if (tool.detail && tool.detail !== tool.summary) {
        // G-005: command/test output (run cards) opens expanded and is labeled "Output" — no more
        // clicking to see what npm test printed. Other tools keep a collapsed "Details".
        const toolCheckDetail = tool.detail.includes('\\n\\nCheck received ');
        const isRun = tool.category === 'run' && !toolCheckDetail;
        const isMarkdown = Array.isArray(tool.detailBlocks);
        const details = renderToolDetail(
          isRun ? 'Output' : (isMarkdown ? 'Markdown preview' : 'Details'),
          tool.detail,
          isRun,
          tool.detailBlocks,
          tool.detailTruncatedChars,
        );
        if (toolCheckDetail) details.title = 'The tool check did not hear back in time.';
        body.appendChild(details);
      }
      if (tool.canOpenFile) {
        const actions = document.createElement('div');
        actions.className = 'tool-receipt-actions';
        const openFile = document.createElement('button');
        openFile.className = 'tool-open-file';
        openFile.type = 'button';
        openFile.textContent = tool.detailTruncatedChars
          ? 'Open full file in editor'
          : 'Open file in editor';
        openFile.addEventListener('click', (event) => {
          event.stopPropagation();
          vscode.postMessage({ command: 'openToolFile', agentId: state.selectedAgentId, toolId: tool.id });
        });
        actions.appendChild(openFile);
        body.appendChild(actions);
      }
      node.append(head, body);
      return node;
    }

    function finishedToolLabel(tool) {
      if (tool.notRunReason) return 'Not run';
      if (tool.commandStartedInBackground) return 'Started in background';
      return tool.ok === false ? toolFailureLabel(tool.failureKind || 'error') : 'Done';
    }

    function toolFailureLabel(kind) {
      if (kind === 'result_unknown') return 'Result unknown';
      if (kind === 'read_unavailable') return 'Read result unavailable';
      if (kind === 'outcome_unknown') return 'No result';
      if (kind === 'cancelled') return 'Cancelled';
      if (kind === 'blocked') return 'Blocked';
      if (kind === 'not_found') return 'Not found';
      if (kind === 'integration_error') return 'Integration error';
      return 'Error';
    }

    function absoluteToolTime(value) {
      const when = new Date(value);
      return Number.isFinite(when.getTime()) ? onSystemClock(when.getTime()).toLocaleString() : 'unavailable';
    }

    function toolTimingText(timing) {
      if (!timing) return 'Timing: duration not recorded';
      return 'Started: ' + absoluteToolTime(timing.startedAt)
        + ' · Finished: ' + absoluteToolTime(timing.completedAt)
        + ' · Duration: ' + formatMeasuredDuration(timing.durationMs) + humanWaitText(timing);
    }
    function renderToolTiming(tool) {
      const node = document.createElement('div');
      node.className = 'tool-timing';
      const timing = measuredToolTiming(tool);
      node.textContent = toolTimingText(timing);
      if (timing && (hasInstant(timing.startedAt) || hasInstant(timing.completedAt))) node.dataset.localClock = '';
      return node;
    }

    function groupTimingLabel(timing) {
      return timing.complete
        ? 'Done · span ' + formatMeasuredDuration(timing.spanMs) + humanWaitText(timing)
        : 'Done · partial span';
    }
    function groupTimingText(timing) {
      return timing.complete
        ? 'Group span: ' + formatMeasuredDuration(timing.spanMs) + ' (first start to last finish)'
        : 'Group span: partial (duration not recorded for one or more steps)';
    }
    function renderToolGroup(group) {
      const node = document.createElement('div');
      node.className = 'tool-card ' + (group.category || 'tool') + ' tool-group';
      if (isToolExpanded(group)) node.classList.add('expanded');
      const head = document.createElement('div');
      head.className = 'tool-head';
      const title = document.createElement('div');
      title.className = 'tool-title';
      const titleText = document.createElement('span');
      titleText.className = 'tool-title-text';
      titleText.textContent = toolGroupTitle(group.tools || []);
      title.append(toolIcon(group.tools && group.tools[0]), statusDot(false, true), titleText);

      const stateNode = document.createElement('div');
      stateNode.className = 'tool-state';
      const timing = measuredToolGroupTiming(group.tools || []);
      stateNode.textContent = groupTimingLabel(timing);
      const expand = document.createElement('button');
      expand.className = 'tool-expand';
      expand.type = 'button';
      expand.textContent = '▶';
      const syncExpandLabel = () => {
        const open = node.classList.contains('expanded');
        expand.setAttribute('aria-expanded', String(open));
        expand.title = open ? 'Hide details' : 'Show details';
        expand.setAttribute('aria-label', expand.title);
      };
      syncExpandLabel();

      const right = document.createElement('div');
      right.className = 'tool-head-right';
      right.append(stateNode, copyButton(() => groupMarkdown(group), 'Copy tool group'), expand);
      head.append(title, right);
      head.addEventListener('click', () => {
        node.classList.toggle('expanded');
        setToolExpanded(group, node.classList.contains('expanded'));
        syncExpandLabel();
        handleToolCardToggle(node.classList.contains('expanded'));
      });

      const body = document.createElement('div');
      body.className = 'tool-body tool-group-body';
      const timingNote = document.createElement('div');
      timingNote.className = 'tool-timing';
      timingNote.textContent = groupTimingText(timing);
      body.appendChild(timingNote);
      for (const tool of group.tools || []) {
        body.appendChild(renderTool(tool));
      }
      node.append(head, body);
      return node;
    }

    function renderToolDetail(label, text, open, blocks, truncatedChars) {
      const details = document.createElement('details');
      details.className = 'tool-detail';
      if (open) { details.open = true; }
      const summary = document.createElement('summary');
      summary.textContent = label;
      details.appendChild(summary);
      if (Array.isArray(blocks)) {
        details.appendChild(renderBlocks(blocks));
      } else {
        const pre = document.createElement('pre');
        pre.textContent = Number.isFinite(truncatedChars) && truncatedChars > 0
          ? String(text).replace(/\\n\\[detail truncated \\d+ chars\\]\\s*$/, '')
          : text;
        details.appendChild(pre);
      }
      if (Number.isFinite(truncatedChars) && truncatedChars > 0) {
        const notice = document.createElement('div');
        notice.className = 'tool-truncation';
        notice.textContent = 'Receipt preview truncated by ' + truncatedChars + ' characters. Open the file for the complete content.';
        details.appendChild(notice);
      }
      return details;
    }

    // G-004: write diffs render EXPANDED + red/green colored, so you see what changed without clicking.
    function renderDiffDetail(text) {
      const details = document.createElement('details');
      details.className = 'tool-detail';
      details.open = true;
      const summary = document.createElement('summary');
      summary.textContent = 'Diff';
      const pre = document.createElement('pre');
      for (const line of String(text).split('\\n')) {
        const span = document.createElement('span');
        const cls =
          (line.startsWith('+') && !line.startsWith('+++')) ? 'diff-add' :
          (line.startsWith('-') && !line.startsWith('---')) ? 'diff-del' :
          (line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---')) ? 'diff-meta' : '';
        span.className = 'diff-line' + (cls ? ' ' + cls : '');
        span.textContent = line;
        pre.appendChild(span);
      }
      details.append(summary, pre);
      return details;
    }

    function renderLiveBlocks(blocks, dataKey) {
      const root = renderBlocks([]);
      root.dataset.liveBlocks = 'true';
      if (dataKey) {
        root.dataset[dataKey] = 'true';
      }
      replaceLiveBlocks(root, 0, blocks || []);
      return root;
    }

    function humanSize(bytes) {
      if (!Number.isFinite(bytes)) return '';
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function attachmentKind(file) {
      if (/^image\\//i.test(file.type || '') || /\\.(png|jpe?g|webp|gif|bmp|ico)$/i.test(file.name || '')) return 'image';
      if ((file.type || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.name || '')) return 'pdf';
      return 'file';
    }

    function setAttachmentStatus(message) {
      attachmentStatus.textContent = message || '';
      attachmentStatus.hidden = !message;
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Unable to read file.'));
        reader.readAsDataURL(file);
      });
    }

    function makeImageThumbnail(dataUrl) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          try {
            const max = 96;
            const scale = Math.min(1, max / Math.max(img.width || max, img.height || max));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round((img.width || max) * scale));
            canvas.height = Math.max(1, Math.round((img.height || max) * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) { resolve(undefined); return; }
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/webp', 0.72));
          } catch {
            resolve(undefined);
          }
        };
        img.onerror = () => resolve(undefined);
        img.src = dataUrl;
      });
    }

    async function addFiles(files) {
      if (typeof composerChanged === 'function') composerChanged('attachment');
      setAttachmentStatus('');
      for (const file of Array.from(files || [])) {
        const kind = attachmentKind(file);
        const mime = (file.type || (kind === 'image' ? 'image/png' : kind === 'pdf' ? 'application/pdf' : 'text/plain')).toLowerCase();
        // Listed at once, so a Send pressed now waits for it rather than going without it.
        const entry = { name: file.name || 'attachment', mime, size: file.size, kind, file, thumbnailDataUrl: undefined };
        pendingAttachments.push(entry);
        const staged = stageAttachment(entry);
        const previewed = kind === 'image' ? (file.size > ${MAX_INLINE_IMAGE_BYTES} ? prepareReduced(entry, staged, false) : previewAttachment(entry)) : Promise.resolve();
        entry.staging = staged;
        entry.ready = Promise.all([staged, previewed]);
        renderAttachmentChips();
      }
      renderAttachmentChips();
    }

    // The chip's small preview, kept with the message. A picture that cannot be previewed shows IMG; it is attached
    // all the same.
    async function previewAttachment(entry) {
      entry.previewing = true;
      try { entry.thumbnailDataUrl = await makeImageThumbnail(await readFileAsDataUrl(entry.file)); } catch { entry.thumbnailDataUrl = undefined; }
      entry.previewing = false;
      renderAttachmentChips();
    }

    function prepareReduced(entry, staged, restart) {
      const uploadId = entry.uploadId;
      entry.previewing = true;
      const run = async () => {
        const current = () => entry.uploadId === uploadId;
        let bitmap, canvas;
        try {
          if (!await staged || !current() || (restart && !entry.copyBlob)) return;
          const request = { preflight: true };
          attachmentUploads.set(uploadId, request);
          const facts = await new Promise(resolve => {
            request.wake = () => resolve(request.facts);
            vscode.postMessage({ command: 'attachmentPreflight', uploadId });
          });
          if (!facts || !current()) return;
          let blob = entry.copyBlob, claim = entry.copyClaim;
          if (!blob) {
            bitmap = await createImageBitmap(entry.file, { imageOrientation: 'from-image' });
            const swapped = facts.orientation >= 5;
            if (!current() || bitmap.width !== (swapped ? facts.height : facts.width)
              || bitmap.height !== (swapped ? facts.width : facts.height)) return;
            canvas = document.createElement('canvas');
            const draw = edge => {
              const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
              canvas.width = Math.max(1, Math.round(bitmap.width * scale));
              canvas.height = Math.max(1, Math.round(bitmap.height * scale));
              const ctx = canvas.getContext('2d');
              if (!ctx) throw new Error('Canvas unavailable');
              ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
              return ctx;
            };
            draw(96);
            entry.thumbnailDataUrl = canvas.toDataURL('image/webp', 0.72);
            const rgba = draw(${COPY_MAX_EDGE}).getImageData(0, 0, canvas.width, canvas.height).data;
            let opaque = true;
            for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) { opaque = false; break; }
            const mime = opaque ? 'image/jpeg' : 'image/png';
            const attempts = opaque ? [[${COPY_MAX_EDGE}, .88], [${COPY_MAX_EDGE}, .72], [${COPY_MAX_EDGE}, .55], [1536, .82], [1536, .65], [1024, .75]]
              : [[${COPY_MAX_EDGE}], [1536], [1024], [768], [512]];
            const tried = new Set();
            for (const [edge, quality] of attempts) {
              if (!current()) return;
              draw(edge);
              const key = [canvas.width, canvas.height, quality].join(':');
              if (tried.has(key)) continue;
              tried.add(key);
              const candidate = await new Promise(resolve => canvas.toBlob(resolve, mime, quality));
              if (!candidate || candidate.type !== mime || !candidate.size) return;
              if (candidate.size > ${COPY_MAX_BYTES}) continue;
              const bytes = new Uint8Array(await candidate.arrayBuffer());
              if (mime === 'image/jpeg' ? bytes[0] !== 255 || bytes[1] !== 216 : bytes[0] !== 137 || bytes[1] !== 80) return;
              const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2, '0')).join('');
              blob = candidate;
              claim = { hash, mime, width: canvas.width, height: canvas.height };
              break;
            }
            if (!blob || !current()) return;
            entry.copyBlob = blob;
            entry.copyClaim = claim;
          }
          const upload = { acked: 0, error: '', copy: true };
          attachmentUploads.set(uploadId, upload);
          for (let offset = 0, index = 0; offset < blob.size && current() && !upload.error; index++) {
            const end = Math.min(blob.size, offset + ATTACHMENT_CHUNK_BYTES);
            const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
            if (!current()) return;
            await new Promise(resolve => {
              upload.wake = resolve;
              vscode.postMessage({ command: 'attachmentChunk', uploadId, index, total: blob.size, data: bytesToBase64(bytes),
                copy: { ...claim, generation: facts.generation } });
            });
            offset = end;
          }
        } catch { /* The original remains attached. */ }
        finally {
          if (bitmap) bitmap.close();
          if (canvas) canvas.width = canvas.height = 0;
          attachmentUploads.delete(uploadId);
          if (current()) { entry.previewing = false; renderAttachmentChips(); }
        }
      };
      reductionQueue = reductionQueue.then(run, run);
      return reductionQueue;
    }

    function bytesToBase64(bytes) {
      let binary = '';
      for (let start = 0; start < bytes.length; start += 32768) {
        binary += String.fromCharCode.apply(null, bytes.subarray(start, start + 32768));
      }
      return btoa(binary);
    }

    // v0.9.99: hand one file to the host in pieces. At most ATTACHMENT_CHUNKS_IN_FLIGHT pieces wait for the host's
    // acknowledgement, so neither side ever holds the whole file in a message. Resolves true once the host holds it
    // all; a file the host could not keep, or this page could not read, is named for that file alone and removed.
    async function stageAttachment(entry) {
      attachmentUploadSequence += 1;
      const uploadId = 'up-' + Date.now().toString(36) + '-' + attachmentUploadSequence.toString(36);
      const upload = { acked: 0, error: '', wake: undefined };
      entry.uploadId = uploadId;
      entry.uploading = true;
      attachmentUploads.set(uploadId, upload);
      const current = () => entry.uploadId === uploadId && !upload.error;
      const nextAck = () => new Promise((resolve) => { upload.wake = resolve; });
      const total = entry.file.size;
      let offset = 0;
      let index = 0;
      try {
        do {
          const end = Math.min(total, offset + ATTACHMENT_CHUNK_BYTES);
          const bytes = new Uint8Array(await entry.file.slice(offset, end).arrayBuffer());
          if (!current()) break;
          vscode.postMessage({ command: 'attachmentChunk', uploadId, index, total, data: bytesToBase64(bytes) });
          index += 1;
          offset = end;
          // The host answers the first piece before more go: a file it cannot take costs one piece.
          while (current() && (upload.acked === 0 || index - upload.acked >= ATTACHMENT_CHUNKS_IN_FLIGHT) && upload.acked < index) await nextAck();
        } while (current() && offset < total);
        while (current() && upload.acked < index) await nextAck();
      } catch {
        upload.error = upload.error || 'this page could not read it';
      }
      attachmentUploads.delete(uploadId);
      // Removed, or handed again to a restarted host: that newer upload decides.
      if (entry.uploadId !== uploadId) return false;
      entry.uploading = false;
      if (upload.error) {
        vscode.postMessage({ command: 'attachmentDiscard', uploadId });
        entry.uploadId = undefined;
        pendingAttachments = pendingAttachments.filter((pending) => pending !== entry);
        renderAttachmentChips();
        setAttachmentStatus(entry.name + ' was not attached: ' + upload.error + '.');
        return false;
      }
      renderAttachmentChips();
      return true;
    }

    function onAttachmentChunkAck(message) {
      const upload = attachmentUploads.get(message.uploadId);
      if (!upload || upload.preflight || !!upload.copy !== !!message.copy) return;
      // The first reason is the one that ended the upload; later pieces only echo it.
      if (typeof message.error === 'string' && message.error) upload.error = upload.error || message.error;
      else upload.acked = Math.max(upload.acked, (Number(message.index) || 0) + 1);
      const wake = upload.wake;
      upload.wake = undefined;
      if (wake) wake();
    }

    // The person removed the file, or it is handed over again: the host lets go of the copy it has.
    function forgetAttachmentUpload(entry) {
      if (!entry.uploadId) return;
      vscode.postMessage({ command: 'attachmentDiscard', uploadId: entry.uploadId });
      const upload = attachmentUploads.get(entry.uploadId);
      entry.uploadId = undefined;
      if (upload && upload.wake) {
        const wake = upload.wake;
        upload.wake = undefined;
        wake();
      }
    }

    // v0.9.99: a restarted extension host has none of the files this page handed over; hand them over again.
    function restageAttachments(entries = pendingAttachments) {
      for (const entry of entries) {
        if (!entry.file || !pendingAttachments.includes(entry)) continue;
        forgetAttachmentUpload(entry);
        entry.staging = stageAttachment(entry);
        entry.ready = entry.kind === 'image' && entry.size > ${MAX_INLINE_IMAGE_BYTES}
          ? prepareReduced(entry, entry.staging, true) : entry.staging;
      }
      renderAttachmentChips();
    }

    // v0.9.99: Send waits for its own files still being handed to the host, then sends exactly what was sent at the
    // click, to the agent chosen then. It is never refused for them. Editing, switching agent or drafting another
    // message meanwhile changes only the draft. A file whose chip is removed meanwhile is not sent.
    function intentFiles(intent) {
      return intent.entries.filter((entry) => pendingAttachments.includes(entry));
    }
    function waitForIntentFiles(intent) {
      if (waitingSend !== intent) return;
      const uploading = intentFiles(intent).filter((entry) => entry.uploading || entry.previewing);
      if (uploading.length === 0) {
        waitingSend = undefined;
        setSendStatus('');
        postSendIntent(intent);
        return;
      }
      setSendStatus('Attaching ' + uploading.map((entry) => entry.name).join(', ') + '… Your message is sent as soon as they are attached.');
      // A restarted host hands files over again with new promises, so the wait is checked again after each one.
      void Promise.all(uploading.map((entry) => Promise.resolve(entry.ready || entry.staging).catch(() => undefined)))
        .then(() => waitForIntentFiles(intent));
    }

    function attachmentSizeLabel(bytes) {
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    // v0.9.99: a plain warning, never a stop: the files of this message together exceed what this window can safely
    // hold at once. It follows every added and removed file, and goes when they fit.
    function renderAttachmentWarning() {
      if (!attachmentWarning) return;
      const budget = Number(state && state.attachmentMemoryBudget) || 0;
      const total = pendingAttachments.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
      const message = budget > 0 && pendingAttachments.length > 1 && total > budget
        ? 'These files are ' + attachmentSizeLabel(total) + ' together, more than this VS Code window can safely hold at once (about '
          + attachmentSizeLabel(budget) + '). Sending them in one message may make UnodeAi run out of memory. To be safe, send them '
          + 'in separate messages, or save them in the workspace folder and ask the agent to work on them there.'
        : '';
      attachmentWarning.textContent = message;
      attachmentWarning.hidden = !message;
    }

    function renderAttachmentChips() {
      renderAttachmentWarning();
      attachmentChips.replaceChildren();
      attachmentChips.hidden = pendingAttachments.length === 0;
      pendingAttachments.forEach((attachment) => {
        attachmentChips.appendChild(renderAttachmentChip(attachment, () => {
          forgetAttachmentUpload(attachment);
          pendingAttachments = pendingAttachments.filter((pending) => pending !== attachment);
          if (typeof composerChanged === 'function') composerChanged('attachment');
          renderAttachmentChips();
        }));
      });
    }

    // An image shows its small preview: the one kept with the message, else (in the composer) the file itself. A
    // message from history carries only the preview; an image without one is marked IMG, never as a text file.
    function renderAttachmentChip(attachment, onRemove) {
      const chip = document.createElement('div');
      chip.className = 'attachment-chip';
      const picture = attachment.kind === 'image' ? (attachment.thumbnailDataUrl || attachment.dataUrl) : undefined;
      if (picture) {
        const img = document.createElement('img');
        img.src = picture;
        img.alt = '';
        chip.appendChild(img);
      } else {
        const mark = document.createElement('span');
        mark.className = 'file-mark';
        mark.textContent = attachment.kind === 'pdf' ? 'PDF' : attachment.kind === 'image' ? 'IMG' : 'TXT';
        chip.appendChild(mark);
      }
      const name = document.createElement('span');
      name.className = 'attach-name';
      name.textContent = attachment.name;
      chip.appendChild(name);
      if (attachment.size !== undefined) {
        const size = document.createElement('span');
        size.className = 'attach-size';
        size.textContent = humanSize(attachment.size) + (attachment.uploading ? ' · attaching…' : '');
        chip.appendChild(size);
      }
      if (onRemove && selectedAgent()?.role === 'pm' && /\\.docx$/i.test(attachment.name)) {
        const details = document.createElement('details');
        details.open = attachment.wordViewsOpen === true;
        details.addEventListener('toggle', () => { attachment.wordViewsOpen = details.open; });
        const summary = document.createElement('summary');
        summary.textContent = 'Attach full Word text';
        summary.title = 'Choose which versions the PM may send to a reviewer. Attaching all three uses more context.';
        details.appendChild(summary);
        const estimate = document.createElement('div');
        estimate.textContent = 'Size estimate unavailable.';
        estimate.hidden = !attachment.wordReviewViews?.length;
        for (const [view, text, help] of [
          ['accepted', 'Accepted', 'Text with tracked changes applied.'],
          ['original', 'Original', 'Text with tracked changes rejected.'],
          ['markup', 'Markup with authors', 'Shows tracked changes and who made them.'],
        ]) {
          const label = document.createElement('label');
          label.style.display = 'block';
          label.title = help;
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = attachment.wordReviewViews?.includes(view) === true;
          checkbox.addEventListener('change', () => {
            const views = new Set(attachment.wordReviewViews || []);
            if (checkbox.checked) views.add(view);
            else views.delete(view);
            attachment.wordReviewViews = Array.from(views);
            estimate.hidden = views.size === 0;
            composerChanged('attachment');
          });
          label.append(checkbox, document.createTextNode(' ' + text));
          details.appendChild(label);
        }
        details.appendChild(estimate);
        chip.appendChild(details);
      }
      if (onRemove) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.title = 'Remove attachment';
        remove.textContent = '×';
        remove.addEventListener('click', onRemove);
        chip.appendChild(remove);
      }
      return chip;
    }

    // v0.9.99: a file is named by the host's copy of it; its bytes went over before Send.
    function attachmentPayload(entries) {
      return (entries || pendingAttachments).filter((a) => a.uploadId && !a.uploading).map((a) => ({
        name: a.name,
        mime: a.mime,
        size: a.size,
        kind: a.kind,
        uploadId: a.uploadId,
        thumbnailDataUrl: a.thumbnailDataUrl,
        ...(selectedAgent()?.role === 'pm' && a.wordReviewViews?.length ? { wordReviewViews: a.wordReviewViews } : {}),
      }));
    }

    function setMeterText(text, title) {
      if (!ctxMeter) return;
      ctxMeter.textContent = text;
      ctxMeter.title = title;
    }

    // v0.9.99: what the ring draws, and what its hover text adds. With automatic compaction on, the ring fills toward
    // the resolved trigger and is drawn full at 100% or more; the text gives the actual numbers. Full says compaction
    // is due, never that it has run. Off, or a policy that cannot be read, fills toward the window and says so. No
    // measured size is "unknown": a dashed ring, not 0%.
    // v0.9.100: the sentence whose number the ring draws comes first (Owner, 2026-10-29). With automatic compaction
    // on that is the lead, and the window's share follows it; otherwise the window's share leads and there is no lead.
    function ringReading(meter, usage, hasUsage) {
      if (!hasUsage) return { state: 'unknown', filled: 0, lead: '', detail: '' };
      const tokens = Math.max(0, Number(usage.tokens) || 0);
      const compaction = meter.compaction;
      let share = Number(usage.ratio);
      let lead = '';
      let detail = '';
      if (compaction && compaction.mode === 'automatic' && Number(compaction.triggerTokens) > 0) {
        const trigger = Number(compaction.triggerTokens);
        share = tokens / trigger;
        lead = share >= 1
          ? 'Automatic compaction is due: ' + tokens.toLocaleString() + ' tokens have reached its point of '
            + trigger.toLocaleString() + '. The next turn checks it.'
          : 'This conversation is ' + Math.round(share * 100) + '% of the way to automatic compaction at '
            + trigger.toLocaleString() + ' tokens.';
        // Smart Mode may serve a turn with another model, whose point can differ. Before any turn the configured
        // model's point is all the host knows.
        if (compaction.basis === 'configured-model') {
          lead += ' This is the point for the configured model; a turn served by another model can differ.';
        }
      } else if (compaction && compaction.mode === 'off') {
        detail = ' Automatic compaction is off.';
      } else if (compaction && compaction.mode === 'unavailable') {
        detail = ' Automatic compaction is not available for this agent, so the ring shows the window.';
      }
      detail += BACKGROUND_TEXT[meter.background] || '';
      const clamped = Math.min(1, Math.max(0, Number.isFinite(share) ? share : 0));
      return {
        state: share >= 1 ? 'due' : share >= 0.7 ? 'warn' : 'measured',
        filled: Math.round(clamped * 100),
        lead,
        detail,
      };
    }

    const BACKGROUND_TEXT = {
      preparing: ' A summary is being prepared in the background; your turns are not held up by it.',
      ready: ' A summary is ready and is applied at the next turn that needs it.',
      applied: ' The last background summary was applied.',
      'not-applied': ' The last background summary was not applied: the conversation had changed, or it no longer saved enough.',
      failed: ' The last background summary failed, and automatic compaction is not retried in this session while the '
        + 'request fits. Click to compact now.',
      cancelled: ' The last background summary was cancelled.',
    };

    function updateComposer() {
      if (awaitingDraftState) { input.disabled = sendButton.disabled = agentSelect.disabled = true; return; }
      const repair = state.repair;
      const firstUse = typeof firstUseState === 'function' ? firstUseState() : null;
      const missingKey = repair === 'missing-credential';
      credentialRepair.hidden = !missingKey || !!firstUse;
      if (!credentialRepair.hidden) {
        credentialRepairText.textContent = state.repairCopy.title;
        credentialRepairAction.title = state.repairCopy.actionTitle;
      }
      if (firstUse) {
        const canChooseTask = firstUse.phase === 'task' && !state.firstUseInWorkbench;
        const keepSuggestion = !input.value && !!firstUse.taskKind && firstUse.taskKind !== 'own';
        firstUseOwnLabel.hidden = !canChooseTask;
        input.disabled = !canChooseTask || !!firstUse.checking;
        sendButton.disabled = input.disabled || (!input.value.trim() && !keepSuggestion);
        sendButton.hidden = !canChooseTask;
        input.hidden = !canChooseTask;
        sendButton.textContent = 'Continue';
        sendButton.title = firstUse.checking ? 'Checking your connections…'
          : keepSuggestion ? 'Continue with the selected task.'
            : input.value.trim() ? 'Keep this task and continue.' : 'Choose a task or write your own.';
        sendButton.setAttribute('aria-label', sendButton.textContent);
        stopButton.hidden = true;
        steerHint.hidden = true;
        input.placeholder = 'Write or edit your task.';
        input.setAttribute('aria-label', 'Your own task');
        return;
      }
      firstUseOwnLabel.hidden = true;
      if (input.hidden) input.hidden = false;
      if (sendButton.hidden) sendButton.hidden = false;
      const disabled = !state.selectedAgentId || (!!repair && !missingKey);
      const running = state.runningAgentIds.includes(state.selectedAgentId);
      const agent = state.agents.find((agent) => agent.id === state.selectedAgentId);
      const canSteer = agent?.canSteer !== false;
      input.disabled = disabled;
      sendButton.disabled = disabled || missingKey;
      if (typeof attachButton !== 'undefined' && attachButton) attachButton.disabled = disabled;
      // Icon only. The word now lives in title + aria-label, so it is a hover away for a mouse and
      // always present for a screen reader. The GLYPH still carries the state change on its own: an
      // up-arrow sends, a bolt steers a running agent, a down-arrow queues behind one — three different
      // actions that used to be told apart by three different words in the same button.
      const sendLabel = running
        ? (canSteer ? 'Send a steering message to the running agent' : 'Queue a follow-up for after this turn')
        : 'Send';
      sendButton.textContent = running ? (canSteer ? '⚡' : '↓') : '↑';
      sendButton.title = sendLabel;
      sendButton.setAttribute('aria-label', sendLabel);
      stopButton.hidden = !running;
      stopButton.disabled = disabled || !running;
      // A coordinator that dispatched async work RELEASES its turn, so it is genuinely idle and reachable —
      // Send stays enabled (that is the feature). But say that work is still out, or the PM looks idle and
      // then wakes up on its own, which reads as a glitch.
      const out = (state.delegatingCounts || {})[state.selectedAgentId] || 0;
      const waiting = (state.waitingResultCounts || {})[state.selectedAgentId] || 0;
      if (running && waiting > 0) {
        steerHint.hidden = false;
        steerHint.textContent = waiting === 1
          ? '1 teammate’s result is waiting. The PM will handle it after this turn.'
          : waiting + ' results from teammates are waiting. The PM will handle them after this turn.';
      } else if (running) {
        steerHint.hidden = false;
        steerHint.textContent = canSteer
          ? 'Agent is working — your message will steer it. Use Stop to cancel.'
          : 'Your message is queued for the next turn. Stop ends the current turn.';
      } else if (out > 0) {
        steerHint.hidden = false;
        steerHint.textContent = out === 1
          ? 'A teammate is still working on 1 task. The result will appear here.'
          : out + ' tasks are still with teammates. Results will appear here.';
      } else {
        steerHint.hidden = true;
      }
      const recipient = 'Message ' + (agent?.name || 'the selected agent');
      const placeholder = repair && !missingKey
        ? 'Complete setup to message an agent'
        : state.mode === 'plan'
        ? recipient + ' [PLAN] Discuss, analyze, and plan only — @file to attach'
        : recipient + ' — @path to attach a file';
      if (input.getAttribute('aria-label') !== placeholder) input.setAttribute('aria-label', placeholder);
      const displayedPlaceholder = replySuggestion?.text || placeholder;
      if (input.placeholder !== displayedPlaceholder) input.placeholder = displayedPlaceholder;
      planMode.disabled = disabled || running;
      actMode.disabled = disabled || running;
      agentSelect.disabled = state.agents.length === 0;

      // The denominator is as consequential as the percentage: a precise-looking ratio against an assumed
      // 1M window is exactly how the guard became invisible. Keep measured, user-configured, provider-refused
      // and assumed distinct rather than teaching people to distrust the label when the value is finally real.
      //
      // And say WHY there is no number. A pill that renders blank when the runtime cannot report reads as a
      // broken control, which is how v0.9.50's meter was reported: "I installed it and there is no button."
      // There was a button. It had nothing to say and said nothing.
      const meter = state.contextMeter;
      const usage = meter && meter.kind === 'usage' ? meter.usage : undefined;
      const hasUsage = usage
        && Number.isFinite(Number(usage.window))
        && Number(usage.window) > 0
        && Number.isFinite(Number(usage.ratio));
      // The sidebar shows only the ring (Owner, 2026-10-27); the Workbench session bar keeps the text reading.
      if (ctxMeter) {
        ctxMeter.classList.toggle('is-gone', !meter);
        ctxMeter.classList.toggle('warn', !!hasUsage && Number(usage.ratio) >= 0.7);
      }
      if (ctxCompact) {
        // The button stays PRESENT whenever an agent is selected, and disabled when there is nothing to
        // compact. Hiding it taught the last release's lesson the hard way: an absent control and an
        // unavailable one look identical, and its hover text is where the reason belongs.
        ctxCompact.classList.toggle('is-gone', !meter);
        compactInFlight = false;
        if (ctxRingGlyph) ctxRingGlyph.textContent = COMPACT_GLYPH;
        // A native runtime that has not reported a size yet can still be asked to compact.
        ctxCompact.disabled = !hasUsage && !(meter && meter.kind === 'awaiting-report');
        const ring = ringReading(meter, usage, hasUsage);
        ctxCompact.setAttribute('data-ring', ring.state);
        if (ctxRingFill) ctxRingFill.setAttribute('stroke-dasharray', ring.filled + ' 100');
        if (hasUsage) {
          const source = usage.source === 'measured'
            ? 'a measured'
            : usage.source === 'configured'
              ? 'a configured'
              : usage.source === 'observed'
                ? 'a provider-refused'
                : 'an assumed';
          const percent = Math.max(0, Math.round(Number(usage.ratio) * 100));
          const windowTokens = Number(usage.window).toLocaleString();
          const label = percent + '% of ' + source + ' ' + windowTokens + ' tokens';
          setMeterText(label, label + ' held by this agent.');
          ctxCompact.title = 'Summarizes older messages to free space. ' + (ring.lead
            ? 'Summarise older turns now. ' + ring.lead + ' The conversation holds ' + percent + '% of ' + source + ' ' + windowTokens
              + '-token window.' + ring.detail
            : 'Summarise older turns now. ' + label + '.' + ring.detail);
        } else if (meter && meter.kind === 'not-started') {
          setMeterText('Context — start the agent', 'This agent is not running, so there is no conversation to measure yet.');
          ctxCompact.title = 'This agent is not running, so there is nothing held here to compact. '
            + 'Start it and the meter fills in.';
        } else if (meter && meter.kind === 'awaiting-report') {
          setMeterText('Context — measured after the next reply', 'This runtime reports the size of its conversation with each reply. None has arrived since it '
            + 'started or last compacted.');
          ctxCompact.title = 'Summarizes older messages to free space. Ask the runtime to summarise this conversation now. It reports the size again with its next reply.';
        } else if (meter) {
          setMeterText('Context — managed by the runtime', 'This agent runs through a CLI that owns its own context window.');
          ctxCompact.title = 'This agent runs through a CLI that owns its own context window. UnodeAi cannot '
            + 'measure it and has nothing of its own to compact, so it reports that instead of showing a zero.';
        }
        ctxCompact.setAttribute('aria-label', ctxCompact.title);
      }
    }

    function selectedIsRunning() {
      return state.runningAgentIds.includes(state.selectedAgentId);
    }

    // Auto-grow the composer: height follows content up to COMPOSER_MAX_H, then it scrolls.
    // Keep COMPOSER_MAX_H in sync with the textarea max-height in CSS.
    const COMPOSER_MAX_H = 200;
    const COMPOSER_MIN_H = 46; // keep in sync with the textarea's min-height/height in CSS
    function autoGrow() {
      if (!input || !input.style) return; // no-op outside a real DOM (unit-test eval)
      // A height derived from scrollHeight is only meaningful once the box has a width. Measured while
      // the container is still 0-wide — a sidebar mid-reveal — every line wraps, scrollHeight comes back
      // enormous, and the box sticks at its maximum until the next keystroke. Skip and let the resize
      // observer below run it again when the layout is real.
      if (!input.clientWidth) return;
      const scrollTop = transcript.scrollTop;
      const following = shouldAutoScroll(isNearBottom());
      const column = composerColumnRoom();
      const max = column ? Math.max(COMPOSER_MIN_H, Math.min(composerMaxHeight(), column.room)) : composerMaxHeight();
      const showPreview = voiceDraftPreview && !voiceDraftPreview.hidden;
      input.style.height = showPreview ? COMPOSER_MIN_H + 'px' : 'auto';
      const sh = (showPreview ? voiceDraftPreview.scrollHeight + 2 : input.scrollHeight) || 0;
      input.style.height = Math.max(Math.min(sh, max), COMPOSER_MIN_H) + 'px';
      input.style.overflowY = sh > max && (input.value || replySuggestion) ? 'auto' : 'hidden';
      if (showPreview && typeof voiceDraftWords.getClientRects === 'function') {
        voiceDraftPreview.scrollTop = 0;
        const rects = voiceDraftWords.getClientRects();
        if (rects.length) {
          const viewport = voiceDraftPreview.getBoundingClientRect();
          voiceDraftPreview.scrollTop = Math.max(0, Math.ceil(rects[rects.length - 1].bottom - viewport.bottom + 8));
        }
      }
      // Not even the box's smallest height fits beside the transcript's minimum: the transcript gives way, down to
      // its own padding. A pending decision is never shrunk for the box: if the column is still too short, the page
      // scrolls as before, and the decision keeps its full height.
      if (column && column.room < COMPOSER_MIN_H) {
        const short = COMPOSER_MIN_H - column.room;
        const transcriptGives = Math.min(short, column.transcriptMin - column.transcriptFloor);
        transcript.style.minHeight = (column.transcriptMin - transcriptGives) + 'px';
      }
      // Commit the floating dock's padding change before restoring the transcript offset. Waiting for its
      // observer leaves an intermediate bottom offset that the next reply can mistake for manual scrolling.
      if (document.body.classList.contains('container-workbench')
        && !document.body.classList.contains('approval-dock-inline')) measureApprovalDockHeight();
      // The temporary measuring styles can enlarge the viewport and clamp the reader's offset.
      if (following) pinTranscriptToBottom('auto');
      else if (transcript.scrollTop !== scrollTop) transcript.scrollTop = scrollTop;
      updateBackToLatest();
    }

    /**
     * v0.9.106 (Owner, 2026-11-18): where the message box is part of the page's column (the sidebar Chat, and a
     * Workbench whose composer is back in the column), Send stays in view and the page itself does not scroll in any
     * Chat tall enough to hold the box at its smallest beside the rows around it. The box's cap is also the room the
     * column leaves it with the transcript at its usable minimum (120px in the sidebar, 72px in a short Workbench,
     * none in first use); with less room than the box's smallest height, the transcript gives way below that minimum.
     * A pending decision is never shrunk: in a column too short for it, the box at its smallest and Send, the page
     * scrolls as before.
     * Returns undefined where the composer floats over the transcript: there it is always in view. Measured from the
     * rows as they are now, so a wrapped control row, a strip, warnings or chips are counted.
     */
    function composerColumnRoom() {
      if (typeof getComputedStyle !== 'function' || !transcript || !transcript.style) return undefined;
      transcript.style.minHeight = '';
      const items = [];
      const collect = (parent) => {
        for (const element of Array.from(parent.children || [])) {
          const style = getComputedStyle(element);
          if (style.display === 'contents') { collect(element); continue; }
          if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') continue;
          items.push({ element, style });
        }
      };
      collect(document.body);
      if (!items.some((item) => item.element.contains(input))) return undefined;
      const bodyStyle = getComputedStyle(document.body);
      let used = cssPixels(bodyStyle.paddingTop) + cssPixels(bodyStyle.paddingBottom)
        + Math.max(0, items.length - 1) * cssPixels(bodyStyle.rowGap);
      let transcriptMin = 0;
      let transcriptFloor = 0;
      for (const { element, style } of items) {
        used += cssPixels(style.marginTop) + cssPixels(style.marginBottom);
        if (element === transcript) {
          // It scrolls inside itself; it cannot be smaller than its own padding and border.
          transcriptFloor = cssPixels(style.paddingTop) + cssPixels(style.paddingBottom)
            + cssPixels(style.borderTopWidth) + cssPixels(style.borderBottomWidth);
          transcriptMin = Math.max(cssPixels(style.minHeight), transcriptFloor);
          continue;
        }
        const height = element.getBoundingClientRect().height;
        used += height;
        if (element.contains(input)) used -= input.getBoundingClientRect().height;
      }
      return { room: document.body.clientHeight - used - transcriptMin, transcriptMin, transcriptFloor };
    }

    // v0.9.106: the first-use goal box has a lower cap in CSS, a share of the Chat's height; the box scrolls past
    // whichever cap applies now. Anywhere else the CSS cap is COMPOSER_MAX_H itself.
    function composerMaxHeight() {
      const cap = typeof getComputedStyle === 'function' ? Number.parseFloat(getComputedStyle(input).maxHeight) : NaN;
      return cap > 0 ? Math.min(cap, COMPOSER_MAX_H) : COMPOSER_MAX_H;
    }

    // The same text needs a different height in a 300px sidebar than in a full-width editor, and the
    // container can change width long after load — on reveal, on a drag, on a zoom change.
    if (input && typeof ResizeObserver === 'function') {
      let lastWidth = 0;
      new ResizeObserver(() => {
        if (input.clientWidth && input.clientWidth !== lastWidth) {
          lastWidth = input.clientWidth;
          autoGrow();
        }
      }).observe(input);
      // v0.9.106: the rows that share the column with the box. None of them changes height with the box, so fitting
      // the box again cannot feed back into this observer.
      const columnRows = new ResizeObserver(() => autoGrow());
      for (const id of ['sessionSummary', 'plan', 'approvals', 'attachmentStatus', 'attachmentWarning',
        'sendStatus', 'draftStatus', 'firstUseNotice', 'attachmentChips']) {
        const row = document.getElementById(id);
        if (row) columnRows.observe(row);
      }
      for (const row of [document.querySelector('.topbar'), document.querySelector('.approval-bar')]) {
        if (row) columnRows.observe(row);
      }
    }
    /**
     * Put the composer back to one line. Send calls THIS, not autoGrow().
     *
     * autoGrow re-derives the height from scrollHeight, which needs the browser to reflow the emptied
     * textarea before we read it — and a read that depends on layout timing, visibility, or a leftover
     * scrollbar is a read that can come back wrong, leaving the box stuck tall after a send. The height
     * after a send is not something to compute: it is a known constant. Set it.
     */
    function resetComposerHeight() {
      if (!input || !input.style) return;
      input.style.height = COMPOSER_MIN_H + 'px';
      input.style.overflowY = 'hidden';
    }

    // VS Code preserves webview state across a hidden/moved/restored Workbench. Merge every field so draft
    // and tool-expansion updates cannot erase one another (or a future state field).
    function persistUiSnapshot() {
      if (awaitingDraftState) return;
      if (typeof vscode.setState !== 'function') return;
      const liveAgents = new Set((state.agents || []).map((agent) => agent.id));
      for (const agentId of Object.keys(expandedToolIdsByAgent)) {
        if (!liveAgents.has(agentId)) delete expandedToolIdsByAgent[agentId];
      }
      const previous = typeof vscode.getState === 'function' ? (vscode.getState() || {}) : {};
      const next = Object.assign({}, previous, { draftsByAgent, expandedToolIdsByAgent, draftSeqKnown: knownDraftSeq });
      if ('${container}' === 'sidebar') next.draftPage = initialProjection.page;
      if (previous.draftsByAgent && Object.keys(previous.draftsByAgent).length) delete next.draft;
      vscode.setState(next);
    }

    // Drafts belong to agents, not the container: preserve at most 20 least-recently-edited entries and
    // remove a sent/removed agent's text.
    function persistUiState(agentId = state.selectedAgentId, drop = false) {
      if (awaitingDraftState) return;
      if (agentId && !drop && (!mountedDraft || mountedDraft.agentId !== agentId || mountedDraft.epoch !== draftEpoch(agentId) ||
        mountedDraft.revision !== (draftsByAgent[agentId]?.editedAt || 0))) return;
      if (agentId) {
        const previous = draftsByAgent[agentId];
        if (drop || !input.value) {
          delete draftsByAgent[agentId];
          // A deletion is a revision too, so the saved copy can tell it from older text.
          if (previous) draftRevision = Math.max(Date.now(), draftRevision + 1);
        } else {
          const epoch = draftEpoch(agentId) || (previous ? previous.epoch : 0);
          // Saving text that did not change is not an edit. It keeps its revision and basis, so a send of exactly
          // this text still makes it stale, also after a reload; only a real change is newer than the send.
          if (!previous || previous.text !== input.value || previous.epoch !== epoch) {
            draftsByAgent[agentId] = { text: input.value, editedAt: Math.max(Date.now(), draftRevision + 1), epoch, basis: knownDraftSeq };
            draftRevision = draftsByAgent[agentId].editedAt;
          }
        }
        const current = draftsByAgent[agentId];
        if (mountedDraft?.agentId === agentId) mountedDraft.revision = current?.editedAt || 0;
        if ((previous ? previous.text : '') !== (current ? current.text : '')) scheduleDraftBackup(agentId);
      }
      pruneDrafts();
      persistUiSnapshot();
    }

    // The copy is sent after a short pause in typing, and at least every two seconds while typing goes on; a deletion is
    // sent at once, so a reload cannot bring back text the user removed. Nothing here sends a message to an agent.
    function scheduleDraftBackup(agentId) {
      if (!draftSurface || !draftSurface.available || !agentId) return;
      if (state.rosterFailed) { renderDraftStatus(); return; }
      const firstUnsent = draftBackupTimers[agentId] !== undefined ? draftBackupFirstUnsent[agentId] : Date.now();
      draftBackupFirstUnsent[agentId] = firstUnsent;
      clearTimeout(draftBackupTimers[agentId]);
      const wait = draftsByAgent[agentId]
        ? Math.max(0, Math.min(DRAFT_BACKUP_DELAY_MS, firstUnsent + DRAFT_BACKUP_MAX_WAIT_MS - Date.now()))
        : 0;
      draftBackupTimers[agentId] = setTimeout(() => postDraftBackup(agentId), wait);
      const previous = draftBackupStates[agentId];
      draftBackupStates[agentId] = { state: 'pending', since: previous && previous.state === 'pending' ? previous.since : Date.now() };
      clearTimeout(draftStatusTimer);
      draftStatusTimer = setTimeout(renderDraftStatus, DRAFT_BACKUP_DELAY_MS + DRAFT_BACKUP_SLOW_MS);
      renderDraftStatus();
    }

    function postDraftBackup(agentId) {
      delete draftBackupTimers[agentId];
      delete draftBackupFirstUnsent[agentId];
      if (!draftSurface || state.rosterFailed) return;
      const entry = draftsByAgent[agentId];
      const text = entry ? entry.text : '';
      const overLimit = text.length > draftSurface.draftChars;
      const revision = entry ? entry.editedAt : draftRevision;
      postedDraftRevisions[agentId] = revision;
      vscode.postMessage(Object.assign({
        command: 'draftEdit', surface: draftSurface.surface, agentId, text: overLimit ? '' : text, revision,
        epoch: entry ? entry.epoch : draftEpoch(agentId),
      }, overLimit ? { overLimit: true } : {}));
    }

    // A send retires the saved copy of its own text once the host accepts it, so a copy still waiting is not sent.
    function draftSendFields(agentId) {
      if (!draftSurface) return {};
      clearTimeout(draftBackupTimers[agentId]);
      delete draftBackupTimers[agentId];
      delete draftBackupFirstUnsent[agentId];
      if (draftBackupStates[agentId] && draftBackupStates[agentId].state === 'pending') delete draftBackupStates[agentId];
      draftRecoveryNotice = '';
      renderDraftStatus();
      return { draftSurface: draftSurface.surface, draftRevision: draftsByAgent[agentId] ? draftsByAgent[agentId].editedAt : draftRevision };
    }

    // An accepted send names the mark that made its saved text stale. Text changed after that send is not stale.
    function noteDraftAcknowledged(seq, agentId, sentRevision) {
      const mark = draftCount(seq);
      knownDraftSeq = Math.max(knownDraftSeq, mark);
      const entry = agentId ? draftsByAgent[agentId] : undefined;
      if (entry && entry.editedAt > sentRevision) entry.basis = Math.max(entry.basis, mark);
      if (mark) persistUiSnapshot();
    }

    // A rejected send keeps its text, so the copy must hold it. A revision already sent for copying is not sent again.
    function resumeDraftBackup(agentId) {
      const entry = draftsByAgent[agentId];
      if (draftSurface && entry && postedDraftRevisions[agentId] !== entry.editedAt) scheduleDraftBackup(agentId);
    }

    // Once when the page starts: report the drafts it holds, so the copy matches this page and stale text goes.
    function syncDraftsAtStart() {
      if (awaitingDraftState || syncedInitialDrafts || !draftSurface || !draftSurface.available || state.rosterFailed) return;
      syncedInitialDrafts = true;
      const drafts = Object.keys(draftsByAgent).map((agentId) => {
        const entry = draftsByAgent[agentId];
        const overLimit = entry.text.length > draftSurface.draftChars;
        syncedDraftRevisions[agentId] = entry.editedAt;
        postedDraftRevisions[agentId] = entry.editedAt;
        draftBackupStates[agentId] = { state: 'pending', since: Date.now() };
        return Object.assign({ agentId, text: overLimit ? '' : entry.text, revision: entry.editedAt, epoch: entry.epoch, basis: entry.basis },
          overLimit ? { overLimit: true } : {});
      });
      vscode.postMessage({ command: 'draftSync', surface: draftSurface.surface, drafts });
      persistUiSnapshot();
    }

    function applyDraftBackup(message) {
      if (awaitingDraftState || !draftSurface || !message || message.surface !== draftSurface.surface || !Array.isArray(message.results)) return;
      for (const result of message.results) {
        if (!result || typeof result.agentId !== 'string') continue;
        knownDraftSeq = Math.max(knownDraftSeq, draftCount(result.basis));
        const entry = draftsByAgent[result.agentId];
        if (result.state === 'over-budget') {
          draftBackupStates[result.agentId] = { state: 'over-budget' };
          continue;
        }
        // Only the newest revision this page sent says what the copy holds now.
        if (draftCount(result.revision) !== postedDraftRevisions[result.agentId]) continue;
        draftBackupStates[result.agentId] = { state: typeof result.state === 'string' ? result.state : 'failed' };
        if (result.state === 'saved' && entry && entry.editedAt === draftCount(result.revision)) {
          entry.basis = Math.max(entry.basis, draftCount(result.basis));
        }
      }
      persistUiSnapshot();
      renderDraftStatus();
    }

    // The host found these restored drafts stale: their text was sent, or their agent was removed, after they were made.
    function applyDraftDropped(message) {
      if (awaitingDraftState || !draftSurface || !message || message.surface !== draftSurface.surface || !Array.isArray(message.agentIds)) return;
      for (const agentId of message.agentIds) {
        const entry = draftsByAgent[agentId];
        if (!entry || entry.editedAt !== syncedDraftRevisions[agentId]) continue;
        delete draftsByAgent[agentId];
        delete draftBackupStates[agentId];
        if (agentId === state.selectedAgentId) {
          restoreDraftForAgent(agentId);
          autoGrow();
        }
      }
      persistUiSnapshot();
      renderDraftStatus();
    }

    function renderDraftStatus() {
      if (!draftStatus) return;
      let message = '';
      if (awaitingDraftState) message = 'Restoring draft...';
      else if (draftSurface) {
        const agentId = state.selectedAgentId;
        const entry = agentId ? draftsByAgent[agentId] : undefined;
        const backup = agentId ? draftBackupStates[agentId] : undefined;
        const chars = (count) => Number(count).toLocaleString('en-US');
        if (draftRecoveryNotice === 'restored') {
          message = 'This Workbench restored unsent text from its last saved copy. Text typed in the old tab after that copy was saved is not here.';
        } else if (draftRecoveryNotice === 'nothing-saved') {
          message = 'UnodeAi had no saved copy of unsent text from the old Workbench tab.';
        } else if (entry && (!draftSurface.available || (backup && backup.state === 'unavailable'))) {
          message = 'This draft has no saved copy: UnodeAi keeps one only while a workspace folder is open. Only this tab holds it.';
        } else if (entry && state.rosterFailed) {
          message = 'UnodeAi did not load the team, so no copy of this draft is being saved. Only this tab holds its current text.';
        } else if (entry && entry.text.length > draftSurface.draftChars) {
          message = 'This draft is longer than ' + chars(draftSurface.draftChars) + ' characters, so it has no saved copy. Only this tab holds it.';
        } else if (entry && backup && backup.state === 'over-budget') {
          message = 'UnodeAi saves up to ' + chars(draftSurface.surfaceChars) + ' characters of unsent text, so this draft has no saved copy. Only this tab holds it.';
        } else if (entry && backup && backup.state === 'failed') {
          message = 'UnodeAi could not save a copy of this draft. Only this tab holds it.';
        } else if (entry && backup && backup.state === 'pending' && Date.now() - backup.since >= DRAFT_BACKUP_DELAY_MS + DRAFT_BACKUP_SLOW_MS) {
          message = 'Saving a copy of this draft…';
        }
      }
      draftStatus.textContent = message;
      draftStatus.hidden = !message;
    }

    function setSendStatus(message) {
      if (!sendStatus) return;
      sendStatus.textContent = message || '';
      sendStatus.hidden = !message;
    }

    function nextSendRequestId() {
      sendRequestSequence += 1;
      return 'send-' + Date.now().toString(36) + '-' + sendRequestSequence.toString(36);
    }

    function clearComposer(agentId, sentAttachments) {
      // The box shows the selected agent's text. A send of another agent clears that agent's draft, not the box.
      const shown = !agentId || agentId === state.selectedAgentId;
      if (shown) input.value = '';
      persistUiState(agentId, true);
      removeSentAttachments(sentAttachments);
      if (typeof setAttachmentStatus === 'function') setAttachmentStatus('');
      if (shown) resetComposerHeight();
    }

    // Only the attachments a send carried go; one added while it waited stays.
    function removeSentAttachments(sentAttachments) {
      if (typeof pendingAttachments === 'undefined' || !sentAttachments || sentAttachments.length === 0) return;
      const kept = pendingAttachments.filter((attachment) => sentAttachments.indexOf(attachment) < 0);
      if (kept.length === pendingAttachments.length) return;
      if (typeof forgetAttachmentUpload === 'function') {
        for (const entry of sentAttachments) if (pendingAttachments.includes(entry)) forgetAttachmentUpload(entry);
      }
      pendingAttachments = kept;
      if (typeof renderAttachmentChips === 'function') renderAttachmentChips();
    }

    // An accepted send settles what it sent, whenever its acknowledgement comes. That agent's draft is cleared only
    // if it did not change since Send (edit-then-restore is a change; choosing another agent is not). Newer text
    // stays, with its saved copy, and the send no longer makes it stale. The attachments it carried go either way.
    function settleAcceptedSend(sent, draftSeq) {
      const entry = draftsByAgent[sent.agentId];
      if ((entry ? entry.editedAt : 0) === sent.agentRevision) {
        clearComposer(sent.agentId, sent.attachments);
      } else {
        noteDraftAcknowledged(draftSeq, sent.agentId, sent.agentRevision);
        removeSentAttachments(sent.attachments);
      }
    }

    // No acknowledgement arrived: give the composer back with the draft untouched. Never resend on its own;
    // the host cannot prove whether a dead process accepted the message.
    function markSendUnconfirmed(requestId, restage = true) {
      if (!pendingSend || pendingSend.requestId !== requestId) return;
      clearTimeout(pendingSend.timer);
      unconfirmedSend = pendingSend;
      pendingSend = undefined;
      setSendStatus(SEND_UNCONFIRMED_NOTICE);
      if (restage && typeof restageAttachments === 'function') restageAttachments(unconfirmedSend.attachments);
    }

    // A state from a different host instance means the extension host restarted: the new one cannot answer a send
    // the old one never received, so resolve it now instead of waiting for the timeout.
    function noteHostInstance(next) {
      if (!next || typeof next.hostInstanceId !== 'string') return;
      const restarted = !!knownHostInstanceId && next.hostInstanceId !== knownHostInstanceId;
      // Cancellation points count per host. A restarted host starts its own, and a Send still waiting for its files is
      // measured from it: a Stop of the earlier host that this page observed already ended the Send, but one it never
      // observed is unknown to the new host and cannot be checked.
      const generation = Number(next.stopGeneration) || 0;
      stopSeen = restarted ? generation : Math.max(stopSeen, generation);
      if (restarted && waitingSend) waitingSend.stopSeen = stopSeen;
      if (restarted && pendingSend) {
        markSendUnconfirmed(pendingSend.requestId, false);
      }
      if (restarted && typeof restageAttachments === 'function') {
        restageAttachments();
        // The restarted host knows nothing of a Send still waiting for its files; it is told again.
        if (waitingSend && waitingSend.id) {
          vscode.postMessage({ command: 'sendWaiting', agentId: waitingSend.agentId, intentId: waitingSend.id, stopSeen: waitingSend.stopSeen });
        }
      }
      knownHostInstanceId = next.hostInstanceId;
    }

    function acceptComposerSend(message) {
      if (!message) return;
      noteDraftAcknowledged(message.draftSeq);
      if (unconfirmedSend && message.requestId === unconfirmedSend.requestId) {
        // Delivered after all. No newer send is waiting: starting one forgets the unconfirmed send.
        const late = unconfirmedSend;
        unconfirmedSend = undefined;
        settleAcceptedSend(late, message.draftSeq);
        setSendStatus('');
        return;
      }
      if (!pendingSend || message.requestId !== pendingSend.requestId) return;
      clearTimeout(pendingSend.timer);
      const sent = pendingSend;
      pendingSend = undefined;
      settleAcceptedSend(sent, message.draftSeq);
      setSendStatus('');
    }

    function rejectComposerSend(message) {
      if (message && unconfirmedSend && message.requestId === unconfirmedSend.requestId) {
        unconfirmedSend = undefined;
        setSendStatus(typeof message.reason === 'string' && message.reason.trim()
          ? message.reason.trim()
          : 'The message was not sent. Your draft was kept.');
        return;
      }
      if (!pendingSend || !message || message.requestId !== pendingSend.requestId) return;
      clearTimeout(pendingSend.timer);
      const agentId = pendingSend.agentId;
      const entries = pendingSend.attachments;
      pendingSend = undefined;
      if (typeof restageAttachments === 'function') restageAttachments(entries);
      const reason = typeof message.reason === 'string' && message.reason.trim()
        ? message.reason.trim()
        : 'The message was not sent. Your draft was kept.';
      setSendStatus(reason);
      // The input and persisted draft deliberately stay untouched. The next keystroke keeps the draft
      // durable even if the webview is hidden before the user retries.
      if (input.value) persistUiState(agentId);
      resumeDraftBackup(agentId);
      if (typeof input.focus === 'function') input.focus();
    }

    function send() {
      if (awaitingDraftState) return;
      if (typeof composerChanged === 'function') composerChanged('send');
      const firstUse = typeof firstUseState === 'function' ? firstUseState() : null;
      if (firstUse) {
        updateComposer();
        if (!sendButton.disabled) chooseFirstUseTask();
        return;
      }
      if (state.repair === 'missing-credential') {
        if (input.value.trim() || pendingAttachments.length > 0) {
          setSendStatus('Add an API key to send this. Your draft is kept.');
        }
        return;
      }
      if (state.repair || pendingSend) return;
      if (waitingSend) {
        setSendStatus('Your previous message is still being attached. Send this one after it has gone.');
        return;
      }
      const text = input.value.trim();
      const agentId = agentSelect.value;
      const entries = typeof pendingAttachments !== 'undefined' ? pendingAttachments.slice() : [];
      if ((!text && entries.length === 0) || !agentId) return;
      // The intent is fixed here, at the click. The agent's draft revision lets the acknowledgement settle exactly
      // this message; text typed after the click stays as a draft.
      const agentDraftRevision = draftsByAgent[agentId] ? draftsByAgent[agentId].editedAt : undefined;
      const intent = {
        text, agentId, mode: state.mode || 'act', entries,
        agentRevision: agentDraftRevision || 0,
        draftRevision: agentDraftRevision !== undefined ? agentDraftRevision : draftRevision,
        stopSeen,
      };
      if (entries.some((entry) => entry.uploading || entry.previewing)) {
        // The host counts this message as being prepared from now: a Stop of the person ends it while it waits.
        intent.id = nextSendRequestId();
        waitingSend = intent;
        vscode.postMessage({ command: 'sendWaiting', agentId, intentId: intent.id, stopSeen: intent.stopSeen });
        waitForIntentFiles(intent);
        return;
      }
      postSendIntent(intent);
    }

    // v0.9.99: a Stop of the person, a removal or a clear ended this Send while it waited for its files. Nothing is
    // sent; its text and files stay in the composer for a deliberate resend. A Stop names its agents, or all of them,
    // and so also reaches a Send whose click the host has not received yet.
    function stopWaitingSend(message) {
      if (typeof message.stopGeneration === 'number') stopSeen = Math.max(stopSeen, message.stopGeneration);
      if (!waitingSend) return;
      const byStop = typeof message.intentId !== 'string';
      const ended = byStop
        ? message.all === true || (Array.isArray(message.agentIds) && message.agentIds.includes(waitingSend.agentId))
        : waitingSend.id === message.intentId;
      if (!ended) return;
      const intentId = waitingSend.id;
      waitingSend = undefined;
      setSendStatus(byStop ? 'You stopped this message before it was sent. Its text and files are still here; send it again when you want it.'
        : typeof message.reason === 'string' ? message.reason : '');
      if (intentId) vscode.postMessage({ command: 'sendWaitingEnd', intentId });
    }

    function postSendIntent(intent) {
      const entries = intentFiles(intent);
      // Every file of the intent was removed and it had no text: nothing is left to send.
      if (!intent.text && entries.length === 0) {
        if (intent.id) vscode.postMessage({ command: 'sendWaitingEnd', intentId: intent.id });
        return;
      }
      const attachments = typeof attachmentPayload === 'function' ? attachmentPayload(entries) : [];
      const requestId = nextSendRequestId();
      pendingSend = { requestId, agentId: intent.agentId, agentRevision: intent.agentRevision, attachments: entries };
      pendingSend.timer = setTimeout(() => markSendUnconfirmed(requestId), SEND_ACK_TIMEOUT_MS);
      unconfirmedSend = undefined;
      setSendStatus('Sending…');
      // Do not clear the draft until the host says it accepted this exact post. The host can reject a
      // stale/removed agent; clearing first would make that refusal an irreversible data loss.
      // Text typed while the message waited is newer than it: its saved copy and pending backup are left alone.
      const editedSince = !!draftsByAgent[intent.agentId] && draftsByAgent[intent.agentId].editedAt !== intent.draftRevision;
      const draftFields = !draftSurface ? {}
        : editedSince ? { draftSurface: draftSurface.surface, draftRevision: intent.draftRevision }
        : draftSendFields(intent.agentId);
      vscode.postMessage(Object.assign({
        command: 'send', requestId, agentId: intent.agentId, text: intent.text, mode: intent.mode, attachments,
      }, draftFields, intent.id ? { intentId: intent.id } : {}, { stopSeen: intent.stopSeen || 0 }));
    }

    function stop() {
      if (typeof composerChanged === 'function') composerChanged('stop');
      const agentId = state.selectedAgentId;
      if (!agentId || !selectedIsRunning()) return;
      vscode.postMessage({ command: 'interrupt', agentId });
    }

    function setMode(mode) {
      if (!state.selectedAgentId || selectedIsRunning()) return;
      state.mode = mode === 'plan' ? 'plan' : 'act';
      renderMode();
      updateComposer();
      vscode.postMessage({ command: 'setMode', agentId: state.selectedAgentId, mode: state.mode });
    }

    agentSelect.addEventListener('change', () => {
      if (awaitingDraftState) return;
      if (typeof composerChanged === 'function') composerChanged('switch');
      if (input.value) persistUiState(state.selectedAgentId);
      vscode.postMessage({ command: 'selectAgent', agentId: agentSelect.value });
    });
    planMode.addEventListener('click', () => setMode('plan'));
    actMode.addEventListener('click', () => setMode('act'));
    autonomyButton?.addEventListener('click', () => {
      if (autonomyButton.disabled) return;
      const opening = autonomyMenu.hidden;
      setAutonomyMenuOpen(opening, false);
      if (opening) focusAutonomyItem(Math.max(0, autonomyItems.findIndex((button) => button.getAttribute('aria-checked') === 'true')));
    });
    autonomyButton?.addEventListener('keydown', (event) => {
      if (autonomyButton.disabled || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
      event.preventDefault();
      setAutonomyMenuOpen(true, false);
      focusAutonomyItem(event.key === 'ArrowDown' ? 0 : autonomyItems.length - 1);
    });
    autonomyMenu?.addEventListener('keydown', (event) => {
      const current = autonomyItems.indexOf(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault();
        setAutonomyMenuOpen(false, true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        focusAutonomyItem(current + (event.key === 'ArrowDown' ? 1 : -1));
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        focusAutonomyItem(event.key === 'Home' ? 0 : autonomyItems.length - 1);
      } else if ((event.key === 'Enter' || event.key === ' ') && current >= 0) {
        event.preventDefault();
        if (autonomyItems[current].getAttribute('aria-disabled') !== 'true') chooseAutonomy(autonomyItems[current].dataset.mode);
      } else if (event.key === 'Tab') {
        setAutonomyMenuOpen(false, false);
      }
    });
    document.addEventListener('click', (event) => {
      if (autonomyMenu && !autonomyMenu.hidden && autonomyControl && !autonomyControl.contains(event.target)) setAutonomyMenuOpen(false, false);
    });
    cmdApprovalSel.addEventListener('change', () => {
      vscode.postMessage({ command: 'setApproval', kind: 'command', value: cmdApprovalSel.value });
    });
    writeApprovalSel.addEventListener('change', () => {
      vscode.postMessage({ command: 'setApproval', kind: 'write', value: writeApprovalSel.value });
    });
    codexPermissionsSel.addEventListener('change', () => {
      const agentId = state.selectedAgentId;
      const choice = codexPermissionsSel.value;
      // Only the three profiles the host can store may leave the webview; anything else snaps back to the
      // truth instead of leaving the control showing a permission level that is not in force.
      if (!agentId || state.mode !== 'act'
        || (choice !== 'ask-for-approval' && choice !== 'approve-for-me' && choice !== 'full-access')) {
        renderApprovalBar();
        return;
      }
      vscode.postMessage({ command: 'setCodexPermissionProfile', agentId, profile: choice });
    });
    sendButton.addEventListener('click', send);
    credentialRepairAction.addEventListener('click', () => {
      if (!credentialRepair.hidden) vscode.postMessage({ command: 'repairAction', kind: 'missing-credential' });
    });
    window.addEventListener('wheel', onTranscriptWheel, { passive: true });
    transcript.addEventListener('scroll', onTranscriptScroll, { passive: true });
    transcript.addEventListener('scroll', updateBackToLatest, { passive: true });
    transcript.addEventListener('toggle', updateBackToLatest, true);
    if (typeof ResizeObserver === 'function') new ResizeObserver(onTranscriptResize).observe(transcript);
    backToLatest.addEventListener('click', () => {
      disableAutoScroll = false;
      scheduleBottomSettle(false);
      transcript.focus({ preventScroll: true });
      updateBackToLatest();
    });
    attachButton.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      void addFiles(fileInput.files);
      fileInput.value = '';
    });
    composer.addEventListener('dragover', (event) => {
      if (!state.selectedAgentId) return;
      event.preventDefault();
      composer.classList.add('drag');
    });
    composer.addEventListener('dragleave', () => composer.classList.remove('drag'));
    composer.addEventListener('drop', (event) => {
      if (!state.selectedAgentId) return;
      event.preventDefault();
      composer.classList.remove('drag');
      void addFiles(event.dataTransfer ? event.dataTransfer.files : []);
    });
    stopButton.addEventListener('click', stop);
    // v0.9.110: the reply suggestion of the latest answer. It is offered only to an empty composer, shown only at the
    // composer revision it was asked at, and becomes an ordinary draft on Tab. Nothing here sends a message. It is never
    // saved with the page's state, so a reload shows none.
    const replySuggestionText = document.getElementById('replySuggestionText');
    const replySuggestionAccept = document.getElementById('replySuggestionAccept');
    let composerRevision = 0;
    let composing = false;
    let replySuggestion = null;
    let replySuggestionOffer = null;
    function renderReplySuggestion() {
      const text = replySuggestion?.text || '';
      const pending = !!replySuggestionOffer;
      composer.classList.toggle('has-reply-suggestion', !!text);
      replySuggestionAccept.hidden = !text;
      replySuggestionText.classList.toggle('reply-suggestion-working', pending);
      const status = pending ? 'Preparing a reply suggestion…' : text;
      if (replySuggestionText.textContent !== status) replySuggestionText.textContent = status;
      const nextPlaceholder = text || input.getAttribute('aria-label') || 'Message the selected agent';
      if (input.placeholder !== nextPlaceholder) {
        input.placeholder = nextPlaceholder;
        autoGrow();
      }
    }
    function composerEmptyForSuggestion() {
      return input.value === '' && pendingAttachments.length === 0 && !composing && !voiceAttempt && !pendingSend && !waitingSend
        && !selectedIsRunning() && !(typeof firstUseState === 'function' && firstUseState());
    }
    // A menu that is open takes Tab for itself. Each menu says so on its trigger, as setAutonomyMenuOpen and
    // setSessionMenuOpen keep it.
    function composerMenuOpen() {
      return (!!autonomyButton && autonomyButton.getAttribute('aria-expanded') === 'true')
        || (!!sessionMenuTrigger && sessionMenuTrigger.getAttribute('aria-expanded') === 'true');
    }
    // Anything the person does in the composer ends the suggestion. The revision moves either way, so an answer asked
    // for at an earlier revision is never shown.
    function composerChanged(reason) {


      if (['switch', 'send', 'stop'].includes(reason)) {
        if (voiceAttempt && !voiceAttempt.final && !voiceAttempt.cancelled) voicePost('voiceCancel', voiceAttempt.sessionId, voiceAttempt.sessionId ? undefined : voiceAttempt.id);
        voiceReset(true);
      }
      composerRevision += 1;
      if (!replySuggestion && !replySuggestionOffer) return;
      replySuggestion = null;
      replySuggestionOffer = null;
      renderReplySuggestion();
      vscode.postMessage({ command: 'replySuggestionDismiss', reason });
    }
    function onReplySuggestionOffer(message) {
      if (message.agentId !== state.selectedAgentId || !composerEmptyForSuggestion()) {
        vscode.postMessage({ command: 'replySuggestionStart', offerId: message.offerId, composerRevision: null });
        return;
      }
      replySuggestionOffer = { offerId: message.offerId, agentId: message.agentId };
      renderReplySuggestion();
      vscode.postMessage({ command: 'replySuggestionStart', offerId: message.offerId, composerRevision });
    }
    function onReplySuggestion(message) {
      replySuggestionOffer = null;
      if (typeof message.text !== 'string' || !message.text || message.agentId !== state.selectedAgentId
        || message.composerRevision !== composerRevision || !composerEmptyForSuggestion()) {
        renderReplySuggestion();
        return;
      }
      replySuggestion = { opId: message.opId, agentId: message.agentId, text: message.text, composerRevision: message.composerRevision };
      renderReplySuggestion();
    }
    function clearReplySuggestion() {
      replySuggestion = null;
      replySuggestionOffer = null;
      renderReplySuggestion();
    }
    // Tab or the Accept control: the text becomes the draft, to edit and send or not. Only for the answer and the
    // composer revision it was made for.
    function acceptReplySuggestion() {
      const suggestion = replySuggestion;
      if (!suggestion || suggestion.agentId !== state.selectedAgentId || suggestion.composerRevision !== composerRevision
        || !composerEmptyForSuggestion()) return false;
      replySuggestion = null;
      renderReplySuggestion();
      input.value = suggestion.text;

      composerRevision += 1;
      vscode.postMessage({ command: 'replySuggestionAccepted', opId: suggestion.opId, composerRevision: suggestion.composerRevision });
      if (typeof input.setSelectionRange === 'function') input.setSelectionRange(suggestion.text.length, suggestion.text.length);
      autoGrow();
      persistUiState();
      return true;
    }
    if (replySuggestionAccept) {
      replySuggestionAccept.addEventListener('click', () => {
        if (acceptReplySuggestion() && typeof input.focus === 'function') input.focus();
      });
    }
    input.addEventListener('compositionstart', () => {
      composing = true;
      pauseVoiceDraftPreview();
      composerChanged('composition');
    });
    input.addEventListener('compositionend', () => {
      composing = false;
      pauseVoiceDraftPreview();
      // Some engines delivered the last input before compositionend. Give a following input first chance.
      if (voiceAttempt?.final) voiceFinalTimer = setTimeout(insertVoiceFinal, 0);
    });
    for (const event of ['pointerdown', 'selectionchange', 'select']) input.addEventListener(event, pauseVoiceDraftPreview);
    input.addEventListener('keydown', (event) => {
      // Tab is taken only for a suggestion that is shown, from the empty box (this listener is on the box, so it has
      // focus), outside an IME composition, with no menu open, and only without a modifier. Shift+Tab and every other
      // Tab move focus as usual.
      if (event.key === 'Tab' && replySuggestion && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey
        && !event.isComposing && !composing && !composerMenuOpen()) {
        if (acceptReplySuggestion()) {
          event.preventDefault();
          return;
        }
      }
      if (event.key === 'Escape' && (replySuggestion || replySuggestionOffer)) {
        composerChanged('escape');
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    });
    input.addEventListener('paste', (event) => {
      composerChanged('paste');
      const files = [];
      for (const item of Array.from(event.clipboardData ? event.clipboardData.items : [])) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length > 0) {
        void addFiles(files);
      }
    });
    // Grow/shrink on every edit (typing, newlines, paste, cut), and set the initial single-line height.
    input.addEventListener('input', event => {
      if (awaitingDraftState) return;
      pauseVoiceDraftPreview();
      if (!event?.isComposing && insertVoiceFinal()) return;
      composerChanged('typing');
      if (draftRecoveryNotice) {
        draftRecoveryNotice = '';
        renderDraftStatus();
      }
      autoGrow();
      if (firstUseState()) {
        updateComposer();
        scheduleFirstUseDraft();
        return;
      }
      persistUiState();
    });
    input.addEventListener('blur', () => { if (firstUseState()) flushFirstUseDraft(); });
    autoGrow();

    function nowMs() {
      return (window.performance && typeof window.performance.now === 'function') ? window.performance.now() : Date.now();
    }

    function smoothStreamingOn() {
      return state.smoothStreaming !== false &&
        !(reducedMotionQuery && reducedMotionQuery.matches) &&
        !(typeof document !== 'undefined' && document.hidden);
    }

    // v0.9.97: a reply's file link asks the host to open it by the link's id and the conversation shown, nothing
    // more. The host finds the reply and the link again, and shows why when nothing opens.
    function requestFileLinkOpen(referenceId) {
      if (!state.selectedAgentId || !referenceId) return;
      vscode.postMessage({ command: 'openFileReference', agentId: state.selectedAgentId, referenceId });
    }

    // v0.9.102: Reveal beside a link whose file opens neither in the editor nor in an app. The same two ids; the host
    // checks the link again exactly as for opening it.
    function requestFileLinkReveal(referenceId) {
      if (!state.selectedAgentId || !referenceId) return;
      vscode.postMessage({ command: 'revealFileReference', agentId: state.selectedAgentId, referenceId });
    }

    // v0.9.108 (L1): Export PDF from a document link's actions. The same two ids; the host checks the link, the file's
    // type and the platform again, and the export goes through the agent's normal approvals.
    function requestFileLinkExportPdf(referenceId) {
      if (!state.selectedAgentId || !referenceId) return;
      vscode.postMessage({ command: 'exportFileReferencePdf', agentId: state.selectedAgentId, referenceId });
    }

${WEBVIEW_LIVE_BLOCKS_SOURCE}
${WEBVIEW_STREAM_PACING_SOURCE}

    window.addEventListener('blur', flushAllPacing);
    window.addEventListener('unload', clearLivenessClock);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          flushAllPacing();
          clearLivenessClock();
        } else {
          syncLivenessClock();
        }
      });
    }
    if (reducedMotionQuery) {
      const onReducedMotion = () => { if (reducedMotionQuery.matches) flushAllPacing(); };
      if (typeof reducedMotionQuery.addEventListener === 'function') {
        reducedMotionQuery.addEventListener('change', onReducedMotion);
      } else if (typeof reducedMotionQuery.addListener === 'function') {
        reducedMotionQuery.addListener(onReducedMotion);
      }
    }

    let acceptedProjectionToken;
    function bindableDraftShell(envelope, snapshot) {
      const shell = envelope.state;
      return bindableRoster(shell) &&
        shell.hostInstanceId === snapshot.identity.hostInstanceId && shell.selectedAgentId === snapshot.identity.agentId &&
        (shell.mode === 'plan' || shell.mode === 'act') && Array.isArray(shell.todos) && Array.isArray(shell.changedFileGroups) &&
        shell.approvals && typeof shell.approvals === 'object' && shell.fileLinkActions && typeof shell.fileLinkActions === 'object';
    }
    function acceptProjection(envelope) {
      const previous = projectionReducer.current();
      const outcome = projectionReducer.apply(envelope);
      if (outcome.status === 'request') {
        vscode.postMessage({ command: 'transcriptSnapshotRequest', page: initialProjection.page, selection: projectionReducer.selection() });
        return;
      }
      if (outcome.status !== 'accepted') return;
      const next = outcome.snapshot;
      // A live bound draft also becomes pending if a later host transaction cannot validate
      // its roster. Keep its canonical map and old text disabled until the next full snapshot.
      if (!awaitingDraftState && envelope.command !== 'transcriptFrame' &&
          Object.keys(draftsByAgent).length > 0 && !bindableDraftShell(envelope, next)) {
        awaitingDraftState = true;
        mountedDraft = undefined;
        requestedPendingDraftSnapshot = false;

        updateComposer();
        renderDraftStatus();
      }
      const authoritativeRestore = awaitingDraftState && envelope.command === 'transcriptSnapshot' && bindableDraftShell(envelope, next);
      if (awaitingDraftState && !authoritativeRestore) {
        if (!requestedPendingDraftSnapshot || envelope.command === 'transcriptDelta') {
          requestedPendingDraftSnapshot = true;
          vscode.postMessage({ command: 'transcriptSnapshotRequest', page: initialProjection.page, selection: projectionReducer.selection() });
        }
        return;
      }
      if (envelope.command === 'transcriptFrame') {
        renderTranscriptFrame(outcome.frameItem, envelope.frame.patch);
        return;
      }
      if (envelope.command !== 'transcriptSnapshot' || acceptedProjectionToken === envelope.token) {
        observeRenderedTranscriptReplacement(previous, next, envelope.state);
      }
      acceptedProjectionToken = envelope.token;
      if (previous && JSON.stringify(previous.identity) !== JSON.stringify(next.identity)) {
        clearAwayCard();
        nodeByKey.clear();
        flushAllPacing();
      }
      renderState({ ...(envelope.state || state), ...next.dock, ...next.liveness }, envelope.announce === true, authoritativeRestore);
      observeMountedTranscript(next);
    }

    const voiceGeneration = ${JSON.stringify(voiceGeneration)};
    const voiceStart = document.getElementById('voiceStart');
    const voiceDescription = document.getElementById('voiceDescription');
    const voiceKeyRepair = document.getElementById('voiceKeyRepair');
    const voiceKeyRepairText = document.getElementById('voiceKeyRepairText');
    const voiceKeySettings = document.getElementById('voiceKeySettings');
    voiceKeySettings.addEventListener('click', () => voicePost('voiceKeySettings'));
    const voiceSetupDescription = document.getElementById('voiceSetupDescription');
    const voiceStatus = document.getElementById('voiceStatus');
    const voicePreview = document.getElementById('voicePreview');
    const voiceElapsed = document.getElementById('voiceElapsed');
    voiceStart.disabled = true;
    let voiceCounter = 0;
    let voiceAttempt = null, voiceRevision = -1, voiceReadyAgent = '';
    let voicePhase = 'idle';
    let voiceHeartbeat;
    let voicePreviewTimer, voiceFinalTimer;
    const voiceDraftBefore = document.getElementById('voiceDraftBefore');
    const voiceDraftAfter = document.getElementById('voiceDraftAfter');
    function spacedVoiceText(before, text, after) {
      return (before && !/\\s$/.test(before) ? ' ' : '') + text + (after && !/^\\s/.test(after) ? ' ' : '');
    }
    function renderVoiceDraftPreview() {
      const text = voiceAttempt?.preview;
      const show = !!text && !composing && voicePreviewTimer === undefined;
      if (!show && voiceDraftPreview.hidden) return;
      const at = input.selectionEnd ?? input.value.length;
      voiceDraftBefore.textContent = show ? input.value.slice(0, at) : '';
      voiceDraftAfter.textContent = show ? input.value.slice(at) : '';
      voiceDraftWords.textContent = show ? spacedVoiceText(voiceDraftBefore.textContent, text, voiceDraftAfter.textContent) : '';
      voiceDraftPreview.hidden = !show;
      autoGrow();
    }
    function pauseVoiceDraftPreview() {
      if (!voiceAttempt || voiceAttempt.final || voiceAttempt.cancelled) return;
      clearTimeout(voicePreviewTimer);
      voicePreviewTimer = setTimeout(() => {
        voicePreviewTimer = undefined;
        renderVoiceDraftPreview();
      }, 1000);
      renderVoiceDraftPreview();
    }
    function clearVoicePreview() {
      clearTimeout(voicePreviewTimer);
      voicePreviewTimer = undefined;
      voicePreview.textContent = '';
      voicePreview.hidden = true;
      if (voiceAttempt) voiceAttempt.preview = '';
      renderVoiceDraftPreview();
    }
    function voicePost(command, sessionId, attempt) {
      vscode.postMessage({ command, generation: voiceGeneration, ...(sessionId ? { sessionId } : {}), ...(attempt ? { attempt } : {}) });
    }
    function renderVoiceIcon() {
      const action = voicePhase === 'recording' ? 'Stop dictation (Esc to cancel)' : voiceAttempt ? 'Cancel dictation' : 'Start dictation';
      voiceStart.dataset.state = voicePhase;
      voiceStart.setAttribute('aria-label', action);
      voiceSetupDescription.textContent = state.repair === 'missing-credential'
        ? 'This connection needs an API key. To complete setup, choose Open Settings.' : '';
      voiceStart.title = [action, voiceSetupDescription.textContent, voiceStatus.textContent, voiceElapsed.textContent, voiceDescription.textContent].filter(Boolean).join(' — ');
      voiceStart.disabled = !voiceAttempt && (input.disabled || state.repair === 'missing-credential'
        || !voiceKeyRepair.hidden || !voiceReadyAgent || voiceReadyAgent !== state.selectedAgentId);
    }
    function voiceReset(invalidate = false) {
      clearInterval(voiceHeartbeat);
      voiceHeartbeat = undefined;
      clearTimeout(voiceFinalTimer);
      voiceFinalTimer = undefined;
      voiceAttempt = null;
      voicePhase = 'idle';
      if (invalidate) { voiceStatus.textContent = ''; voiceElapsed.textContent = ''; }
      clearVoicePreview();
      renderVoiceIcon();
    }
    function voiceRefresh() {
      if (!document.hidden && ${!!this.deps.voiceInput}) voicePost('voiceVisible');
    }
    voiceStart.addEventListener('click', () => {
      if (voiceStart.disabled || voiceAttempt?.cancelled) return;
      if (voiceAttempt) {
        if (voicePhase === 'recording' && voiceAttempt.sessionId) {
          voicePhase = 'stopping';
          renderVoiceIcon();
          voicePost('voiceStop', voiceAttempt.sessionId);
          input.focus();
        } else cancelVoiceAttempt();
        return;
      }
      if (input.disabled) return;
      composerChanged('typing');
      voiceAttempt = { id: ++voiceCounter, agentId: state.selectedAgentId, epoch: draftEpoch(state.selectedAgentId), sessionId: null };
      voicePhase = 'starting';
      input.focus();
      voiceStatus.textContent = 'Preparing dictation...';
      renderVoiceIcon();
      vscode.postMessage({ command: 'voiceStart', generation: voiceGeneration, attempt: voiceAttempt.id, agentId: voiceAttempt.agentId });
    });
    function cancelVoiceAttempt() {
      if (!voiceAttempt || voiceAttempt.cancelled) return;
      if (voiceAttempt.sessionId && !voiceAttempt.final) {
        voiceAttempt.cancelled = true;
        clearVoicePreview();
        voicePost('voiceCancel', voiceAttempt.sessionId);
      } else {
        if (!voiceAttempt.final) voicePost('voiceCancel', undefined, voiceAttempt.id);
        voiceStatus.textContent = 'Voice input cancelled.';
        voiceReset();
        voiceRefresh();
      }
      input.focus();
    }
    for (const control of [input, voiceStart]) control.addEventListener('keydown', event => {
      if (event.key === 'Escape' && voiceAttempt && !event.isComposing && !composing) {
        event.preventDefault();
        event.stopPropagation();
        cancelVoiceAttempt();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { voiceReset(true); voiceReadyAgent = ''; voiceStart.disabled = true; voiceKeyRepair.hidden = true; }
      else voiceRefresh();
    });
    function insertVoiceFinal() {
      if (!voiceAttempt?.final || composing) return false;
      const { agentId, epoch, final } = voiceAttempt;
      voiceReset();
      voiceRefresh();
      if (document.hidden || agentId !== state.selectedAgentId || epoch !== draftEpoch(agentId)) return false;
      // The draft remains writable by the matching result while a host state temporarily disables editing.
      const start = input.selectionStart ?? input.value.length;
      const at = input.selectionEnd ?? input.value.length;
      const direction = input.selectionDirection;
      const before = input.value.slice(0, at), after = input.value.slice(at);
      const inserted = spacedVoiceText(before, final, after);
      input.value = before + inserted + after;
      input.setSelectionRange(start === at ? at + inserted.length : start, start === at ? at + inserted.length : at, direction);
      composerChanged('typing');
      autoGrow();
      if (firstUseState()) scheduleFirstUseDraft();
      else persistUiState();
      return true;
    }
    function receiveVoice(message) {
      if (message.generation !== voiceGeneration || message.agentId !== state.selectedAgentId || document.hidden) return;
      if (message.command === 'voiceAvailability') {
        if (message.revision <= voiceRevision) return;
        voiceRevision = message.revision;
        voiceReadyAgent = message.agentId;
        voiceDescription.textContent = message.disclosure || message.reason || '';
        voiceKeyRepair.hidden = !message.keySettingsConnection;
        voiceKeyRepairText.textContent = voiceKeyRepair.hidden ? '' : message.reason;
        if (!voiceAttempt) {
          if (message.reason?.startsWith('Microphone')) voiceStatus.textContent = message.reason;
        }
        renderVoiceIcon();
        return;
      }
      if (!voiceAttempt || message.attempt !== voiceAttempt.id || voiceAttempt.agentId !== message.agentId || voiceAttempt.epoch !== draftEpoch(message.agentId)) return;
      if (message.command === 'voiceGuide') {
        voiceStatus.textContent = message.status;
        voiceReset();
        if (message.focus) input.focus();
        return;
      }
      if (message.command === 'voiceState' && !voiceAttempt.sessionId) {
        voiceAttempt.sessionId = message.sessionId;
        if (message.state === 'starting') {
          voiceHeartbeat = setInterval(() => { if (voiceAttempt?.sessionId && !document.hidden) voicePost('voiceHeartbeat', voiceAttempt.sessionId); }, 1000);
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
            if (voiceAttempt?.sessionId === message.sessionId && voiceAttempt.id === message.attempt && !document.hidden) voicePost('voiceVisible', message.sessionId);
          }));
        }
      }
      if (message.sessionId !== voiceAttempt.sessionId) return;
      if (voiceAttempt.final) return;
      if (voiceAttempt.cancelled && message.command === 'voiceResult') {
        voiceStatus.textContent = 'Voice input cancelled.';
        voiceReset();
        voiceRefresh();
        return;
      }
      if (message.command === 'voicePreview') {
        if (voiceAttempt.cancelled) return;
        voiceAttempt.preview = message.text;
        voicePreview.hidden = !message.text;
        voicePreview.textContent = message.text ? 'Provisional - not in draft: ' + message.text : '';
        renderVoiceDraftPreview();
        return;
      }
      if (voiceStatus.textContent !== message.status) voiceStatus.textContent = message.status;
      const elapsed = Math.floor(message.elapsedMs / 1000) + ' / 60 s';
      if (voiceElapsed.textContent !== elapsed) voiceElapsed.textContent = elapsed;
      voicePhase = message.state;
      renderVoiceIcon();
      if (message.command === 'voiceResult' && message.state === 'complete' && message.text) {
        clearInterval(voiceHeartbeat);
        clearVoicePreview();
        voiceAttempt.final = message.text;
        insertVoiceFinal();
        return;
      }
      if (['complete', 'error', 'idle'].includes(message.state)) { voiceReset(); voiceRefresh(); }
    }
    window.addEventListener('message', (event) => {
      if (!event.data || !declaredHostCommands.has(event.data.command)) return;
      if (event.data.command === 'awaySummary') { receiveAwaySummary(event.data); return; }
      if (event.data.command === 'awayRevealMessage') {
        if (event.data.page !== initialProjection.page) return;
        const row = projectedRows().find(item => item.kind === 'message' && item.turnFinal && item.turnId === event.data.turnId);
        const node = row && nodeByKey.get(itemKey(row));
        if (node) node.scrollIntoView?.({ block: 'center' });
        else transcript.scrollTop = transcript.scrollHeight;
        transcript.focus();
        return;
      }
      if (event.data.command === 'copyChatTextResult') { receiveClipboardResult(event.data); return; }
      if (event.data.command.startsWith('voice')) { receiveVoice(event.data); return; }
      if (event.data.command === 'transcriptSnapshot' || event.data.command === 'transcriptDelta' || event.data.command === 'transcriptFrame') {
        acceptProjection(event.data);
        if (voiceReadyAgent !== state.selectedAgentId) { voiceDescription.textContent = ''; voiceKeyRepair.hidden = true; voiceRefresh(); }
        renderVoiceIcon();
        // Another conversation shown: the suggestion of the previous one is not offered here.
        if ((replySuggestion && replySuggestion.agentId !== state.selectedAgentId)
          || (replySuggestionOffer && replySuggestionOffer.agentId !== state.selectedAgentId)) composerChanged('switch');
      } else if (event.data.command === 'replySuggestionOffer') {
        onReplySuggestionOffer(event.data);
      } else if (event.data.command === 'replySuggestion') {
        onReplySuggestion(event.data);
      } else if (event.data.command === 'replySuggestionClear') {
        clearReplySuggestion();
      } else if (event.data.command === 'systemClock') {
        if (typeof event.data.windowsBias === 'number' && applySystemClock(event.data.windowsBias)) {
          redrawTimes();
          renderInspector();
        }
      } else if (event.data.command === 'attention') {
        void playAttention(event.data.id);
      } else if (event.data.command === 'sendAccepted') {
        acceptComposerSend(event.data);
      } else if (event.data.command === 'sendRejected') {
        rejectComposerSend(event.data);
      } else if (event.data.command === 'sendWaitingStopped') {
        stopWaitingSend(event.data);
      } else if (event.data.command === 'focusFirstUse') {
        if (firstUseState()) transcript.querySelector('#firstUseHeading')?.focus();
      } else if (event.data.command === 'toggleComposerFocus') {
        if (document.activeElement === input) {
          vscode.postMessage({ command: 'focusEditor' });
        } else {
          input.focus();
        }
      } else if (event.data.command === 'focusApproval') {
        revealApproval(event.data.id);
        if (state.codexApprovalGroup?.includes(event.data.id)) approvalTarget(event.data.id)?.focus({ preventScroll: true });
      } else if (event.data.command === 'draftBackup') {
        applyDraftBackup(event.data);
      } else if (event.data.command === 'draftDropped') {
        if (voiceAttempt && event.data.agentIds?.includes(voiceAttempt.agentId)) {
          voicePost('voiceCancel', voiceAttempt.sessionId, voiceAttempt.sessionId ? undefined : voiceAttempt.id); voiceReset();
        }
        applyDraftDropped(event.data);
      } else if (event.data.command === 'attachmentPreflightResult') {
        const request = attachmentUploads.get(event.data.uploadId);
        if (request && request.preflight && request.wake) { request.facts = event.data.facts; request.wake(); }
      } else if (event.data.command === 'attachmentChunkAck') {
        onAttachmentChunkAck(event.data);
      } else if (event.data.command === 'fileLinkResult') {
        if (event.data.agentId === state.selectedAgentId) showFileLinkResult(transcript, event.data);
      }
    });
    // Positive focus identifies the active chat surface when the sidebar and Workbench are both visible.
    window.addEventListener('focus', () => vscode.postMessage({ command: 'accessibilityFocus', focused: true }));
    window.addEventListener('blur', () => vscode.postMessage({ command: 'accessibilityFocus', focused: false }));
    if (awayEnabled) {
      window.addEventListener('focus', reportAwayFocus);
      window.addEventListener('blur', reportAwayFocus);
      document.addEventListener('visibilitychange', reportAwayFocus);
      const noteAwayInteraction = event => {
        if (event.isTrusted && !document.hidden && document.hasFocus?.()) vscode.postMessage({ command: 'awayInteraction', page: initialProjection.page });
      };
      document.addEventListener('pointerdown', noteAwayInteraction, true);
      document.addEventListener('keydown', noteAwayInteraction, true);
    }
    ${container === 'workbench' ? taskHistoryScript() : ''}
    reportChatVisibility();
    if (awaitingDraftState) {
      // Do not show or save a draft under the stale initial selection while waiting for the host.
      input.disabled = sendButton.disabled = agentSelect.disabled = true;
      renderComposerDock();
      renderDraftStatus();
    } else {
      acceptProjection({ ...initialProjection, state: initialState });
    }
    vscode.postMessage({ command: 'transcriptSnapshotRequest', page: initialProjection.page, selection: projectionReducer.selection() });
    reportAwayFocus();
    syncDraftsAtStart();
    voiceRefresh();
    if (initialApprovalFocusId) revealApproval(initialApprovalFocusId);
  </script>
</body>
</html>`;
  }
}

/** The unsent text an older Workbench page saved in its own state. Untrusted page data: bounded and text only. */
function olderCopyDrafts(savedState: unknown): Array<{ agentId: string; text: string }> {
  if (!savedState || typeof savedState !== 'object' || Array.isArray(savedState)) return [];
  const state = savedState as { draftsByAgent?: unknown; draft?: unknown };
  const drafts: Array<{ agentId: string; text: string; editedAt: number }> = [];
  const raw = state.draftsByAgent;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [agentId, draft] of Object.entries(raw)) {
      if (!agentId || agentId.length > CHAT_DRAFT_LIMITS.agentIdChars || !draft || typeof draft !== 'object') continue;
      const { text, editedAt } = draft as { text?: unknown; editedAt?: unknown };
      if (typeof text !== 'string' || !text.trim() || text.length > CHAT_DRAFT_LIMITS.draftChars) continue;
      drafts.push({ agentId, text, editedAt: typeof editedAt === 'number' && Number.isFinite(editedAt) ? editedAt : 0 });
    }
  } else if (typeof state.draft === 'string' && state.draft.trim() && state.draft.length <= CHAT_DRAFT_LIMITS.draftChars) {
    drafts.push({ agentId: '', text: state.draft, editedAt: 0 });
  }
  return drafts.sort((a, b) => b.editedAt - a.editedAt).slice(0, CHAT_DRAFT_LIMITS.drafts)
    .map(({ agentId, text }) => ({ agentId, text }));
}

/** A restored Workbench tab while another is live: no script, nothing it shows can be sent. */
function olderWorkbenchCopyHtml(
  webview: vscode.Webview,
  drafts: Array<{ agentId: string; text: string }>,
  names: ReadonlyMap<string, string>,
): string {
  const body = drafts.length === 0
    ? '<p>This tab saved no unsent text. You can close it.</p>'
    : '<p>The unsent text this tab saved is below. Copy what you need, then close this tab.</p>'
      + drafts.map((draft) => `<h2>${esc(names.get(draft.agentId) ?? (draft.agentId ? draft.agentId : 'Draft'))}</h2>`
        + `<textarea readonly rows="8">${esc(draft.text)}</textarea>`).join('');
  return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(webview)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>UnodeAi Workbench (older copy)</title>
  <style>
    body { padding: 12px; color: var(--vscode-foreground); font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-font-size, 13px); background: var(--vscode-editor-background); }
    h1 { font-size: 1.2em; margin: 0 0 8px; }
    h2 { font-size: 1em; margin: 16px 0 4px; }
    textarea { width: 100%; box-sizing: border-box; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); font-family: var(--vscode-editor-font-family, monospace); }
  </style>
</head>
<body>
  <h1>Older copy of the UnodeAi Workbench</h1>
  <p>This Workbench tab is disconnected. Use the Workbench in the other tab.</p>
  ${body}
</body>
</html>`;
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Exactly the chat actions the sidebar offers from its view title bar — no more. */
const WORKBENCH_CHAT_COMMANDS = new Set([
  'unode.archiveChat',
  'unode.clearChat',
  'unode.newModelConversation',
  'unode.toggleChatCompact',
  'unode.exportChat',
  'unode.importChat',
  'unode.viewArchivedChats',
  'unode.taskHistory',
]);

function isChatRepairState(value: unknown): value is ChatRepairState {
  return value === 'no-team' || value === 'missing-connection' || value === 'missing-credential';
}

function repairCopyFor(kind: ChatRepairState, provider = 'this provider'): ChatRepairCopy {
  switch (kind) {
    case 'no-team':
      return {
        title: 'Create a team to start working',
        detail: 'There are no agents in this workspace yet. Create a team, then send the first task here.',
        action: 'Create a team',
      };
    case 'missing-connection':
      return {
        title: 'No runnable connection is configured',
        detail: 'This team has no available connection. Choose one in Settings before sending a task.',
        action: 'Open Settings',
      };
    case 'missing-credential':
      return {
        title: `Add an API key to send messages with ${provider}.`,
        detail: '',
        action: 'Open Settings',
        actionTitle: `Open ${provider} in UnodeAi Settings.`,
      };
  }
}

function lowercaseFirst(value: string): string {
  return value ? value.slice(0, 1).toLowerCase() + value.slice(1) : value;
}

function smoothStreamingEnabled(): boolean {
  try {
    const cfg = vscode.workspace?.getConfiguration?.('unode');
    return cfg?.get<boolean>('chat.smoothStreaming', true) !== false;
  } catch {
    return true;
  }
}

function normalizeEpoch(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function approvalSummary(approval: ApprovalRequest): string {
  if (approval.kind === 'command') {
    return approval.command || 'Run a command';
  }
  if (approval.kind === 'write') {
    return `${approval.verb || 'write'} ${approval.path || 'a workspace path'}`;
  }
  if (approval.kind === 'request-limit') {
    return 'A request reached the limit you set';
  }
  return approval.toolName || 'Use a tool';
}

/** Resolve only a path captured by the host in a read_file tool receipt. Webviews never provide paths. */
export function readFilePathFromActivity(tool: Pick<ChatToolActivity, 'name' | 'input' | 'documentCard' | 'outcome'>): string | undefined {
  if (isDocumentToolCardName(tool.name) && tool.outcome?.observedBy === 'host' && tool.outcome.status === 'success'
    && tool.documentCard?.state === 'saved') return tool.documentCard.receipt.openPath;
  if (tool.name !== 'read_file' || typeof tool.input !== 'string') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(tool.input) as { path?: unknown };
    const filePath = typeof parsed?.path === 'string' ? parsed.path.trim() : '';
    return filePath && filePath.length <= 32_768 ? filePath : undefined;
  } catch {
    return undefined;
  }
}

export function splitTruncatedDetail(detail: string | undefined): { preview: string; truncatedChars?: number } {
  const text = String(detail ?? '');
  const match = text.match(/\n\[detail truncated (\d+) chars\]\s*$/);
  if (!match) {
    return { preview: text };
  }
  const truncatedChars = Number(match[1]);
  return {
    preview: text.slice(0, match.index),
    truncatedChars: Number.isSafeInteger(truncatedChars) && truncatedChars > 0 ? truncatedChars : undefined,
  };
}

function toolActivityFromEvent(event: ChatToolEvent, turnEpoch: number): ChatToolActivity {
  const input = event.phase === 'use' ? event.input : undefined;
  const base = summarizeToolUse(event.name, input);
  const markdown = isDocumentToolCardName(event.name) && hasMarkdownDocumentBody(input);
  const format = markdown ? (input as { format?: unknown }).format : undefined;
  const card: ChatToolActivity = {
    kind: 'tool',
    id: `tool-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    ts: new Date().toISOString(),
    // A result that arrives without a matching use has no measured start. Do not manufacture a duration.
    phase: event.phase,
    name: event.name,
    title: base.title,
    summary: base.summary,
    category: base.category,
    ...(markdown ? { documentFormatting: format === 'docx' || format === 'pdf' ? format : undefined } : { input: formatToolInput(input) }),
    callId: event.callId,
    turnEpoch,
  };
  return event.phase === 'result' ? withToolResult(card, event) : card;
}

/** A card's result: its typed outcome and its bounded payloads. */
function withToolResult(card: ChatToolActivity, event: Extract<ChatToolEvent, { phase: 'result' }>): ChatToolActivity {
  const documentCard = isDocumentToolCardName(event.name) && event.outcome.observedBy === 'host'
    ? markdownDocumentCard(event.documentWrite) : undefined;
  return {
    ...card,
    phase: 'result',
    title: event.name === 'read_file' && event.summary ? event.summary : card.title,
    summary: event.summary ?? card.summary,
    outcome: event.outcome,
    detail: event.detail,
    documentFormatting: undefined,
    ...(documentCard ? { documentCard } : {}),
    ...(event.retainedOutput !== undefined ? { retainedOutput: event.retainedOutput } : {}),
    diff: event.diff,
    ...(humanWaitOf(event.humanWaitMs) ? { humanWaitMs: humanWaitOf(event.humanWaitMs) } : {}),
  };
}

function chatHistoryTrimmedKey(agentId: string): string {
  return `${CHAT_HISTORY_TRIMMED_KEY_PREFIX}${agentId}`;
}

function trimmedReplyTurnsKey(agentId: string): string {
  return `roam.chatTrimmedReplyTurns.${agentId}`;
}

/**
 * v0.9.103 (6.2): a row of finished work at or before the time of the oldest message the chat keeps. A running tool, a
 * reasoning still streaming, a delegation with a task working or waiting, a message and a result card are never such a
 * row, nor is a row without a time: nothing is left out on a guess.
 */

function chatContextManifestsKey(agentId: string): string {
  return `${CHAT_CONTEXT_MANIFESTS_KEY_PREFIX}${agentId}`;
}

/**
 * v0.9.103 (6.2): the context cards a chat kept. A card is kept whole or dropped: one that is not a card of this shape
 * (another build's, or edited) is left out, and the turn it described shows without it.
 */
function deserializeContextManifests(value: unknown): ChatContextManifestItem[] {
  if (!Array.isArray(value)) return [];
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const kept = value.filter((item): item is ChatContextManifestItem => {
    const candidate = item as Partial<ChatContextManifestItem> | undefined;
    const manifest = candidate?.manifest as Partial<TurnContextManifest> | undefined;
    return !!candidate && candidate.kind === 'contextManifest' && typeof candidate.id === 'string'
      && typeof candidate.ts === 'string' && isFiniteSeq(candidate.seq) && Number.isSafeInteger(candidate.turnEpoch)
      && !!manifest && manifest.schemaVersion === 1 && Array.isArray(manifest.entries)
      && manifest.entries.every((entry) => !!entry && typeof entry.kind === 'string' && typeof entry.label === 'string'
        && typeof entry.location === 'string' && typeof entry.reason === 'string' && count(entry.bytes))
      && count(manifest.sourceCount) && count(manifest.totalBytes) && count(manifest.estimatedTextTokens)
      && typeof manifest.tokenEstimateLabel === 'string';
  });
  return trimTransientItems(kept, CHAT_HISTORY_LIMIT);
}

/** The newest user message of a turn number. Turn numbers start again in a new window, so an older one is another turn. */
function newestUserTurn(history: readonly ChatHistoryMessage[], turnEpoch: number): ChatHistoryMessage | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index].role === 'user' && history[index].turnEpoch === turnEpoch) return history[index];
  }
  return undefined;
}

function chatReasoningKey(agentId: string): string {
  return `${CHAT_REASONING_KEY_PREFIX}${agentId}`;
}

function serializeReasoningItems(items: ChatReasoning[], limit = CHAT_REASONING_LIMIT): ChatReasoning[] {
  return trimTransientItems(items.filter((item) => item.text.trim()).map(normalizeReasoningItem), limit);
}

function deserializeReasoningItems(value: unknown, limit = CHAT_REASONING_LIMIT): ChatReasoning[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: ChatReasoning[] = [];
  for (const item of value) {
    const parsed = parseReasoningItem(item);
    if (parsed) {
      out.push(parsed);
    }
  }
  return trimTransientItems(out, limit);
}

function parseReasoningItem(value: unknown): ChatReasoning | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const candidate = value as Partial<ChatReasoning>;
  if (typeof candidate.text !== 'string') {
    return undefined;
  }
  return normalizeReasoningItem({
    kind: 'reasoning',
    id: typeof candidate.id === 'string' ? candidate.id : `reason-${Math.random().toString(36).slice(2)}`,
    ts: typeof candidate.ts === 'string' ? candidate.ts : new Date(0).toISOString(),
    seq: normalizeSeq(candidate.seq),
    text: candidate.text,
    ...(candidate.nonConclusion === true ? { nonConclusion: true as const } : {}),
  });
}

function normalizeReasoningItem(item: ChatReasoning): ChatReasoning {
  return {
    kind: 'reasoning',
    id: String(item.id),
    ts: item.ts || new Date(0).toISOString(),
    seq: normalizeSeq(item.seq),
    text: String(item.text),
    ...(item.nonConclusion === true ? { nonConclusion: true as const } : {}),
  };
}

/**
 * Keep streamed reasoning readable without rewriting its words. Gateways may send indentation and line
 * breaks as separate deltas, so this is stateful across the already accepted text: leading whitespace is
 * ignored, indentation before real content is preserved, and a run of blank lines is capped at one.
 *
 * One thing is added: a gateway that relays reasoning summaries part by part sends each part's bold title with
 * nothing between one part and the next, so the titles read as one run-together line. A bold run that begins
 * directly after another has ended starts a paragraph of its own.
 */
function boundedReasoningDelta(existing: string, delta: string): string {
  let lineBreaks = existing.trim() ? trailingLineBreaks(existing) : 2;
  // The line being written. The markers of a title can arrive split over several deltas.
  let line = lineBreaks > 0 ? '' : existing.slice(existing.lastIndexOf('\n') + 1);
  let pendingIndent = '';
  let out = '';
  for (const char of delta.replace(/\r/g, '')) {
    if (char === '\n') {
      pendingIndent = '';
      line = '';
      if (lineBreaks < 2) {
        out += '\n';
        lineBreaks++;
      }
      continue;
    }
    if ((char === ' ' || char === '\t') && lineBreaks > 0) {
      pendingIndent += char;
      continue;
    }
    if (pendingIndent) {
      out += pendingIndent;
      line += pendingIndent;
      pendingIndent = '';
    }
    if (char === '*' && endsWithClosedStrongRun(line)) {
      out += '\n\n';
      line = '';
    }
    out += char;
    line += char;
    lineBreaks = 0;
  }
  return out;
}

/** `**title**` at the end of a line, with every bold run on that line closed. `***both***` is not one. */
function endsWithClosedStrongRun(line: string): boolean {
  return /(?:^|[^*])\*\*[^*]+\*\*$/.test(line) && (line.match(/\*\*/g)?.length ?? 0) % 2 === 0;
}

function trailingLineBreaks(text: string): number {
  let count = 0;
  for (let index = text.length - 1; index >= 0 && count < 2; index--) {
    const char = text[index];
    if (char === '\n') {
      count++;
    } else if (char !== ' ' && char !== '\t' && char !== '\r') {
      break;
    }
  }
  return count;
}

/**
 * v0.9.91: finish the card this result belongs to, found by its host call id within its own turn. Call ids restart
 * every turn, so a card still pending from an earlier turn is never finished by a later call with the same id. A
 * result with no pending card of its own is shown as its own card; it never borrows another card by tool name.
 */
function finishPendingTool(
  current: ChatToolActivity[],
  event: Extract<ChatToolEvent, { phase: 'result' }>,
  turnEpoch: number,
): { next: ChatToolActivity[]; item: ChatToolActivity } {
  const next = [...current];
  for (let i = next.length - 1; i >= 0; i--) {
    if ((next[i].phase === 'use' || next[i].closedAtTurnEnd) && next[i].callId !== undefined
        && next[i].callId === event.callId && next[i].turnEpoch === turnEpoch) {
      const { closedAtTurnEnd: _closed, ...pending } = next[i];
      next[i] = { ...withToolResult({ ...pending, phase: 'use' }, event), completedAt: new Date().toISOString() };
      return { next, item: next[i] };
    }
  }
  const unmatched = toolActivityFromEvent(event, turnEpoch);
  return { next: [...next, unmatched], item: unmatched };
}

function trimTransientItems<T>(items: T[], limit = CHAT_TRANSIENT_ITEM_LIMIT): T[] {
  return items.slice(-limit);
}

/** v0.9.103: one report of a request, as the card projection holds it: where its turn's item is, when it is shown. */
interface SummaryReport {
  kind: 'summary';
  requestId: string;
  recordedAt: string;
  record: RequestCloseoutRecordV1;
  built: { view: RequestSummaryViewV1; renderKey: string };
  ts?: string;
  seq?: number;
}
interface OutcomeReport {
  kind: 'outcome';
  /** The request of the record of the run's closing turn, when this conversation holds one. */
  requestId?: string;
  turnId?: string;
  recordedAt: string;
  item: ChatJobOutcomeItem;
  ts?: string;
  seq?: number;
}
type ResultReport = SummaryReport | OutcomeReport;

function delegationContextId(coordinatorId: string, agentId: string, handle: string): string {
  const key = createHash('sha256').update(JSON.stringify([coordinatorId, agentId, handle])).digest('hex');
  return `context-delegation-${key}`;
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value) ?? '', 'utf8').digest('hex').slice(0, 16);
}

/**
 * v0.9.103: the files a record lists as written by its request, which a card offers to open. A deleted file, and one
 * a restore of the person removed, is not offered. The ids name a position in the record's own list.
 */
function resultEntryFiles(record: RequestCloseoutRecordV1): Array<{ id: string; path: string }> {
  return record.observations.changes.files
    .flatMap((file, index) => (file.operation === 'write' && file.restore !== 'removed' ? [{ id: `file:${index}`, path: file.path }] : []))
    .slice(0, RESULT_ENTRY_LIMIT);
}

/**
 * v0.9.103: one Open button per written file. v0.9.108 (L1): an Office or PDF file opens with its default app, and each
 * file offers Reveal in the system's file manager; a DOCX or PPTX also offers Export PDF where the native export exists.
 */
function resultEntries(record: RequestCloseoutRecordV1, platform: NodeJS.Platform, location: FileNavigationLocation): ChatResultEntry[] {
  return resultEntryFiles(record).map((file) => {
    const openRefusal = fileActionLocationRefusal(location, 'open', file.path, 'capability');
    return {
      id: file.id,
      label: openRefusal ? path.basename(file.path) : `Open ${file.path.split('/').pop() || file.path}`,
      ...(openRefusal ? { openRefusal } : {}),
      title: openRefusal ?? (isDocumentFile(file.path) ? `Open ${file.path} with its default app.` : `Open ${file.path} in the editor.`),
      section: 'Changes' as const,
      actions: resultEntryActions(file.path, platform, location),
    };
  });
}

function pdfPreviewNotRunDisplay(detail: string | undefined, recordedReason: string): string {
  let reason: unknown;
  try {
    reason = JSON.parse(detail ?? 'null')?.reason;
  } catch {
    return recordedReason;
  }
  switch (reason) {
    case 'platform-unsupported': return 'Page images for the agent require Windows here. The agent can still read the PDF text.';
    case 'derived-from-signed': return 'This file came from a PDF with signatures UnodeAi placed. The agent can still read its text.\nFor page images, use the unsigned version or source document.';
    case 'powershell-unavailable': return 'Windows PowerShell wasn’t found, so the agent got no page images. The agent can still read the PDF text.';
    case 'powershell-approval-changed': return 'The approved PowerShell program or script changed, so nothing ran. The agent can still read the PDF text.';
    case 'windows-pdf-unavailable':
    case 'powershell-constrained': return 'The Windows PDF renderer is unavailable. The agent can still read the PDF text.';
    default: return recordedReason;
  }
}

function resultEntryActions(filePath: string, platform: NodeJS.Platform, location: FileNavigationLocation): ChatResultEntryAction[] {
  const reveal = revealInOsLabel(platform);
  return [
    ...(!fileActionLocationRefusal(location, 'reveal', filePath) ? [{ id: 'reveal' as const, label: reveal, title: `${reveal}: show ${filePath} in its folder.` }] : []),
    ...(!fileActionLocationRefusal(location, 'export-pdf', filePath) && offersPdfExport(filePath, platform) ? [{ id: 'export-pdf' as const, label: 'Export PDF',
      title: `Save a PDF beside ${filePath}. Command and file approvals apply.` }] : []),
  ];
}

function isFiniteSeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isFinite(seq) && seq >= 0;
}

/** v0.9.97: the folders a reply's links are read against, and (FOPEN-N1) the read ceiling that authorises them,
 * stay with the host; a webview never receives either. */
function withoutFileLinkRoots<T extends { fileLinkRoots?: string[]; fileLinkCeilings?: string[] }>(message: T): Omit<T, 'fileLinkRoots' | 'fileLinkCeilings'> {
  const { fileLinkRoots: _roots, fileLinkCeilings: _ceilings, ...shown } = message;
  return shown;
}

function normalizeSeq(seq: unknown): number | undefined {
  return isFiniteSeq(seq) ? Math.floor(seq) : undefined;
}

function formatToolInput(input: unknown): string | undefined {
  if (input === undefined) {
    return undefined;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function attachmentMetadata(attachments: readonly UserAttachment[]): ChatHistoryAttachment[] | undefined {
  // A local PDF has a temporary content-asset receipt, not durable attachment
  // metadata. In particular its filename must never become chat history.
  const meta: ChatHistoryAttachment[] = attachments.filter((a) => a.kind !== 'pdf').map((a) => ({
    name: a.name,
    mime: a.mime,
    kind: a.kind === 'image' ? 'image' : 'file',
    size: a.size,
    thumbnailDataUrl: a.kind === 'image' ? a.thumbnailDataUrl : undefined,
  }));
  return meta.length > 0 ? meta : undefined;
}

/** v0.9.99: the chat view a file was handed over from; a send can name only that view's files. */
function attachmentScope(source: ChatContainer | undefined): string {
  return source ?? 'unscoped';
}

type CancellationKind = 'stop' | 'clear' | 'removed';
interface CancellationPoint { generation: number; kind: CancellationKind }

/** v0.9.99: why a message its composer sent was not admitted, by the cancellation point it crossed. */
const CANCELLED_BEFORE_SENDING: Record<CancellationKind, string> = {
  stop: STOPPED_BEFORE_SENDING,
  clear: 'The conversation was cleared before this message was sent. The agent did not receive it; your draft was kept, so send it again when you want it.',
  removed: 'The agent this message was written for was removed before it was sent. Your draft was kept.',
};
const UNKNOWN_AGENT_REASON = 'That agent is no longer available. Your message was kept. Choose an active agent and send again.';
const INTENT_NOT_HELD = 'This message was not sent: UnodeAi no longer held it ready, for example after the chat view or UnodeAi restarted. Your draft was kept; send it again when you want it.';

function waitingSendKey(source: ChatContainer | undefined, intentId: string): string {
  return `${attachmentScope(source)}\0${intentId}`;
}

function normalizeChatMode(mode: unknown): ChatMode {
  return mode === 'plan' ? 'plan' : 'act';
}

/**
 * Per-coordinator count of delegations still WORKING. After v0.9.28 a PM releases its turn on an async
 * dispatch, so while a teammate works the PM is genuinely idle and the composer correctly says 'Send'. Without
 * this count the PM looks completely idle and then springs to life on the auto-wake — correct behavior that
 * reads as a glitch. Zero in-flight work MUST produce no entry, or the hint sticks forever.
 */
/**
 * The delegations a coordinator still has out, with the time each one started.
 *
 * A coordinator in delegate mode is idle by design — it dispatched and ended its turn — so the running
 * indicator, which keys off `runningAgentIds`, showed nothing at all. From the user's side that is
 * indistinguishable from a crew that has stopped. Claude keeps a verb and an ellipsis moving; Codex keeps a
 * clock; this surface had one for its own turns and nothing for the state it spends most of its time in.
 *
 * A count would not have been enough. "3 out" says work exists; it does not say which teammate has been
 * quiet for four minutes, which is the thing a person is actually watching for.
 */
export function delegatingOutFrom(
  summaries: readonly DelegationProgressSummary[],
): Record<string, { agentName: string; startedAt: string }[]> {
  const out: Record<string, { agentName: string; startedAt: string }[]> = {};
  for (const summary of summaries) {
    for (const item of summary.items) {
      if (item.status !== 'working') { continue; }
      (out[item.coordinatorId] ??= []).push({ agentName: item.agentName, startedAt: item.startedAt });
    }
  }
  // Longest-waiting first: the one that has been out the longest is the one worth looking at.
  for (const list of Object.values(out)) {
    list.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  }
  return out;
}

export function delegatingCountsFrom(summaries: readonly DelegationProgressSummary[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const summary of summaries) {
    if (summary.working > 0) {
      counts[summary.coordinatorId] = (counts[summary.coordinatorId] ?? 0) + summary.working;
    }
  }
  return counts;
}

/**
 * Transcript nodes are keyed for incremental DOM updates. Completion counters alone do not change when a
 * worker publishes `task.status`, which previously caused the old card to be reused and hid the activity.
 */
export function delegationRenderKey(summary: DelegationProgressSummary, itemState = summary.items.map(delegationItemRenderKey).join('\u0002')): string {
  return `delegation:${summary.id}:${summary.done}:${summary.partial}:${summary.blocked}:${summary.working}:${summary.closeoutCompletionState ?? ''}:${itemState}`;
}

function delegationItemRenderKey(item: DelegationProgressSummary['items'][number]): string {
  return [
    item.id,
    item.status,
    item.temporaryFolderHasFiles ? 'temporary-files' : '',
    item.completionState ?? '',
    JSON.stringify(item.documentReads ?? null),
    JSON.stringify([item.evidenceHeadline, item.inputHeadline, item.evidencePresentation]),
    item.activity ?? '',
    item.phase ?? '',
    item.scope ?? '',
    item.scopeMode,
    item.requestedScopeNotEnforced ?? '',
    item.updatedAt ?? '',
    item.completedAt ?? '',
    item.result ?? '',
    item.evidenceOutcome ?? '',
    item.coordinatorDisposition ?? '',
    item.dispositionReason ?? '',
    item.dispositionAt ?? '',
    item.amendedFrom ?? '',
    item.reworkReplyAt ?? '',
  ].join('\u0001');
}

/** Largest tool detail/diff we keep in the transcript. Big enough to read, small enough that re-serializing
 *  the transcript on every state push cannot blow the shared extension host's heap. */
const MAX_TOOL_DETAIL_CHARS = 32_000;

/**
 * Bound a tool event's heavy payloads before they enter the transcript (which is persisted AND re-serialized
 * into every webview state push). Without this, one huge tool result is copied on every subsequent update.
 */
export function capToolPayload(event: ChatToolEvent): ChatToolEvent {
  if (event.phase !== 'result') {
    return event;
  }
  const detail = clampText(event.detail, MAX_TOOL_DETAIL_CHARS, 'output');
  const diff = clampText(event.diff, MAX_TOOL_DETAIL_CHARS, 'diff');
  if (detail === event.detail && diff === event.diff) {
    return event;
  }
  return { ...event, detail, diff };
}

/** v0.9.110: the task-history id a person's request begins; the host binds it to the request id when it admits it. */
function newTaskRef(): { historyId: string } {
  return { historyId: randomUUID() };
}

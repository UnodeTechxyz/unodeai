import type { TranscriptEnvelope } from './transcriptProjectionProtocol';
import type { AwayCardAction, AwayCardView } from './awaySummaryCard';
import type { VoiceUpdate } from '../media/voice/VoiceInputHost';
import { parseStagedAttachmentReference, STAGED_UPLOAD_ID, validateUserAttachments, type UserAttachmentInput } from '../attachments';
import { ChatMode, CodexActPermissionProfile } from '../types';
import type { CopyClaim, ReductionFacts } from './imageReduction';
import { ATTACHMENT_CHUNK_MAX_BYTES } from './attachmentStaging';
import { CHAT_DRAFT_LIMITS, type DraftBackupResult, type DraftSnapshotEntry } from './chatDraftMirror';
import { FIRST_USE_TEXT_LIMIT } from '../firstUse/firstUseRecord';
import type { FirstUseAction } from '../firstUse/FirstUseController';

/** v0.9.106 (first use): every action the goal box can name. */
const FIRST_USE_ACTIONS: readonly FirstUseAction[] = [
  'continue', 'choose-project', 'choose-bug', 'choose-spreadsheet',
  'overview-show', 'overview-choose',
  'start-team', 'start-solo', 'custom-team', 'repair', 'change-connection', 'load-team', 'other-teams', 'move-unsent',
  'connect', 'other-service', 'change-task', 'back', 'provider-website', 'create-key-page', 'add-funds-page',
  'paste-key', 'choose-program', 'check-program', 'dismiss-ready', 'restore-own-task', 'retry-connection', 'cli-instructions',
  'mix-connections', 'edit-role', 'role-connect', 'role-repair', 'role-browse', 'role-apply', 'role-cancel',
];

/**
 * The chat webview is an untrusted renderer. These are its complete, bounded requests to the host.
 * Parsing a message proves only its transport shape; every handler must still resolve ids and authority
 * from host-owned state.
 */
export type ChatWebviewInboundMessage =
  | { command: 'copyChatText'; page: string; id: number; text: string }
  | { command: 'reportLiveError'; page: string; id: string }
  | { command: 'repairLiveError'; page: string; id: string }
  | { command: 'codexReviewAction'; page: string; id: string }
  | { command: 'firstUseShowSidebar' | 'firstUseShowWorkbench' | 'firstUseOpenSettings' | 'firstUseOpenFolder' | 'firstUseManageTrust' | 'firstUseSetupGuide'; page: string }
  | { command: 'voiceStart'; generation: string; attempt: number; agentId: string }
  | { command: 'voiceVisible'; generation: string; sessionId?: string }
  | { command: 'voiceKeySettings'; generation: string }
  | { command: 'voiceHeartbeat'; generation: string; sessionId: string }
  | { command: 'voiceStop'; generation: string; sessionId: string }
  | { command: 'voiceTranscribe'; generation: string; sessionId: string }
  | { command: 'voiceCancel'; generation: string; attempt?: number; sessionId?: string }
  | {
      command: 'send'; agentId: string; text: string; mode?: ChatMode; requestId?: string;
      /**
       * v0.9.99: each file inline, or (from the composer) named by the upload id of the copy the host already holds.
       * The host resolves an upload id only from its own staged copies of the view that sent it.
       */
      attachments: UserAttachmentInput[];
      /** v0.9.99: what the host could not take of the attachments named, one sentence per file, for the person. */
      attachmentErrors?: string[];
      /** v0.9.96: the Workbench page's generation and the draft revision it sends, so its saved copy is retired. */
      draftSurface?: string; draftRevision?: number;
      /** v0.9.99: the Send this is, when it waited for its files; announced at the click by `sendWaiting`. */
      intentId?: string;
      /** v0.9.99: the last Stop generation the composer had seen when Send was pressed. */
      stopSeen?: number;
    }
  /**
   * v0.9.99: the person pressed Send while files of the message were still being attached. The host counts the message
   * as being prepared from this click, so a Stop of the person ends it as it ends any message not yet sent.
   */
  | { command: 'sendWaiting'; agentId: string; intentId: string; stopSeen?: number }
  /** v0.9.99: the waiting Send ended without being sent (its files were removed, or a Stop ended it). */
  | { command: 'sendWaitingEnd'; intentId: string }
  /**
   * v0.9.99: piece `index` of a file the composer is attaching, base64. Piece 0 starts the upload; `total` is the
   * file's size in bytes. The host acknowledges each piece.
   */
  | { command: 'attachmentChunk'; uploadId: string; index: number; total: number; data: string; copy?: CopyClaim }
  | { command: 'attachmentPreflight'; uploadId: string }
  /** v0.9.99: the person removed a file before sending; the host lets go of its copy. */
  | { command: 'attachmentDiscard'; uploadId: string }
  /**
   * v0.9.96: one composer edit of the live Workbench page, for the host's saved copy. Empty text deletes the copy;
   * `overLimit` says the page holds more than the copy keeps, and carries no text.
   */
  | { command: 'draftEdit'; surface: string; agentId: string; text: string; revision: number; epoch: number; overLimit?: true }
  /** v0.9.96: the drafts a restored Workbench page holds, once when it starts. */
  | { command: 'draftSync'; surface: string; drafts: DraftSyncEntry[] }
  | { command: 'interrupt'; agentId: string }
  | { command: 'selectAgent'; agentId: string }
  | { command: 'stopIdleForQueuedStart'; agentId: string }
  | { command: 'openConcurrentAgentSetting' }
  /** Hides one host-projected reminder group; never an approval or repair answer. */
  | { command: 'dismissNotice'; agentId: string; noticeKey: string }
  | { command: 'setMode'; agentId: string; mode: ChatMode }
  | { command: 'approvalDecision'; id: string; action?: string; note?: string; page?: string }
  | { command: 'setApproval'; kind: 'command' | 'write'; value: string }
  | { command: 'setCodexPermissionProfile'; agentId: string; profile: CodexActPermissionProfile }
  | { command: 'setAutonomy'; agentId: string; choice: 'inherit' | 'workspace' | 'review' | 'full-access' }
  | { command: 'pickApprovalReviewer'; page: string }
  | { command: 'compactContext' }
  | { command: 'focusEditor' }
  /** v0.9.97: the Workbench's Edit history close button or Escape. The host closes it; the page changes nothing itself. */
  | { command: 'closeInspector' }
  /**
   * v0.9.110 H1: a message of the Workbench's Task history view. Only its envelope is checked here; the host's Task
   * history controller reads the message field by field (task ids, revisions and filter values only).
   */
  | { command: 'taskHistory'; message: Record<string, unknown> }
  | { command: 'openCheckpointDiff'; checkpointId: number }
  | { command: 'restoreCheckpoint'; checkpointId: number }
  | { command: 'openToolFile'; agentId: string; toolId: string }
  /**
   * v0.9.103: a file a request wrote, from the request's card. It names the conversation, the record of the report the
   * card shows and the entry's host-issued id; the host finds the path in that record.
   */
  | { command: 'requestCardOpen'; agentId: string; recordId: string; entry: string }
  /**
   * v0.9.110: Revert to here (on a request) or Revert to before this request (on its result). It names the member and
   * the task; the host opens the same preview and confirmation as the Revert command, which checks everything again.
   */
  | { command: 'revertToRequest'; agentId: string; historyId: string }
  /**
   * v0.9.108 (L1): the person's Reveal or Export PDF beside a file entry of a request's card. The same three ids as
   * `requestCardOpen` and one closed action; the host checks that this card's entry offers that action.
   */
  | { command: 'requestCardFileAction'; agentId: string; recordId: string; entry: string; action: RequestCardFileAction }
  /**
   * v0.9.97: a click on a file link in a reply. It names the conversation shown and the link's host-issued id, and
   * nothing else: no path, folder, URI, command or claim of authority.
   */
  | { command: 'openFileReference'; agentId: string; referenceId: string }
  /**
   * v0.9.102: Reveal beside a file link whose file opens neither in the editor nor in an app. The same two ids as
   * `openFileReference`; the host checks the link again exactly as for opening it.
   */
  | { command: 'revealFileReference'; agentId: string; referenceId: string }
  /**
   * v0.9.108 (L1): Export PDF from a file link's actions. The same two ids as `openFileReference`; the host checks the
   * link again, and the file's type and the platform, before the agent's export runs.
   */
  | { command: 'exportFileReferencePdf'; agentId: string; referenceId: string }
  | { command: 'repairAction'; kind: 'no-team' | 'missing-connection' | 'missing-credential' }
  | {
      command: 'repairAction';
      kind: 'configure-agent-model' | 'retry-delegation' | 'retry-same-route' | 'switch-route' | 'stop-request' | 'grant-path-access' | 'decline-path-access'
        | 'continue-request';
      outcomeId: string;
    }
  | { command: 'chatCommand'; target: string }
  | { command: 'recoverDelegationAttempt'; handle: string; action: 'continue' | 'retry' }
  | { command: 'openDelegationFile'; handle: string; reference: string }
  | { command: 'openTaskTemporaryFolders'; handle: string }
  | { command: 'handoffToSolo'; id: string }
  /** v0.9.93: one explicit action on a Job outcome card. The card is named by its id; the host resolves the run. */
  | { command: 'jobOutcomeAction'; outcomeId: string; action: JobOutcomeCardAction }
  /** Review a pending conversation choice. The host owns the preview and approval. */
  | { command: 'reviewHandoff' }
  /** v0.9.102 (the PM strip): Review Delivered Work beside a decision the person owes. The host runs its own command. */
  | { command: 'pmLiveReview' }
  /** v0.9.102 (the PM strip): Show all beside the open reminders. The host lists the strip it published itself. */
  | { command: 'pmLiveShowAll' }
  | { command: 'pmLiveOpenResult'; ref: string }
  | { command: 'pmTaskAction'; ref: string }
  | { command: 'composerInsertionApplied'; revision: number }
  /**
   * The composer accepts the host's offer at `composerRevision`, or returns null when the composer is already in use.
   * Ids are host-issued and opaque.
   */
  | { command: 'replySuggestionStart'; offerId: string; composerRevision: number | null }
  /** v0.9.110: the person pressed Tab; the suggestion became an ordinary draft at that composer revision. Nothing is sent. */
  | { command: 'replySuggestionAccepted'; opId: string; composerRevision: number }
  /** v0.9.110: something in the composer ended the suggestion. Content-free. */
  | { command: 'replySuggestionDismiss'; reason: ReplySuggestionDismissReason }
  /** v0.9.106 (first use): the goal box's text, while no agent exists. Bounded like a draft; never a send. */
  | { command: 'firstUseDraft'; text: string }
  /** v0.9.106 (first use): one action of the goal box. The host decides what it means and whether it applies. */
  | { command: 'firstUseAction'; page: string; action: FirstUseAction; offerId?: string; connectionId?: string; text?: string; roleIndex?: number; model?: string }
  /** v0.9.106 (first use): what the page did with an unsent goal handed to an agent's message box. */
  | { command: 'firstUseHandover'; revision: number; applied: boolean }
  /** v0.9.106 (setup guide, the Owner's Q1): the one-line link under the first-task screen. It only opens the guide. */
  | { command: 'transcriptSnapshotRequest'; page: string; selection: number }
  | { command: 'accessibilityFocus'; focused: boolean }
  | { command: 'chatPageVisibility'; page: string; hidden: boolean }
  /** The webview's receipt for one attention chime: whether Web Audio actually started playing it. */
  | { command: 'attentionResult'; id: string; audioState: AttentionAudioState; started: boolean }
  | {
      command: 'renderedTranscriptItemsMissing';
      agentId: string;
      cause: 'window-trim' | 'unexplained';
      previousItemCount: number;
      nextItemCount: number;
      missing: Array<{ id: string; delivery: 'live' | 'committed' }>;
      previousTurnEpoch?: number;
      nextTurnEpoch?: number;
      epochChanged: boolean;
    }
  | { command: 'surfaceInteraction' }
  | { command: 'awayFocus'; page: string; focused: boolean }
  | { command: 'awayInteraction'; page: string }
  | { command: 'awayApplied'; page: string; receipt: number }
  | { command: 'awayAction'; page: string; receipt: number; action: AwayCardAction; index: number }
  | { command: 'openAwaySummary' }
  /** Clock facts from a page displaying a local time, for comparison and correction. */
  | { command: 'clockReport'; zone?: string; locale?: string; offsetMinutes: number; runtime?: string };

/** The actions a Job outcome card can ask for. Which of them a given card offers is decided by the host. */
export const JOB_OUTCOME_CARD_ACTIONS = ['reviewChanges', 'openEvidence', 'continueUnfinished', 'changeTarget', 'resetCounter'] as const;
export type JobOutcomeCardAction = typeof JOB_OUTCOME_CARD_ACTIONS[number];

/**
 * v0.9.92: the live phase of an agent's turn as the host observed it, with the provider's display name. The
 * webview shows it and derives no phase of its own.
 */
export interface ChatTurnPhase {
  nativeSubagent?: import('../session/TurnTiming').NativeSubagentSnapshot;
  accessPending?: true;
  reconnecting?: true;
  providerStopping?: true;
  progressSummary?: string;
  lastActivityAt?: string;
  preparingTool?: boolean;
  phase: 'host' | 'provider-wait' | 'reasoning' | 'responding' | 'tool' | 'compacting' | 'native-subagent';
  phaseStartedAt: string;
  turnStartedAt: string;
  openTools: number;
  /** The turn time so far without human waits, true at `observedAt`; it stands still while an approval is pending. */
  activeMs: number;
  /** The same measure for the current phase alone. */
  phaseActiveMs: number;
  /** Tool calls that have been open in the current tool phase. Only with one is the phase time that call's own. */
  phaseToolCalls: number;
  observedAt: string;
  approvalPending: boolean;
  approvalStartedAt?: string;
  provider: string;
}

/** v0.9.110: what in the composer may end a reply suggestion. */
export const REPLY_SUGGESTION_DISMISS_REASONS = ['typing', 'paste', 'composition', 'escape', 'attachment', 'send', 'stop', 'clear', 'switch'] as const;
export type ReplySuggestionDismissReason = typeof REPLY_SUGGESTION_DISMISS_REASONS[number];
/** v0.9.110: a host-issued suggestion id; opaque and bounded. */
const SUGGESTION_ID = /^(?:offer|op)-[A-Za-z0-9-]{1,80}$/;
/** v0.9.110: one sentence of at most 300 code points, so at most 600 UTF-16 units. */
export const REPLY_SUGGESTION_TEXT_MAX = 600;

/** Outbound names are declared here too, so host send sites cannot invent a receiver-only command. */
export type ChatWebviewOutboundMessage =
  | { command: 'copyChatTextResult'; page: string; id: number; ok: boolean }
  | { command: 'voiceAvailability'; generation: string; revision: number; agentId: string; reason?: string; disclosure?: string; keySettingsConnection?: string }
  | { command: 'voiceGuide'; generation: string; agentId: string; attempt: number; status: string; focus: boolean }
  | { command: 'voicePreview'; generation: string; agentId: string; attempt: number; sessionId: string; text: string }
  | ({ command: 'voiceState'; agentId: string; attempt: number } & Omit<VoiceUpdate, 'text'>)
  | ({ command: 'voiceResult'; agentId: string; attempt: number; text: string } & Omit<VoiceUpdate, 'text'>)
  | (TranscriptEnvelope & { state?: unknown; announce?: boolean })
  /** v0.9.110 H1: the host's answer to the Workbench's Task history view. */
  | { command: 'taskHistory'; message: unknown }
  /** `draftSeq` marks the Workbench's saved copy of the sent text as sent (v0.9.96). */
  | { command: 'sendAccepted'; requestId?: string; draftSeq?: number }
  | { command: 'sendRejected'; requestId?: string; reason: string; requestedAgentId: string; selectedAgentId: string }
  /**
   * v0.9.99: a Send waiting for its files is ended. By `intentId`: the host ended the one it was told of (a Stop, a
   * removal or a clear). By `agentIds` or `all`: a Stop of the person for those agents, also of a Send whose click has
   * not reached the host yet.
   */
  | { command: 'sendWaitingStopped'; intentId: string; reason?: string }
  | { command: 'sendWaitingStopped'; agentIds: string[]; stopGeneration: number }
  | { command: 'sendWaitingStopped'; all: true; stopGeneration: number }
  | { command: 'toggleComposerFocus' }
  /** v0.9.106 (first use): put the cursor into the goal box. */
  | { command: 'focusFirstUse' }
  | { command: 'focusApproval'; id: string }
  | { command: 'awaySummary'; page: string; agentId: string; receipt: number; transcriptToken: number; revision: number; card?: AwayCardView }
  | { command: 'awayRevealMessage'; page: string; turnId?: string }
  /** Play the attention chime once for a prompt that now waits on the user; the id is opaque and bounded. */
  | { command: 'attention'; id: string }
  /** v0.9.96: what became of the Workbench page's draft edits in the host's saved copy, once the write settled. */
  | { command: 'draftBackup'; surface: string; results: DraftBackupResult[] }
  /** v0.9.96: drafts of a restored page that a later send or agent removal made stale; the page drops them. */
  | { command: 'draftDropped'; surface: string; agentIds: string[] }
  /**
   * v0.9.99: the host kept piece `index` of an upload (`received` bytes so far), or could not, and why in the person's
   * words; after an error the upload is over and its file is not attached.
   */
  | { command: 'attachmentChunkAck'; uploadId: string; index: number; received?: number; error?: string; copy?: true }
  | { command: 'attachmentPreflightResult'; uploadId: string; facts?: ReductionFacts & { generation: number } }
  /**
   * v0.9.102: what a click on a reply's file link came to, when it did not simply open, for the surface that was
   * clicked. `path` is the link as the reply wrote it, for Copy path; `reveal` offers Reveal in File Explorer.
   */
  | { command: 'fileLinkResult'; agentId: string; referenceId: string; message: string; path?: string; reveal?: true }
  /**
   * v0.9.104 (ROADMAP items 1 and 2, clock L1 and L2): Windows' bias as just read, minutes west of UTC. The page
   * corrects its own clock with it when its runtime's offset for now differs, and redraws its times when that changed.
   */
  | { command: 'systemClock'; windowsBias: number }
  /** v0.9.110: the latest answer of the shown agent may get a suggestion if this composer is empty. */
  | { command: 'replySuggestionOffer'; offerId: string; agentId: string }
  /** v0.9.110: the suggestion, for the composer revision it was asked at. Shown as ghost text only if that still holds. */
  | { command: 'replySuggestion'; opId: string; agentId: string; text: string; composerRevision: number }
  /** v0.9.110: the host ended the suggestion (Send, Stop, Clear, a switch, a setting); the composer drops it. */
  | { command: 'replySuggestionClear' };

/** One draft of a restored Workbench page. An over-limit draft carries no text, only the fact. */
export type DraftSyncEntry = DraftSnapshotEntry & { overLimit?: true };

export const CHAT_WEBVIEW_OUTBOUND_COMMANDS = [
  'copyChatTextResult',
  'voiceAvailability', 'voiceState', 'voiceResult', 'voicePreview', 'voiceGuide',
  'transcriptSnapshot',
  'transcriptDelta',
  'transcriptFrame',
  'sendAccepted',
  'sendRejected',
  'sendWaitingStopped',
  'toggleComposerFocus',
  'focusFirstUse',
  'focusApproval',
  'awaySummary',
  'awayRevealMessage',
  'attention',
  'draftBackup',
  'draftDropped',
  'attachmentChunkAck', 'attachmentPreflightResult',
  'fileLinkResult',
  'systemClock',
  'replySuggestionOffer',
  'replySuggestion',
  'replySuggestionClear',
] as const satisfies readonly ChatWebviewOutboundMessage['command'][];

/** Web Audio states a webview may report, plus the two it reports when there is no usable context. */
export const ATTENTION_AUDIO_STATES = ['running', 'suspended', 'closed', 'interrupted', 'unavailable', 'error'] as const;
export type AttentionAudioState = typeof ATTENTION_AUDIO_STATES[number];
/** An attention id is host-generated and opaque; it never carries a path or other prompt content. */
export const ATTENTION_ID_MAX = 64;

export type ChatWebviewInboundParse =
  | { ok: true; message: ChatWebviewInboundMessage }
  | { ok: false; reason: string };

/**
 * Webview strings are untrusted input. Keep these caps named and exported so the
 * parser and its boundary tests cannot silently drift apart.
 */
export const CHAT_WEBVIEW_PROTOCOL_LIMITS = {
  /** One rendered card/group (or reply), never a request to read clipboard contents. */
  clipboardText: 16_000_000,
  agentId: 160,
  toolId: 240,
  opaqueId: 240,
  requestId: 120,
  /** A Workbench page generation is a host-issued UUID. */
  draftSurface: 64,
  /** v0.9.97: a file link id is a reply sequence and a 16-digit digest. */
  fileReferenceId: 40,
} as const;
/** The only shape a file link id has; anything else is refused before a handler sees it. */
const FILE_REFERENCE_ID = /^\d{1,15}\.[0-9a-f]{16}$/;
/** v0.9.103: the only shape a card's file entry id has. */
const RESULT_ENTRY_ID = /^file:\d{1,3}$/;
/** v0.9.108 (L1): the actions a card's file entry can offer besides opening it. */
export const REQUEST_CARD_FILE_ACTIONS = ['reveal', 'export-pdf'] as const;
export type RequestCardFileAction = typeof REQUEST_CARD_FILE_ACTIONS[number];
const NOTE_MAX = 16_384;
const TEXT_MAX = 1_000_000;

const INBOUND_FIELDS: Record<string, readonly string[]> = {
  copyChatText: ['command', 'page', 'id', 'text'],
  reportLiveError: ['command', 'page', 'id'],
  repairLiveError: ['command', 'page', 'id'],
  codexReviewAction: ['command', 'page', 'id'],
  firstUseShowSidebar: ['command', 'page'],
  firstUseShowWorkbench: ['command', 'page'],
  firstUseOpenSettings: ['command', 'page'],
  firstUseOpenFolder: ['command', 'page'],
  firstUseManageTrust: ['command', 'page'],
  voiceStart: ['command', 'generation', 'attempt', 'agentId'],
  voiceVisible: ['command', 'generation', 'sessionId'],
  voiceKeySettings: ['command', 'generation'],
  voiceHeartbeat: ['command', 'generation', 'sessionId'],
  voiceStop: ['command', 'generation', 'sessionId'],
  voiceTranscribe: ['command', 'generation', 'sessionId'],
  voiceCancel: ['command', 'generation', 'sessionId', 'attempt'],
  send: ['command', 'agentId', 'text', 'mode', 'attachments', 'requestId', 'draftSurface', 'draftRevision', 'intentId', 'stopSeen'],
  sendWaiting: ['command', 'agentId', 'intentId', 'stopSeen'],
  sendWaitingEnd: ['command', 'intentId'],
  attachmentChunk: ['command', 'uploadId', 'index', 'total', 'data', 'copy'],
  attachmentPreflight: ['command', 'uploadId'],
  attachmentDiscard: ['command', 'uploadId'],
  draftEdit: ['command', 'surface', 'agentId', 'text', 'revision', 'epoch', 'overLimit'],
  draftSync: ['command', 'surface', 'drafts'],
  interrupt: ['command', 'agentId'],
  selectAgent: ['command', 'agentId'],
  stopIdleForQueuedStart: ['command', 'agentId'],
  openConcurrentAgentSetting: ['command'],
  dismissNotice: ['command', 'agentId', 'noticeKey'],
  setMode: ['command', 'agentId', 'mode'],
  approvalDecision: ['command', 'id', 'action', 'note', 'page'],
  setApproval: ['command', 'kind', 'value'],
  setCodexPermissionProfile: ['command', 'agentId', 'profile'],
  setAutonomy: ['command', 'agentId', 'choice'],
  pickApprovalReviewer: ['command', 'page'],
  compactContext: ['command'],
  focusEditor: ['command'],
  closeInspector: ['command'],
  taskHistory: ['command', 'message'],
  openCheckpointDiff: ['command', 'checkpointId'],
  restoreCheckpoint: ['command', 'checkpointId'],
  openToolFile: ['command', 'agentId', 'toolId'],
  openDelegationFile: ['command', 'handle', 'reference'],
  openTaskTemporaryFolders: ['command', 'handle'],
  recoverDelegationAttempt: ['command', 'handle', 'action'],
  requestCardOpen: ['command', 'agentId', 'recordId', 'entry'],
  revertToRequest: ['command', 'agentId', 'historyId'],
  requestCardFileAction: ['command', 'agentId', 'recordId', 'entry', 'action'],
  openFileReference: ['command', 'agentId', 'referenceId'],
  revealFileReference: ['command', 'agentId', 'referenceId'],
  exportFileReferencePdf: ['command', 'agentId', 'referenceId'],
  repairAction: ['command', 'kind', 'outcomeId'],
  chatCommand: ['command', 'target'],
  handoffToSolo: ['command', 'id'],
  jobOutcomeAction: ['command', 'outcomeId', 'action'],
  reviewHandoff: ['command'],
  pmLiveReview: ['command'],
  pmLiveShowAll: ['command'],
  pmLiveOpenResult: ['command', 'ref'],
  pmTaskAction: ['command', 'ref'],
  composerInsertionApplied: ['command', 'revision'],
  replySuggestionStart: ['command', 'offerId', 'composerRevision'],
  replySuggestionAccepted: ['command', 'opId', 'composerRevision'],
  replySuggestionDismiss: ['command', 'reason'],
  firstUseDraft: ['command', 'text'],
  firstUseAction: ['command', 'page', 'action', 'offerId', 'connectionId', 'text', 'roleIndex', 'model'],
  firstUseHandover: ['command', 'revision', 'applied'],
  firstUseSetupGuide: ['command', 'page'],
  accessibilityFocus: ['command', 'focused'],
  chatPageVisibility: ['command', 'page', 'hidden'],
  attentionResult: ['command', 'id', 'audioState', 'started'],
  transcriptSnapshotRequest: ['command', 'page', 'selection'],
  renderedTranscriptItemsMissing: ['command', 'agentId', 'cause', 'previousItemCount', 'nextItemCount', 'missing', 'previousTurnEpoch', 'nextTurnEpoch', 'epochChanged'],
  surfaceInteraction: ['command'],
  awayFocus: ['command', 'page', 'focused'],
  awayInteraction: ['command', 'page'],
  awayApplied: ['command', 'page', 'receipt'],
  awayAction: ['command', 'page', 'receipt', 'action', 'index'],
  openAwaySummary: ['command'],
  clockReport: ['command', 'zone', 'locale', 'offsetMinutes', 'runtime'],
};

/** Parse exactly once at the webview boundary. Never turn an invalid message into a permissive default. */
export function parseChatWebviewInboundMessage(value: unknown): ChatWebviewInboundParse {
  if (!isRecord(value)) return reject('message is not an object');
  const command = value.command;
  if (typeof command !== 'string') return reject('command is missing');
  if (!INBOUND_FIELDS[command]) return reject(`unknown command ${command.slice(0, 80)}`);
  if (Object.keys(value).some((key) => !INBOUND_FIELDS[command].includes(key))) {
    return reject(`command ${command} contains an unexpected field`);
  }

  switch (command) {
    case 'firstUseShowSidebar':
    case 'pickApprovalReviewer':
    case 'firstUseShowWorkbench':
    case 'firstUseOpenSettings':
    case 'firstUseOpenFolder':
    case 'firstUseManageTrust':
    case 'firstUseSetupGuide': {
      const page = stringField(value.page, 512, 'page');
      return page.ok ? accept({ command, page: page.value }) : page;
    }
    case 'repairLiveError':
    case 'codexReviewAction':
    case 'reportLiveError': {
      const page = stringField(value.page, 512, 'page');
      const id = stringField(value.id, command === 'codexReviewAction' ? 128 : 36, 'id');
      if (!page.ok || !id.ok) return firstFailure(page, id);
      return accept({ command, page: page.value, id: id.value });
    }
    case 'copyChatText': {
      const page = stringField(value.page, 512, 'page');
      const id = nonNegativeSafeInteger(value.id, 'id');
      if (!page.ok || !id.ok) return firstFailure(page, id);
      if (id.value === 0 || typeof value.text !== 'string' || value.text.length > CHAT_WEBVIEW_PROTOCOL_LIMITS.clipboardText) {
        return reject('copy text or id is invalid');
      }
      return accept({ command, page: page.value, id: id.value, text: value.text });
    }
    case 'voiceStart': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (typeof value.attempt !== 'number' || !Number.isSafeInteger(value.attempt) || value.attempt < 1) return reject('Invalid voice attempt');
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      if (!agentId.ok) return agentId;
      return accept({ command, generation: value.generation, attempt: value.attempt, agentId: agentId.value });
    }
    case 'voiceKeySettings':
    case 'voiceVisible': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (command === 'voiceKeySettings' || value.sessionId === undefined) return accept({ command, generation: value.generation });
      if (typeof value.sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sessionId)) return reject('Invalid voice session');
      return accept({ command, generation: value.generation, sessionId: value.sessionId });
    }
    case 'voiceHeartbeat': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (typeof value.sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sessionId)) return reject('Invalid voice session');
      return accept({ command, generation: value.generation, sessionId: value.sessionId });
    }
    case 'voiceStop': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (typeof value.sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sessionId)) return reject('Invalid voice session');
      return accept({ command, generation: value.generation, sessionId: value.sessionId });
    }
    case 'voiceTranscribe': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (typeof value.sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sessionId)) return reject('Invalid voice session');
      return accept({ command, generation: value.generation, sessionId: value.sessionId });
    }
    case 'voiceCancel': {
      if (typeof value.generation !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.generation)) return reject('Invalid voice generation');
      if (value.sessionId === undefined && typeof value.attempt === 'number' && Number.isSafeInteger(value.attempt) && value.attempt > 0) return accept({ command, generation: value.generation, attempt: value.attempt });
      if (value.attempt !== undefined) return reject('Invalid voice cancel');
      if (typeof value.sessionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.sessionId)) return reject('Invalid voice session');
      return accept({ command, generation: value.generation, sessionId: value.sessionId });
    }
    case 'send': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const text = textField(value.text);
      const mode = optionalMode(value.mode);
      const requestId = optionalString(value.requestId, CHAT_WEBVIEW_PROTOCOL_LIMITS.requestId, 'requestId');
      const draftSurface = optionalString(value.draftSurface, CHAT_WEBVIEW_PROTOCOL_LIMITS.draftSurface, 'draftSurface');
      const draftRevision = optionalNonNegativeSafeInteger(value.draftRevision, 'draftRevision');
      const intentId = optionalString(value.intentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.requestId, 'intentId');
      const stopSeen = optionalNonNegativeSafeInteger(value.stopSeen, 'stopSeen');
      if (!agentId.ok || !text.ok || !mode.ok || !requestId.ok || !draftSurface.ok || !draftRevision.ok || !intentId.ok || !stopSeen.ok) {
        return firstFailure(agentId, text, mode, requestId, draftSurface, draftRevision, intentId, stopSeen);
      }
      if ((draftSurface.value === undefined) !== (draftRevision.value === undefined)) {
        return reject('draftSurface and draftRevision come together');
      }
      if (value.attachments !== undefined && !Array.isArray(value.attachments)) return reject('attachments must be an array');
      const { attachments, errors: attachmentErrors } = parseSendAttachments(value.attachments);
      return accept({
        command, agentId: agentId.value, text: text.value, ...(mode.value ? { mode: mode.value } : {}), attachments,
        ...(attachmentErrors.length > 0 ? { attachmentErrors } : {}),
        ...(requestId.value ? { requestId: requestId.value } : {}),
        ...(draftSurface.value !== undefined && draftRevision.value !== undefined
          ? { draftSurface: draftSurface.value, draftRevision: draftRevision.value } : {}),
        ...(intentId.value ? { intentId: intentId.value } : {}),
        ...(stopSeen.value !== undefined ? { stopSeen: stopSeen.value } : {}),
      });
    }
    case 'sendWaiting': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const intentId = stringField(value.intentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.requestId, 'intentId');
      const stopSeen = optionalNonNegativeSafeInteger(value.stopSeen, 'stopSeen');
      return agentId.ok && intentId.ok && stopSeen.ok
        ? accept({ command, agentId: agentId.value, intentId: intentId.value, ...(stopSeen.value !== undefined ? { stopSeen: stopSeen.value } : {}) })
        : firstFailure(agentId, intentId, stopSeen);
    }
    case 'sendWaitingEnd': {
      const intentId = stringField(value.intentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.requestId, 'intentId');
      return intentId.ok ? accept({ command, intentId: intentId.value }) : intentId;
    }
    case 'attachmentChunk': {
      const uploadId = uploadIdField(value.uploadId);
      const index = nonNegativeSafeInteger(value.index, 'index');
      const total = nonNegativeSafeInteger(value.total, 'total');
      if (!uploadId.ok || !index.ok || !total.ok) return firstFailure(uploadId, index, total);
      // A piece is bounded; the file is not. The base64 text of one piece is at most 4/3 of its bytes.
      if (typeof value.data !== 'string' || value.data.length > Math.ceil(ATTACHMENT_CHUNK_MAX_BYTES / 3) * 4
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) {
        return reject('data must be a bounded base64 piece');
      }
      let copy: CopyClaim | undefined;
      if (value.copy !== undefined) {
        const c = value.copy;
        if (!isRecord(c) || typeof c.hash !== 'string' || !/^[a-f0-9]{64}$/.test(c.hash)
          || (c.mime !== 'image/png' && c.mime !== 'image/jpeg')
          || typeof c.generation !== 'number' || !Number.isSafeInteger(c.generation)
          || typeof c.width !== 'number' || !Number.isSafeInteger(c.width) || c.width <= 0
          || typeof c.height !== 'number' || !Number.isSafeInteger(c.height) || c.height <= 0) return reject('invalid reduced copy claim');
        copy = { generation: c.generation, hash: c.hash, mime: c.mime, width: c.width, height: c.height };
      }
      return accept({ command, uploadId: uploadId.value, index: index.value, total: total.value, data: value.data, ...(copy ? { copy } : {}) });
    }
    case 'attachmentPreflight':
    case 'attachmentDiscard': {
      const uploadId = uploadIdField(value.uploadId);
      return uploadId.ok ? accept({ command, uploadId: uploadId.value }) : uploadId;
    }
    case 'draftEdit':
      return parseDraftEdit(value);
    case 'draftSync':
      return parseDraftSync(value);
    case 'interrupt':
    case 'stopIdleForQueuedStart':
    case 'selectAgent': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      return agentId.ok ? accept({ command, agentId: agentId.value }) : agentId;
    }
    case 'openConcurrentAgentSetting':
      return accept({ command });
    case 'dismissNotice': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const noticeKey = stringField(value.noticeKey, 71, 'noticeKey');
      if (!agentId.ok || !noticeKey.ok) return firstFailure(agentId, noticeKey);
      return /^notice:[0-9a-f]{64}$/.test(noticeKey.value)
        ? accept({ command, agentId: agentId.value, noticeKey: noticeKey.value }) : reject('invalid noticeKey');
    }
    case 'setMode': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const mode = requiredMode(value.mode);
      return agentId.ok && mode.ok ? accept({ command, agentId: agentId.value, mode: mode.value }) : firstFailure(agentId, mode);
    }
    case 'approvalDecision': {
      const id = stringField(value.id, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'id');
      const action = optionalString(value.action, 80, 'action');
      const note = optionalString(value.note, NOTE_MAX, 'note');
      const page = optionalString(value.page, 512, 'page');
      return id.ok && action.ok && note.ok && page.ok
        ? accept({ command, id: id.value, ...(action.value ? { action: action.value } : {}), ...(note.value ? { note: note.value } : {}),
            ...(page.value ? { page: page.value } : {}) })
        : firstFailure(id, action, note, page);
    }
    case 'setApproval': {
      const kind = value.kind === 'command' || value.kind === 'write' ? value.kind : undefined;
      const setting = stringField(value.value, 80, 'value');
      if (!kind) return reject('kind is invalid');
      return setting.ok ? accept({ command, kind, value: setting.value }) : setting;
    }
    case 'setAutonomy': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const choice = value.choice === 'inherit' || value.choice === 'workspace'
        || value.choice === 'review' || value.choice === 'full-access' ? value.choice : undefined;
      if (!choice) return reject('choice is invalid');
      return agentId.ok ? accept({ command, agentId: agentId.value, choice }) : agentId;
    }
    case 'setCodexPermissionProfile': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const profile = value.profile === 'ask-for-approval'
        || value.profile === 'approve-for-me'
        || value.profile === 'full-access'
        ? value.profile : undefined;
      if (!profile) return reject('profile is invalid');
      return agentId.ok ? accept({ command, agentId: agentId.value, profile }) : agentId;
    }
    case 'compactContext':
    case 'focusEditor':
    case 'closeInspector':
      return accept({ command });
    case 'taskHistory':
      return isRecord(value.message) && JSON.stringify(value.message).length <= 4_096
        ? accept({ command, message: value.message }) : reject('message is invalid');
    case 'openCheckpointDiff':
    case 'restoreCheckpoint': {
      const checkpointId = nonNegativeSafeInteger(value.checkpointId, 'checkpointId');
      return checkpointId.ok ? accept({ command, checkpointId: checkpointId.value }) : checkpointId;
    }
    case 'openToolFile': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const toolId = stringField(value.toolId, CHAT_WEBVIEW_PROTOCOL_LIMITS.toolId, 'toolId');
      return agentId.ok && toolId.ok ? accept({ command, agentId: agentId.value, toolId: toolId.value }) : firstFailure(agentId, toolId);
    }
    case 'requestCardOpen': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const recordId = stringField(value.recordId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'recordId');
      if (!agentId.ok || !recordId.ok) return firstFailure(agentId, recordId);
      return typeof value.entry === 'string' && RESULT_ENTRY_ID.test(value.entry)
        ? accept({ command, agentId: agentId.value, recordId: recordId.value, entry: value.entry })
        : reject('entry is not a card entry');
    }
    case 'revertToRequest': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const historyId = stringField(value.historyId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'historyId');
      if (!agentId.ok || !historyId.ok) return firstFailure(agentId, historyId);
      return accept({ command, agentId: agentId.value, historyId: historyId.value });
    }
    case 'requestCardFileAction': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const recordId = stringField(value.recordId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'recordId');
      if (!agentId.ok || !recordId.ok) return firstFailure(agentId, recordId);
      if (typeof value.entry !== 'string' || !RESULT_ENTRY_ID.test(value.entry)) return reject('entry is not a card entry');
      const action = REQUEST_CARD_FILE_ACTIONS.find((candidate) => candidate === value.action);
      return action
        ? accept({ command, agentId: agentId.value, recordId: recordId.value, entry: value.entry, action })
        : reject('action is not a card file action');
    }
    case 'openFileReference':
    case 'revealFileReference':
    case 'exportFileReferencePdf': {
      const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
      const referenceId = stringField(value.referenceId, CHAT_WEBVIEW_PROTOCOL_LIMITS.fileReferenceId, 'referenceId');
      if (!agentId.ok || !referenceId.ok) return firstFailure(agentId, referenceId);
      return FILE_REFERENCE_ID.test(referenceId.value)
        ? accept({ command, agentId: agentId.value, referenceId: referenceId.value })
        : reject('referenceId is not a file link id');
    }
    case 'repairAction': {
      const kind = value.kind;
      if (kind === 'no-team' || kind === 'missing-connection' || kind === 'missing-credential') {
        return value.outcomeId === undefined ? accept({ command, kind }) : reject('readiness repair cannot name an outcome');
      }
      if (kind === 'configure-agent-model' || kind === 'retry-delegation'
        || kind === 'retry-same-route' || kind === 'switch-route' || kind === 'stop-request' || kind === 'grant-path-access' || kind === 'decline-path-access'
        || kind === 'continue-request') {
        const outcomeId = stringField(value.outcomeId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'outcomeId');
        return outcomeId.ok ? accept({ command, kind, outcomeId: outcomeId.value }) : outcomeId;
      }
      return reject('repair kind is invalid');
    }
    case 'chatCommand': {
      const target = stringField(value.target, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'target');
      return target.ok ? accept({ command, target: target.value }) : target;
    }
    case 'openTaskTemporaryFolders': {
      const handle = stringField(value.handle, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'handle');
      return handle.ok ? accept({ command, handle: handle.value }) : handle;
    }
    case 'openDelegationFile': {
      const handle = stringField(value.handle, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'handle');
      if (!handle.ok) return handle;
      return typeof value.reference === 'string' && /^[a-f0-9]{64}$/.test(value.reference)
        ? accept({ command, handle: handle.value, reference: value.reference }) : reject('invalid result file reference');
    }
    case 'recoverDelegationAttempt': {
      const handle = stringField(value.handle, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'handle');
      if (!handle.ok) return handle;
      return value.action === 'continue' || value.action === 'retry'
        ? accept({ command, handle: handle.value, action: value.action }) : reject('invalid task recovery action');
    }
    case 'handoffToSolo': {
      const id = stringField(value.id, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'id');
      return id.ok ? accept({ command, id: id.value }) : id;
    }
    case 'jobOutcomeAction': {
      const outcomeId = stringField(value.outcomeId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'outcomeId');
      if (!outcomeId.ok) return outcomeId;
      const action = JOB_OUTCOME_CARD_ACTIONS.find((candidate) => candidate === value.action);
      return action ? accept({ command, outcomeId: outcomeId.value, action }) : reject('action is not a card action');
    }
    case 'pmLiveOpenResult':
    case 'pmTaskAction': {
      const ref = stringField(value.ref, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'ref');
      return ref.ok ? accept({ command, ref: ref.value }) : ref;
    }
    case 'reviewHandoff':
    case 'pmLiveReview':
    case 'pmLiveShowAll':
      return accept({ command });
    case 'composerInsertionApplied': {
      const revision = nonNegativeSafeInteger(value.revision, 'revision');
      return revision.ok ? accept({ command, revision: revision.value }) : revision;
    }
    case 'replySuggestionStart': {
      if (typeof value.offerId !== 'string' || !SUGGESTION_ID.test(value.offerId) || !value.offerId.startsWith('offer-')) {
        return reject('invalid offerId');
      }
      if (value.composerRevision === null) return accept({ command, offerId: value.offerId, composerRevision: null });
      const revision = nonNegativeSafeInteger(value.composerRevision, 'composerRevision');
      if (!revision.ok) return revision;
      return accept({ command, offerId: value.offerId, composerRevision: revision.value });
    }
    case 'replySuggestionAccepted': {
      const revision = nonNegativeSafeInteger(value.composerRevision, 'composerRevision');
      if (!revision.ok) return revision;
      return typeof value.opId === 'string' && SUGGESTION_ID.test(value.opId) && value.opId.startsWith('op-')
        ? accept({ command, opId: value.opId, composerRevision: revision.value }) : reject('invalid opId');
    }
    case 'replySuggestionDismiss':
      return typeof value.reason === 'string' && (REPLY_SUGGESTION_DISMISS_REASONS as readonly string[]).includes(value.reason)
        ? accept({ command, reason: value.reason as ReplySuggestionDismissReason }) : reject('invalid reason');
    case 'firstUseDraft':
      return typeof value.text === 'string' && value.text.length <= FIRST_USE_TEXT_LIMIT
        ? accept({ command, text: value.text })
        : reject('the goal must be a bounded string');
    case 'firstUseAction': {
      const page = stringField(value.page, 512, 'page');
      if (!page.ok) return page;
      const action = FIRST_USE_ACTIONS.find((candidate) => candidate === value.action);
      if (!action) return reject('action is not a first-use action');
      const request = { command, page: page.value, action } as const;
      if (action === 'edit-role' || action.startsWith('role-')) {
        if (value.offerId !== undefined || value.text !== undefined || typeof value.roleIndex !== 'number'
          || !Number.isSafeInteger(value.roleIndex) || value.roleIndex < 0 || value.roleIndex > 3) return reject('invalid first-use role');
        if (action === 'role-apply' || action === 'role-browse' || action === 'role-connect') {
          if (typeof value.connectionId !== 'string' || value.connectionId.length > 400 || typeof value.model !== 'string'
            || value.model.length > 512 || /[\r\n]/.test(value.model)) return reject('invalid first-use role choice');
          return accept({ ...request, roleIndex: value.roleIndex, connectionId: value.connectionId, model: value.model });
        }
        if (value.connectionId !== undefined || value.model !== undefined) return reject('unexpected first-use role choice');
        return accept({ ...request, roleIndex: value.roleIndex });
      }
      if (value.roleIndex !== undefined || value.model !== undefined) return reject('unexpected first-use role');
      if (action === 'start-team' || action === 'start-solo' || action === 'load-team') {
        if (value.connectionId !== undefined || value.text !== undefined) return reject('unexpected first-use fields');
        const offerId = stringField(value.offerId, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'offerId');
        return offerId.ok ? accept({ ...request, offerId: offerId.value }) : offerId;
      }
      if (value.offerId !== undefined) return reject('unexpected first-use offer');
      if (action === 'continue') {
        return value.connectionId === undefined
          && typeof value.text === 'string' && value.text.length <= FIRST_USE_TEXT_LIMIT
          ? accept({ ...request, text: value.text })
          : reject('invalid first-use goal');
      }
      if (value.text !== undefined) return reject('unexpected first-use goal');
      if (action === 'connect' || action === 'provider-website' || action === 'paste-key'
        || action === 'create-key-page' || action === 'add-funds-page') {
        if (typeof value.connectionId !== 'string'
          || value.connectionId.length === 0 || value.connectionId.length > 400) return reject('invalid connection choice');
        return accept({ ...request, connectionId: value.connectionId });
      }
      if (value.connectionId !== undefined) return reject('unexpected connection choice');
      return accept(request);
    }
    case 'firstUseHandover': {
      const revision = nonNegativeSafeInteger(value.revision, 'revision');
      if (!revision.ok) return revision;
      return typeof value.applied === 'boolean' ? accept({ command, revision: revision.value, applied: value.applied }) : reject('applied must be boolean');
    }
    case 'accessibilityFocus':
      return typeof value.focused === 'boolean' ? accept({ command, focused: value.focused }) : reject('focused must be boolean');
    case 'chatPageVisibility': {
      const page = stringField(value.page, 512, 'page');
      if (!page.ok) return page;
      return typeof value.hidden === 'boolean' ? accept({ command, page: page.value, hidden: value.hidden }) : reject('hidden must be boolean');
    }
    case 'attentionResult': {
      const id = stringField(value.id, ATTENTION_ID_MAX, 'id');
      if (!id.ok) return id;
      if (!ATTENTION_AUDIO_STATES.includes(value.audioState as AttentionAudioState)) return reject('audioState is not a known state');
      if (typeof value.started !== 'boolean') return reject('started must be boolean');
      return accept({ command, id: id.value, audioState: value.audioState as AttentionAudioState, started: value.started });
    }
    case 'transcriptSnapshotRequest': {
      const page = stringField(value.page, 512, 'page');
      const selection = nonNegativeSafeInteger(value.selection, 'selection');
      return page.ok && selection.ok ? accept({ command, page: page.value, selection: selection.value }) : firstFailure(page, selection);
    }
    case 'renderedTranscriptItemsMissing':
      return parseRenderedTranscriptItemsMissing(value);
    case 'surfaceInteraction':
    case 'openAwaySummary':
      return accept({ command });
    case 'awayFocus':
    case 'awayInteraction': {
      const page = stringField(value.page, 512, 'page');
      if (!page.ok) return page;
      if (command === 'awayInteraction') return accept({ command, page: page.value });
      return typeof value.focused === 'boolean' ? accept({ command, page: page.value, focused: value.focused }) : reject('focused must be boolean');
    }
    case 'awayApplied':
    case 'awayAction': {
      const page = stringField(value.page, 512, 'page');
      const receipt = nonNegativeSafeInteger(value.receipt, 'receipt');
      if (!page.ok || !receipt.ok) return firstFailure(page, receipt);
      if (command === 'awayApplied') return accept({ command, page: page.value, receipt: receipt.value });
      const index = nonNegativeSafeInteger(value.index, 'index');
      const action = value.action as AwayCardAction;
      if (!index.ok) return index;
      const actions: readonly AwayCardAction[] = ['pm-message', 'repeat', 'approval', 'allow', 'deny', 'waiting-detail',
        'finished', 'unfinished', 'answered', 'continue', 'dismiss'];
      return actions.includes(action) ? accept({ command, page: page.value, receipt: receipt.value, action, index: index.value })
        : reject('unknown away summary action');
    }
    case 'clockReport':
      return parseClockReport(value);
    default:
      return reject(`webview cannot send ${command}`);
  }
}

/** One draft as the page reports it. Text beyond the copy's per-draft limit is never carried: the page says so instead. */
function draftEntry(value: Record<string, unknown>, withBasis: boolean): Parse<DraftSyncEntry> {
  const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
  const revision = nonNegativeSafeInteger(value.revision, 'revision');
  const epoch = nonNegativeSafeInteger(value.epoch, 'epoch');
  const basis: Parse<number> = withBasis ? nonNegativeSafeInteger(value.basis, 'basis') : { ok: true, value: 0 };
  if (!agentId.ok || !revision.ok || !epoch.ok || !basis.ok) return firstFailure(agentId, revision, epoch, basis);
  if (typeof value.text !== 'string' || value.text.length > CHAT_DRAFT_LIMITS.draftChars) return reject('draft text must be a bounded string');
  if (value.overLimit !== undefined && (value.overLimit !== true || value.text !== '')) return reject('an over-limit draft carries no text');
  return {
    ok: true,
    value: {
      agentId: agentId.value, text: value.text, revision: revision.value, epoch: epoch.value, basis: basis.value,
      ...(value.overLimit === true ? { overLimit: true as const } : {}),
    },
  };
}

function parseDraftEdit(value: Record<string, unknown>): ChatWebviewInboundParse {
  const surface = stringField(value.surface, CHAT_WEBVIEW_PROTOCOL_LIMITS.draftSurface, 'surface');
  if (!surface.ok) return surface;
  const entry = draftEntry(value, false);
  if (!entry.ok) return entry;
  const { basis: _basis, ...edit } = entry.value;
  return accept({ command: 'draftEdit', surface: surface.value, ...edit });
}

const DRAFT_SYNC_FIELDS = ['agentId', 'text', 'revision', 'epoch', 'basis', 'overLimit'];

function parseDraftSync(value: Record<string, unknown>): ChatWebviewInboundParse {
  const surface = stringField(value.surface, CHAT_WEBVIEW_PROTOCOL_LIMITS.draftSurface, 'surface');
  if (!surface.ok) return surface;
  if (!Array.isArray(value.drafts) || value.drafts.length > CHAT_DRAFT_LIMITS.drafts) return reject('drafts must be a bounded array');
  const drafts: DraftSyncEntry[] = [];
  const seen = new Set<string>();
  for (const item of value.drafts) {
    if (!isRecord(item) || Object.keys(item).some((key) => !DRAFT_SYNC_FIELDS.includes(key))) return reject('draft is invalid');
    const entry = draftEntry(item, true);
    if (!entry.ok) return entry;
    if (seen.has(entry.value.agentId)) return reject('a draft is listed twice');
    seen.add(entry.value.agentId);
    drafts.push(entry.value);
  }
  return accept({ command: 'draftSync', surface: surface.value, drafts });
}

function parseRenderedTranscriptItemsMissing(value: Record<string, unknown>): ChatWebviewInboundParse {
  const agentId = stringField(value.agentId, CHAT_WEBVIEW_PROTOCOL_LIMITS.agentId, 'agentId');
  const cause = value.cause === 'window-trim' || value.cause === 'unexplained' ? value.cause : undefined;
  // The projection merges independent bounded FIFOs and nested Earlier results. Its total can exceed
  // 256 even though the reported missing-id list remains capped at 256. Preserve the exact observed counts.
  const previousItemCount = boundedSafeInteger(value.previousItemCount, 4096, 'previousItemCount');
  const nextItemCount = boundedSafeInteger(value.nextItemCount, 4096, 'nextItemCount');
  const missing = parseMissing(value.missing);
  const previousTurnEpoch = optionalNonNegativeSafeInteger(value.previousTurnEpoch, 'previousTurnEpoch');
  const nextTurnEpoch = optionalNonNegativeSafeInteger(value.nextTurnEpoch, 'nextTurnEpoch');
  if (!agentId.ok || !cause || !previousItemCount.ok || !nextItemCount.ok || !missing.ok || !previousTurnEpoch.ok || !nextTurnEpoch.ok || typeof value.epochChanged !== 'boolean') {
    return reject('rendered transcript observation is malformed');
  }
  return accept({
    command: 'renderedTranscriptItemsMissing',
    agentId: agentId.value,
    cause,
    previousItemCount: previousItemCount.value,
    nextItemCount: nextItemCount.value,
    missing: missing.value,
    ...(previousTurnEpoch.value === undefined ? {} : { previousTurnEpoch: previousTurnEpoch.value }),
    ...(nextTurnEpoch.value === undefined ? {} : { nextTurnEpoch: nextTurnEpoch.value }),
    epochChanged: value.epochChanged,
  });
}

function parseMissing(value: unknown): Parse<Array<{ id: string; delivery: 'live' | 'committed' }>> {
  if (!Array.isArray(value) || value.length > 256) return reject('missing must be a bounded array');
  const result: Array<{ id: string; delivery: 'live' | 'committed' }> = [];
  for (const item of value) {
    if (!isRecord(item)) return reject('missing item is invalid');
    const id = stringField(item.id, CHAT_WEBVIEW_PROTOCOL_LIMITS.opaqueId, 'missing.id');
    if (!id.ok || (item.delivery !== 'live' && item.delivery !== 'committed')) return reject('missing item is invalid');
    result.push({ id: id.value, delivery: item.delivery });
  }
  return { ok: true, value: result };
}

type Parse<T> = { ok: true; value: T } | { ok: false; reason: string };

function uploadIdField(value: unknown): Parse<string> {
  return typeof value === 'string' && STAGED_UPLOAD_ID.test(value) ? { ok: true, value } : reject('uploadId is invalid');
}

/**
 * v0.9.99: a send's attachments in the order the view lists them: inline files checked by the host validator, and
 * staged files by their metadata and upload id (their bytes are the host's own copy). A file that fails is skipped
 * and named in `errors`, so the person is told; it never fails the send.
 */
function parseSendAttachments(raw: unknown): { attachments: UserAttachmentInput[]; errors: string[] } {
  const attachments: UserAttachmentInput[] = [];
  const errors: string[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (isRecord(item) && item.uploadId !== undefined) {
      const staged = parseStagedAttachmentReference(item);
      if (staged.ok) attachments.push(staged.value); else errors.push(staged.error);
      continue;
    }
    const inline = validateUserAttachments([item]);
    attachments.push(...inline.attachments);
    errors.push(...inline.errors);
  }
  return { attachments, errors };
}

/** Text a clock report may carry into the log: a zone, a locale or a runtime name, on one line. */
const CLOCK_REPORT_TEXT = /^[A-Za-z0-9_+\-/.:,;() ]{1,120}$/;

function parseClockReport(value: Record<string, unknown>): ChatWebviewInboundParse {
  const text = (field: 'zone' | 'locale' | 'runtime'): Parse<string | undefined> => {
    const raw = value[field];
    if (raw === undefined) return { ok: true, value: undefined };
    return typeof raw === 'string' && CLOCK_REPORT_TEXT.test(raw) ? { ok: true, value: raw } : reject(`${field} is not a clock name`);
  };
  const zone = text('zone');
  const locale = text('locale');
  const runtime = text('runtime');
  if (!zone.ok || !locale.ok || !runtime.ok) return firstFailure(zone, locale, runtime);
  const offset = value.offsetMinutes;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || Math.abs(offset) > 24 * 60) {
    return reject('offsetMinutes must be an integer within a day');
  }
  return accept({
    command: 'clockReport', offsetMinutes: offset,
    ...(zone.value ? { zone: zone.value } : {}),
    ...(locale.value ? { locale: locale.value } : {}),
    ...(runtime.value ? { runtime: runtime.value } : {}),
  });
}

function accept(message: ChatWebviewInboundMessage): ChatWebviewInboundParse {
  return { ok: true, message };
}

function reject(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

function firstFailure(...values: Array<Parse<unknown>>): { ok: false; reason: string } {
  return values.find((value): value is { ok: false; reason: string } => !value.ok) ?? reject('message is invalid');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringField(value: unknown, max: number, name: string): Parse<string> {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    ? { ok: true, value }
    : reject(`${name} must be a bounded non-empty string`);
}

/** A send may legitimately carry attachments with an empty text field. */
function textField(value: unknown): Parse<string> {
  return typeof value === 'string' && value.length <= TEXT_MAX
    ? { ok: true, value }
    : reject('text must be a bounded string');
}

function optionalString(value: unknown, max: number, name: string): Parse<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined };
  return typeof value === 'string' && value.length <= max
    ? { ok: true, value }
    : reject(`${name} must be a bounded string`);
}

function requiredMode(value: unknown): Parse<ChatMode> {
  return value === 'plan' || value === 'act' ? { ok: true, value } : reject('mode is invalid');
}

function optionalMode(value: unknown): Parse<ChatMode | undefined> {
  return value === undefined ? { ok: true, value: undefined } : requiredMode(value);
}

function nonNegativeSafeInteger(value: unknown, name: string): Parse<number> {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? { ok: true, value }
    : reject(`${name} must be a non-negative safe integer`);
}

function boundedSafeInteger(value: unknown, max: number, name: string): Parse<number> {
  const parsed = nonNegativeSafeInteger(value, name);
  return parsed.ok && parsed.value <= max ? parsed : reject(`${name} exceeds ${max}`);
}

function optionalNonNegativeSafeInteger(value: unknown, name: string): Parse<number | undefined> {
  return value === undefined ? { ok: true, value: undefined } : nonNegativeSafeInteger(value, name);
}

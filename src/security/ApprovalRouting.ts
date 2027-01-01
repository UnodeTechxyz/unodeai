import type { ApprovalTaskContext } from '../host/ApprovalTaskContext';
import type { CommandApprovalContext, CommandApprovalDecision, CommandApprover, DeleteReviewEvidence, DeleteReviewTargetFacts } from '../backend/ShellCommandGate';
import { approvalReviewFailureMessage, type ReviewStartReason } from '../backend/CodexReview';
import { commandDeleteDoubt } from '../backend/CommandPolicy';
import type { CommandShellIdentity } from '../backend/CommandShell';
import { inspectQuotedWrites, type QuotedWriteInspection } from '../backend/QuotedHeredoc';
import type { PreparedOutwardEffect } from '../backend/OutwardActionPreparation';
import { hostToolRefusalDetail } from '../backend/toolSummary';
import { attemptApprovalReview, hideValues, prepareApprovalReviewPayload, type ApprovalReviewDecision, type ApprovalReviewer } from './ApprovalReview';
import { prepareCommandReviewFiles } from './CommandReviewFiles';
import { setTimeout as delay } from 'node:timers/promises';

export function deleteFolderQueue() {
  const waiting = new Set<AbortSignal>();
  return async (finished: AbortSignal, current: () => boolean) => {
    waiting.add(finished);
    const release = () => waiting.delete(finished);
    finished.addEventListener('abort', release, { once: true });
    while (!finished.aborted && current() && waiting.values().next().value !== finished) await delay(25);
    const ready = !finished.aborted && current();
    if (!ready) release();
    return ready;
  };
}

export interface ApprovalRoute {
  deleteFolder?(key: string): { current(): boolean; remembered(): boolean; remember(): void; wait: ReturnType<typeof deleteFolderQueue> } | undefined;
  taskTemporaryFolder?(): import('../backend/TaskTemporaryFolder').TaskTemporaryFolder | undefined;
  teamFileActivity?: CommandApprover['teamFileActivity'];
  reviewer: ApprovalReviewer;
  taskContext(): ApprovalTaskContext | undefined;
  /** An absent revision from a configured authority means review is unavailable. */
  reviewAuthority?(): object | undefined;
  reviewStartRefusal?(): ReviewStartReason | undefined;
  logReviewStart?(reason: ReviewStartReason): void;
  /** Assignment held for the current task by the host. */
  workBranch?(): { path: string; ref: string } | undefined;
  /** Every open project folder. A delete outside the parent folder of all of them is the person's decision. */
  projectFolders?(): readonly string[];
  previousOutwardActions?(): readonly ObservedOutwardAction[];
  captureOutwardResult?(): (effects: readonly PreparedOutwardEffect[]) => void;
}

export function commandReviewSkip(route: ApprovalRoute, reason: ReviewStartReason, askMode = false): string | undefined {
  route.logReviewStart?.(reason);
  return reason === 'human-only' && askMode ? undefined : approvalReviewFailureMessage(reason);
}

export interface ObservedOutwardAction {
  requestId: string;
  effects: readonly PreparedOutwardEffect[];
}

export interface CommandReviewFacts {
  route: 'codex' | 'claude' | 'api';
  runsOutsideSandbox?: boolean;
  runsInAnotherEnvironment?: true;
  sameCommandFailedInSandbox?: true;
  filesystemWritesMayExtendOutsideProject?: boolean;
  networkDestination?: string;
  writableRoots?: readonly string[];
  verifiedDeleteTargets?: readonly string[];
  userAllowedDirectDeletesInFolder?: string;
  ownTemporaryDeleteTargets?: boolean;
  namedPaths?: readonly string[];
  folderSuggestion?: string;
  outsidePath?: string;
  installScope?: 'outside-project';
  installCheckIncomplete?: true;
  outwardEffects?: CommandApprovalContext['outward'];
  outwardUncertainty?: string;
  assignedBranch?: string;
  unreadable?: boolean;
  deleteReview?: { kind: 'unknown' | 'resolved' | 'script' | 'unbound-script'; fileCount?: number; target?: DeleteReviewTargetFacts;
    files?: Extract<DeleteReviewEvidence, { kind: 'resolved' }>['files'];
    uncommitted?: {
      count: number; countIsMinimum?: true;
      names: readonly { path: string; createdAt: number | 'unknown'; changedAt: number; createdBeforeTask: boolean | 'unknown' }[];
    } };
}

export interface HostCommandReviewPorts {
  route: ApprovalRoute;
  captureCurrent(): () => boolean;
  captureHumanCurrent?(): () => boolean;
  mayReview(): boolean;
  mayUseDeleteReview?(): boolean;
  timeoutMs(): number;
  askMemory?: ApprovalAskMemory;
}

export interface ApprovalAskMemory {
  /** Includes the live authority revision, so an earlier grant cannot return after a mode change or revocation. */
  currentConversation(): string | undefined;
  asking(): boolean;
  remembersPushes?(): boolean;
  decisions: Set<string>;
  /** One in-memory grant shared by all members and routes in the window. */
  packageSession?: Set<'package-network'>;
}

export const PACKAGE_NETWORK_APPROVAL_NOTICE =
  'Your yes also covers later ordinary package installs by all team members until this window is reloaded.';

export function prepareRememberedPush(effects: readonly PreparedOutwardEffect[] | undefined): { key: string; notice: string } | undefined {
  const push = effects?.length === 1 ? effects[0] : undefined;
  if (!push?.ordinaryPushRef) return undefined;
  const branch = push.ordinaryPushRef.replace(/^refs\/heads\//, '');
  return { key: JSON.stringify(['push', push.destination, push.ordinaryPushRef]),
    notice: `Push ${branch} to ${push.destination}? Your yes also covers later ordinary pushes to this branch in this conversation.` };
}

export interface OutsideReadReviewPorts extends Omit<HostCommandReviewPorts, 'mayReview'> {
  backend: CommandReviewFacts['route'];
  mayReviewPath(path: string): boolean;
}

export async function reviewPendingApproval(input: {
  route: ApprovalRoute;
  proposal: unknown;
  facts: Readonly<Record<string, unknown>>;
  agentReason?: string;
  current(): boolean;
  deadline: number;
  signal?: AbortSignal;
  onDiscard?(reason: ReviewStartReason): void;
}): Promise<{ apply(): ApprovalReviewDecision | undefined; current(): boolean } | undefined> {
  const { route, proposal, facts, agentReason, deadline, signal } = input;
  const task = route.taskContext();
  const authority = route.reviewAuthority?.();
  if (!task || route.reviewAuthority && authority === undefined) return undefined;
  const taskMessages = task.taskMessages;
  const current = () => !signal?.aborted && input.current()
    && route.reviewAuthority?.() === authority && route.taskContext() === task && task.taskMessages === taskMessages;
  if (!current()) return undefined;
  const earlierActions = route.previousOutwardActions?.();
  const request = { proposal, facts: earlierActions?.length ? { ...facts, earlierSuccessfulOutwardActions: earlierActions } : facts,
    currentRequestId: task.requestId,
    taskMessages, agentReason, current };
  // Keep a file read whose proposal holds a secret off even an injected transport.
  if (prepareApprovalReviewPayload(request) === undefined) return undefined;
  const decision = await attemptApprovalReview(request, route.reviewer, deadline, signal);
  const liveDecision = () => current() && decision?.current?.() !== false;
  if (!decision || !liveDecision()) {
    if (decision && current()) input.onDiscard?.('connection-changed');
    return undefined;
  }
  let applied = false;
  return { current: liveDecision, apply: () => {
    if (applied || !liveDecision()) return undefined;
    applied = true;
    return task.applyDecision(decision);
  } };
}

export async function reviewPendingCommand(input: Omit<Parameters<typeof reviewPendingApproval>[0], 'proposal' | 'facts'> & {
  command: string;
  cwd?: string;
  facts: CommandReviewFacts;
  written?: QuotedWriteInspection;
  files?: { shell?: CommandShellIdentity; command?: string; cwd?: string;
    projectRoots: readonly string[]; readRoots: readonly string[] };
  captured?: Awaited<ReturnType<typeof prepareCommandReviewFiles>>;
  holdFiles?(current: () => Promise<boolean>): void;
}) {
  const { command, cwd, facts, files, written, captured: held, holdFiles, ...context } = input;
  const proposal = written ?? inspectQuotedWrites(command, files?.shell);
  const fileCommand = written ?? inspectQuotedWrites(files?.command ?? command, files?.shell);
  if (!context.current()) return undefined;
  const task = context.route.taskContext();
  const messages = task?.taskMessages;
  const authority = context.route.reviewAuthority?.();
  const current = () => context.current() && context.route.taskContext() === task
    && task?.taskMessages === messages && context.route.reviewAuthority?.() === authority;
  if (!task || context.route.reviewAuthority && authority === undefined) return undefined;
  const captured = held ?? (files && await prepareCommandReviewFiles(files.command ?? command, files.cwd ?? cwd, files.shell,
    files.projectRoots, files.readRoots, current, fileCommand));
  if (captured?.current) holdFiles?.(captured.current);
  const doubt = commandDeleteDoubt(fileCommand.command);
  return reviewPendingApproval({ ...context, current, proposal: { command: proposal.command, cwd }, facts: {
    ...facts, doubt: doubt ? { ...doubt, nearby: commandDeleteDoubt(hideValues(fileCommand.command))?.nearby ?? 'hidden' } : facts.outwardUncertainty
      ?? (fileCommand.writes.length ? 'The command can use proposed file text.' : 'unknown'),
    fileText: captured?.facts ?? 'unknown',
    // Marked targets carry their own counts.
    targetFileCount: facts.deleteReview && 'fileCount' in facts.deleteReview && facts.deleteReview.fileCount !== undefined ? facts.deleteReview.fileCount
      : captured && captured.facts !== 'unknown' && captured.facts.files.some(file => file.delete) ? undefined : 'unknown',
  } });
}

export async function decideCommandReview(input: Parameters<typeof reviewPendingCommand>[0] & {
  prepare?(): Promise<DeleteReviewEvidence | undefined>;
  mayCallReviewer(): boolean;
  mayAutoAllow?(): boolean;
  humanCurrent?(): boolean;
  skipReason?: ReviewStartReason;
  askMode?: boolean;
  liveProposal?(): { command: unknown; cwd: unknown };
}): Promise<{
  summary?: string;
  reason?: string;
  advice?: string;
  allow?: { current: () => boolean; effectCurrent?: () => Promise<boolean> };
  effectCurrent?: () => Promise<boolean>;
  knownEffect?: boolean;
}> {
  const task = input.route.taskContext();
  const messages = task?.taskMessages;
  const authority = input.route.reviewAuthority?.();
  const current = () => {
    const proposal = input.liveProposal?.();
    return input.current() && input.route.taskContext() === task && task?.taskMessages === messages
      && (!proposal || (proposal.command === input.command && proposal.cwd === input.cwd));
  };
  const humanCurrent = input.humanCurrent ?? input.current;
  const skipped = (reason: ReviewStartReason) => ({ reason: commandReviewSkip(input.route, reason, input.askMode) });
  if (!humanCurrent()) return skipped('request-changed');
  const evidence = await input.prepare?.();
  if (!humanCurrent()) return skipped('request-changed');
  const files = input.files;
  const proposal = input.written ?? inspectQuotedWrites(input.command, files?.shell);
  const inspectedFiles = input.written ?? (files?.command === undefined ? proposal : inspectQuotedWrites(files.command, files.shell));
  const captured = files && await prepareCommandReviewFiles(files.command ?? input.command,
    files.cwd ?? input.cwd, files.shell, files.projectRoots, files.readRoots, humanCurrent, inspectedFiles) || undefined;
  const effect = evidence?.current;
  const fileCheck = captured?.current;
  const fallback = { summary: evidence?.summary, knownEffect: !!(effect || fileCheck),
    effectCurrent: fileCheck && effect ? async () => await fileCheck() && await effect() : fileCheck ?? effect };
  const mayAutoAllow = () => input.mayAutoAllow?.() !== false;
  const allow = (current: () => boolean) => ({ ...fallback, allow: {
    current: () => current() && mayAutoAllow(),
    effectCurrent: fallback.effectCurrent,
  } });
  if (evidence?.kind === 'text-write' || evidence?.kind === 'task-folder-delete') return current() && mayAutoAllow() ? allow(current)
    : { ...fallback, ...skipped(input.skipReason ?? input.route.reviewStartRefusal?.() ?? 'human-only') };
  if (!input.mayCallReviewer()) return { ...fallback, ...skipped(input.skipReason ?? input.route.reviewStartRefusal?.() ?? 'human-only') };
  const uncommitted = evidence?.kind === 'resolved' ? evidence.uncommitted : undefined;
  const taskStart = messages?.reduce((oldest, message) =>
    message.requestId === task?.requestId ? Math.min(oldest, message.at) : oldest, Infinity) ?? Infinity;
  const deleteReview: CommandReviewFacts['deleteReview'] = {
    kind: evidence?.kind ?? 'unknown', ...((evidence && 'target' in evidence && evidence.target)
      ? { target: evidence.target, fileCount: evidence.target.fileCount } : {}),
    ...(evidence?.kind === 'resolved' && evidence.files ? { fileCount: evidence.files.length, files: evidence.files } : {}),
    ...(uncommitted ? { uncommitted: { ...uncommitted, names: uncommitted.names.map(file => ({
      ...file, createdBeforeTask: Number.isFinite(taskStart) && file.createdAt !== 'unknown' ? file.createdAt < taskStart : 'unknown',
    })) } } : {}),
    ...(evidence?.kind === 'unknown' && (evidence.observation || evidence.programBeforeDelete || evidence.unreadDelete)
      ? { observation: evidence.observation ?? evidence.summary } : {}),
  };
  let discarded: ReviewStartReason | undefined;
  const result = await reviewPendingCommand({ ...input, current: () => current() && input.mayCallReviewer(),
    onDiscard: reason => { discarded = reason; },
    facts: evidence ? { ...input.facts, deleteReview } : input.facts, captured });
  const decision = result?.apply();
  if (!decision || !result) return { ...fallback, ...skipped(discarded ?? input.route.reviewStartRefusal?.()
    ?? (input.route.reviewAuthority?.() !== authority ? 'connection-changed' : current() ? 'unavailable' : 'request-changed')) };
  if (decision.decision === 'return-to-agent') return { ...fallback, advice: decision.advice };
  if (decision.decision === 'ask') return { ...fallback, reason: decision.reason };
  if (mayAutoAllow()) return allow(result.current);
  return { ...fallback, reason: input.askMode ? undefined : approvalReviewFailureMessage('human-only') };
}

/** Shared host runner adapter, also used by the Claude Bash permission gate. */
export function commandApprovalWithReview(ports: HostCommandReviewPorts & {
  backend: CommandReviewFacts['route'];
  human: CommandApprover;
}): CommandApprover {
  const approve: CommandApprover = async (command, context) => {
    const proof = context.deleteFolder;
    const folder = proof && !context.approvalChanged && ports.route.deleteFolder?.(proof.key);
    const human = (reason?: string, conversationApproval?: string, packageSessionApproval?: string, deleteSummary?: string) => ports.human(command, {
      ...context,
      deleteFolder: folder && folder.current() ? proof : undefined,
      ...(reason && (context.dangerous || context.outward !== undefined) ? { reviewReason: reason }
        : reason ? { warning: [reason, context.warning].filter(Boolean).join('\n\n') } : {}),
      ...(deleteSummary ? { deleteSummary } : {}),
      ...(conversationApproval ? { conversationApproval } : {}),
      ...(packageSessionApproval ? { packageSessionApproval } : {}),
    });
    const live = ports.captureCurrent();
    const liveHuman = ports.captureHumanCurrent?.() ?? live;
    const task = ports.route.taskContext();
    const humanCurrent = () => liveHuman() && ports.route.taskContext() === task;
    if (!humanCurrent() || context.signal?.aborted) return { allow: false, withdrawn: true };
    const currentMemory = () => humanCurrent() && !context.signal?.aborted;
    const folderCurrent = () => !!folder && folder.current() && currentMemory();
    const reuseFolder = async (effect?: () => Promise<boolean>): Promise<CommandApprovalDecision | undefined> =>
      proof && folder && folder.remembered() && folderCurrent() && await proof.current() && folderCurrent()
        ? { allow: true, humanApproval: true, approvalCurrent: folderCurrent,
          deleteEffectCurrent: effect ? async () => await effect() && await proof.current() : proof.current } : undefined;
    const reused = folder && await reuseFolder();
    if (reused) return reused;
    const current = () => live() && ports.mayReview() && !context.signal?.aborted;
    const scope = context.reviewScope;
    const files = scope && { shell: context.shell, cwd: scope.executionCwd, projectRoots: scope.projectRoots ?? [],
      readRoots: scope.readRoots ?? [] };
    const canUseDeleteReview = () => live() && humanCurrent() && !context.signal?.aborted
      && (context.ownTemporaryDeleteTargets && !!ports.route.taskTemporaryFolder?.()
        || (ports.mayUseDeleteReview?.() ?? ports.mayReview()));
    const written = inspectQuotedWrites(command, context.shell);
    const humanReason = context.hostRequiresHuman ? 'human-only' : undefined;
    const memory = ports.askMemory;
    const conversation = memory?.currentConversation();
    const lane = ports.route.workBranch?.();
    const push = !context.outwardUnknownReason ? prepareRememberedPush(context.outward) : undefined;
    const pushCurrent = () => currentMemory() && !!conversation
      && (memory?.remembersPushes?.() ?? memory?.asking()) === true && memory?.currentConversation() === conversation;
    const packageCurrent = () => currentMemory() && memory?.asking() === true;
    const remember = (save: () => void) => context.stageApproval ? context.stageApproval(save) : save();
    const direct = async (reason?: string, pushNotice?: string, packageNotice?: string, summary?: string) => {
      const answer = await human(reason, pushNotice, packageNotice, summary);
      return answer.allow && !answer.withdrawn
        ? { ...answer, ...(answer.noteOrigin !== 'host' ? { humanApproval: true as const } : {}),
          approvalCurrent: () => humanCurrent() && answer.approvalCurrent?.() !== false,
          approvalChangeReason: () => ports.route.taskContext() !== task
            ? hostToolRefusalDetail('Command not run: the task changed while you were deciding. Ask again for the current task.')
            : !liveHuman() ? hostToolRefusalDetail('Command not run: the request or its permissions changed while you were deciding.') : undefined }
        : answer;
    };
    let ask = direct;
    if (!context.approvalChanged && !humanReason && memory && push && pushCurrent()) {
      const key = JSON.stringify([conversation, push.key]);
      if (memory.decisions.has(key)) return { allow: true, approvalCurrent: pushCurrent };
      ask = async (reason, _pushNotice, _packageNotice, summary) => {
        const notice = pushCurrent() ? push.notice : undefined;
        const answer = await direct(reason, notice, undefined, summary);
        if (notice && answer.allow && !answer.withdrawn && answer.noteOrigin !== 'host') {
          remember(() => { if (pushCurrent()) memory.decisions.add(key); });
        }
        return answer;
      };
      if (memory.asking()) return ask(commandReviewSkip(ports.route, 'human-only', true));
    } else if (!context.approvalChanged && !humanReason && memory?.packageSession && context.conversationDecision === 'package-network' && packageCurrent()) {
      if (memory.packageSession.has('package-network')) return { allow: true, approvalCurrent: packageCurrent };
      const answer = await direct(commandReviewSkip(ports.route, 'human-only', true), undefined, PACKAGE_NETWORK_APPROVAL_NOTICE);
      if (answer.allow && answer.nativeOnce && !answer.withdrawn && answer.noteOrigin !== 'host') {
        remember(() => { if (packageCurrent()) memory.packageSession?.add('package-network'); });
      }
      return answer;
    }
    const hostShell = scope && context.shell.source !== 'native-provider-tool' ? true : undefined;
    const reviewed = await decideCommandReview({ route: ports.route, command, cwd: context.cwd, files, written,
      prepare: canUseDeleteReview() ? context.prepareDeleteReview : undefined,
      mayCallReviewer: () => !context.approvalChanged && !humanReason && current(),
      mayAutoAllow: () => !context.approvalChanged && !humanReason,
      skipReason: humanReason,
      askMode: context.askMode || memory?.asking(),
      facts: { route: ports.backend, runsOutsideSandbox: hostShell, filesystemWritesMayExtendOutsideProject: hostShell,
        writableRoots: scope?.writeRoots, verifiedDeleteTargets: scope?.verifiedTargets,
        ownTemporaryDeleteTargets: context.ownTemporaryDeleteTargets,
        outsidePath: context.outsidePath,
        installScope: context.installNote && context.installCheck !== 'incomplete' ? 'outside-project' : undefined,
        installCheckIncomplete: context.installCheck ? true : undefined,
        outwardEffects: context.outward, outwardUncertainty: context.outwardUnknownReason, assignedBranch: lane?.ref, unreadable: context.unreadable },
      agentReason: scope?.reason, current: context.prepareDeleteReview ? canUseDeleteReview : current, humanCurrent,
      deadline: context.reviewDeadline ?? Date.now() + ports.timeoutMs(), signal: context.signal });
    if (!humanCurrent() || context.signal?.aborted) return { allow: false, withdrawn: true };
    if (reviewed.allow) return { allow: true, approvalCurrent: reviewed.allow.current, deleteEffectCurrent: reviewed.allow.effectCurrent };
    if (reviewed.advice) return { allow: false, reviewerAdvice: reviewed.advice };
    if (folder && context.approvalFinished) {
      if (!await folder.wait(context.approvalFinished, () => folderCurrent() && !context.approvalExpiry?.aborted)) {
        return { allow: false, noteOrigin: 'host', note: context.approvalExpiry?.aborted
          ? 'Command not run: the approval request expired before its window opened.'
          : 'Command not run: the request or its permissions changed while waiting for approval.' };
      }
      const reusedWhileWaiting = await reuseFolder(reviewed.effectCurrent);
      if (reusedWhileWaiting) return reusedWhileWaiting;
    }
    context.nativeReissue?.holdEffect(reviewed.effectCurrent);
    const answer = await ask(context.approvalChanged ?? reviewed.reason, undefined, undefined, reviewed.summary);
    if (answer.allow && proof && folder) {
      if (!folderCurrent()) return context.signal?.aborted ? { allow: false, withdrawn: true }
        : { allow: false, noteOrigin: 'host', note: 'Command not run: the request or its permissions changed while you were deciding.' };
      if (answer.rememberDeleteFolder) remember(() => { if (folderCurrent()) folder.remember(); });
      return { ...answer, approvalCurrent: () => folderCurrent() && answer.approvalCurrent?.() !== false,
        deleteEffectCurrent: async () => (!reviewed.effectCurrent || await reviewed.effectCurrent()) && await proof.current() };
    }
    return answer.allow ? { ...answer, deleteEffectCurrent: reviewed.effectCurrent, knownEffect: reviewed.knownEffect } : answer;
  };
  const mayUseDeleteReview = () => ports.mayUseDeleteReview?.() ?? ports.mayReview();
  approve.canVerifyTextWrite = mayUseDeleteReview;
  approve.canReviewUncommittedDelete = () => ports.backend !== 'codex' && mayUseDeleteReview();
  approve.teamFileActivity = ports.route.teamFileActivity;
  approve.projectFolders = ports.route.projectFolders;
  if (ports.backend !== 'codex') approve.taskTemporaryFolder = ports.route.taskTemporaryFolder;
  approve.reviewWindow = () => {
    const task = ports.route.taskContext(), messages = task?.taskMessages, live = ports.captureCurrent();
    const human = ports.captureHumanCurrent?.() ?? live;
    let deadline: number | undefined;
    return { deadline: () => deadline ??= Date.now() + ports.timeoutMs(),
      current: () => live() && human() && ports.route.taskContext() === task && task?.taskMessages === messages };
  };
  return approve;
}

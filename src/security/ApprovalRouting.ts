import type { ApprovalTaskContext } from '../host/ApprovalTaskContext';
import type { CommandApprovalContext, CommandApprover } from '../backend/ShellCommandGate';
import { commandNamesCliHome } from '../backend/CodexReview';
import type { PreparedOutwardEffect } from '../backend/OutwardActionPreparation';
import { attemptApprovalReview, hasReviewSecret, prepareApprovalReviewPayload, type ApprovalReviewDecision, type ApprovalReviewer } from './ApprovalReview';

export interface ApprovalRoute {
  reviewer: ApprovalReviewer;
  taskContext(): ApprovalTaskContext | undefined;
  /** An absent revision from a configured authority means review is unavailable. */
  reviewAuthority?(): object | undefined;
  /** Assignment held for the current task by the host. */
  workBranch?(): { path: string; ref: string } | undefined;
  /** Existing host-only decisions for a recognized protected effect. */
  requiresHuman?(command: string, cwd: string | undefined): boolean;
  previousOutwardActions?(): readonly ObservedOutwardAction[];
  captureOutwardResult?(): (effects: readonly PreparedOutwardEffect[]) => void;
}

export interface ObservedOutwardAction {
  requestId: string;
  effects: readonly PreparedOutwardEffect[];
}

export interface CommandReviewFacts {
  route: 'codex' | 'claude' | 'api';
  runsOutsideSandbox?: boolean;
  sameCommandFailedInSandbox?: true;
  filesystemWritesMayExtendOutsideProject?: boolean;
  networkDestination?: string;
  writableRoots?: readonly string[];
  verifiedDeleteTargets?: readonly string[];
  namedPaths?: readonly string[];
  folderSuggestion?: string;
  outsidePath?: string;
  installScope?: 'outside-project';
  outwardEffects?: CommandApprovalContext['outward'];
  outwardUncertainty?: string;
  assignedBranch?: string;
  unreadable?: boolean;
}

export interface HostCommandReviewPorts {
  route: ApprovalRoute;
  captureCurrent(): () => boolean;
  captureHumanCurrent?(): () => boolean;
  mayReview(): boolean;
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
  // Keep detected proposal secrets off even an injected transport.
  if (prepareApprovalReviewPayload(request) === undefined) return undefined;
  const decision = await attemptApprovalReview(request, route.reviewer, deadline, signal);
  const liveDecision = () => current() && decision?.current?.() !== false;
  if (!decision || !liveDecision()) return undefined;
  let applied = false;
  return { current: liveDecision, apply: () => {
    if (applied || !liveDecision()) return undefined;
    applied = true;
    return task.applyDecision(decision);
  } };
}

export function reviewPendingCommand(input: Omit<Parameters<typeof reviewPendingApproval>[0], 'proposal' | 'facts'> & {
  command: string;
  cwd?: string;
  facts: CommandReviewFacts;
}): ReturnType<typeof reviewPendingApproval> {
  const { command, cwd, facts, ...context } = input;
  return reviewPendingApproval({ ...context, proposal: { command, cwd }, facts: { ...facts } });
}

/** Shared host runner adapter, also used by the Claude Bash permission gate. */
export function commandApprovalWithReview(ports: HostCommandReviewPorts & {
  backend: CommandReviewFacts['route'];
  human: CommandApprover;
}): CommandApprover {
  return async (command, context) => {
    const human = (reason?: string, conversationApproval?: string, packageSessionApproval?: string) => ports.human(command, {
      ...context,
      ...(reason ? { warning: [reason, context.warning].filter(Boolean).join('\n\n') } : {}),
      ...(conversationApproval ? { conversationApproval } : {}),
      ...(packageSessionApproval ? { packageSessionApproval } : {}),
    });
    const live = ports.captureCurrent();
    const humanCurrent = ports.captureHumanCurrent?.() ?? live;
    if (!humanCurrent() || context.signal?.aborted) return { allow: false, withdrawn: true };
    const humanOnly = () => ports.route.requiresHuman?.(command, context.cwd) === true;
    const current = () => live() && ports.mayReview() && !context.signal?.aborted && !humanOnly();
    if (context.dangerous || context.userConfigured || commandReviewNeedsLocalDecision(command, context.cwd) || humanOnly()) return human();
    const memory = ports.askMemory;
    const conversation = memory?.currentConversation();
    const lane = ports.route.workBranch?.();
    const push = !context.outwardUnknownReason ? prepareRememberedPush(context.outward) : undefined;
    const currentMemory = () => humanCurrent() && !context.signal?.aborted && !humanOnly();
    const pushCurrent = () => currentMemory() && !!conversation
      && (memory?.remembersPushes?.() ?? memory?.asking()) === true && memory?.currentConversation() === conversation;
    const packageCurrent = () => currentMemory() && memory?.asking() === true;
    const remember = (save: () => void) => context.stageApproval ? context.stageApproval(save) : save();
    const direct = async (reason?: string, pushNotice?: string, packageNotice?: string) => {
      const answer = await human(reason, pushNotice, packageNotice);
      return answer.allow && !answer.withdrawn
        ? { ...answer, approvalCurrent: () => humanCurrent() && answer.approvalCurrent?.() !== false }
        : answer;
    };
    let ask = human;
    if (memory && push && pushCurrent()) {
      const key = JSON.stringify([conversation, push.key]);
      if (memory.decisions.has(key)) return { allow: true, approvalCurrent: pushCurrent };
      ask = async reason => {
        const notice = pushCurrent() ? push.notice : undefined;
        const answer = await direct(reason, notice);
        if (notice && answer.allow && !answer.withdrawn && answer.noteOrigin !== 'host') {
          remember(() => { if (pushCurrent()) memory.decisions.add(key); });
        }
        return answer;
      };
      if (memory.asking()) return ask();
    } else if (memory?.packageSession && context.conversationDecision === 'package-network' && packageCurrent()) {
      if (memory.packageSession.has('package-network')) return { allow: true, approvalCurrent: packageCurrent };
      const answer = await direct(undefined, undefined, PACKAGE_NETWORK_APPROVAL_NOTICE);
      if (answer.allow && answer.nativeOnce && !answer.withdrawn && answer.noteOrigin !== 'host') {
        remember(() => { if (packageCurrent()) memory.packageSession?.add('package-network'); });
      }
      return answer;
    }
    if (!current()) return ask();
    const scope = context.reviewScope;
    const hostShell = scope && context.shell.source !== 'native-provider-tool' ? true : undefined;
    const result = await reviewPendingCommand({ route: ports.route, command, cwd: context.cwd,
      facts: { route: ports.backend, runsOutsideSandbox: hostShell, filesystemWritesMayExtendOutsideProject: hostShell,
        writableRoots: scope?.writeRoots, verifiedDeleteTargets: scope?.verifiedTargets,
        outsidePath: context.outsidePath, installScope: context.installNote ? 'outside-project' : undefined,
        outwardEffects: context.outward, outwardUncertainty: context.outwardUnknownReason, assignedBranch: lane?.ref, unreadable: context.unreadable },
      agentReason: scope?.reason, current, deadline: Date.now() + ports.timeoutMs(), signal: context.signal });
    if (!humanCurrent() || context.signal?.aborted) return { allow: false, withdrawn: true };
    if (!result) return ask();
    const decision = result.apply();
    if (!decision) return ask();
    if (decision.decision === 'allow') return { allow: true, approvalCurrent: result.current };
    if (decision.decision === 'return-to-agent') return { allow: false, reviewerAdvice: decision.advice };
    return ask(decision.reason);
  };
}

export function commandReviewNeedsLocalDecision(command: string, cwd?: string): boolean {
  return hasReviewSecret(command) || commandNamesCliHome(command, cwd ?? process.cwd());
}

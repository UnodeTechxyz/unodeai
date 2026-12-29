import type { ApprovalReviewDecision, ApprovalTaskMessage } from '../security/ApprovalReview';
import type { Message } from '../types';

export interface ApprovalTaskContext {
  readonly requestId: string;
  readonly taskMessages: readonly ApprovalTaskMessage[];
  applyDecision(decision: ApprovalReviewDecision): ApprovalReviewDecision;
}

export interface ApprovalConversation {
  readonly id: string;
  readonly messages: ApprovalTaskMessage[];
}

interface UserWording {
  text: string;
  at: number;
}

interface TaskBinding {
  task: TaskContext;
  conversationId: string;
}

// Publication and task binding are host-owned. The bus payload can contain expanded input and is never read here.
const wording = new WeakMap<Message, UserWording>();
const tasksByMessage = new WeakMap<Message, Map<string, TaskBinding>>();
const resubmittedContext = new WeakMap<Message, {
  conversationId: string;
  requestId: string;
  messages: readonly ApprovalTaskMessage[];
}>();

export function captureApprovalWording(message: Message, text: string, at = Date.parse(message.timestamp)): void {
  if (text.trim()) wording.set(message, { text, at });
}

export function hasApprovalWording(message: Message): boolean {
  return wording.has(message);
}

/** The original text, before the host expanded mentions or attached context. */
export function originalMessageWording(message: Message): string | undefined {
  return wording.get(message)?.text;
}

export function carryResubmittedApprovalWording(original: Message, resubmitted: Message): void {
  const binding = tasksByMessage.get(original)?.get(resubmitted.to);
  if (binding) {
    resubmittedContext.set(resubmitted, { conversationId: binding.conversationId, requestId: binding.task.requestId, messages: binding.task.taskMessages });
  }
  const captured = wording.get(original);
  if (captured) wording.set(resubmitted, captured);
}

export function bindApprovalTaskMessage(
  message: Message, sessionId: string, requestId: string, conversation: ApprovalConversation, previous?: TaskContext,
): TaskContext | undefined {
  const tasks = tasksByMessage.get(message) ?? new Map<string, TaskBinding>();
  const held = tasks.get(sessionId);
  if (held) return held.task;
  const resubmitted = resubmittedContext.get(message);
  const prior = resubmitted?.conversationId === conversation.id ? resubmitted.messages.map(entry =>
    entry.requestId === resubmitted.requestId ? Object.freeze({ ...entry, requestId }) : entry) : undefined;
  const captured = wording.get(message);
  const task = previous ?? (prior || captured ? new TaskContext(requestId, prior ?? conversation.messages) : undefined);
  if (!task) return undefined;
  if (captured && !prior && !conversation.messages.some(entry => entry.requestId === task.requestId
    && entry.at === captured.at && entry.text === captured.text)) {
    const correction = (message.payload.metadata as { steer?: boolean } | undefined)?.steer === true;
    const entry = Object.freeze({ requestId: task.requestId, ...captured, ...(correction ? { correction: true as const } : {}) });
    task.add(entry);
    conversation.messages.push(entry);
  }
  tasks.set(sessionId, { task, conversationId: conversation.id });
  tasksByMessage.set(message, tasks);
  return task;
}

export class TaskContext implements ApprovalTaskContext {
  private messages: readonly ApprovalTaskMessage[];
  private refusals = 0;

  constructor(readonly requestId: string, messages: readonly ApprovalTaskMessage[] = []) {
    this.messages = messages;
  }

  get taskMessages(): readonly ApprovalTaskMessage[] {
    return this.messages;
  }

  add(message: ApprovalTaskMessage): void {
    this.messages = Object.freeze([...this.messages, Object.freeze(message)].sort((a, b) => a.at - b.at));
  }

  applyDecision(decision: ApprovalReviewDecision): ApprovalReviewDecision {
    if (decision.decision !== 'return-to-agent') {
      this.refusals = 0;
      return decision;
    }
    if (++this.refusals < 3) return decision;
    this.refusals = 0;
    return { decision: 'ask', reason: decision.advice };
  }
}

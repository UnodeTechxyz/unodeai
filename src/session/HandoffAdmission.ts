import type { HistoryStore } from '../history/HistoryStore';
import type { HandoffIdentity } from '../history/HandoffRecords';
import type { ConversationIdentity } from '../backend/AgentBackend';
import { hasTypedSendOrigin } from '../bus/MessageBus';
import type { Message } from '../types';
import { handoffNeedsChoice } from './HandoffIdentity';
import { handoffDigest } from '../history/HandoffRecords';

export type HandoffState = ReturnType<HistoryStore['handoffState']>;
export type HandoffGate =
  | { kind: 'ordinary' }
  | { kind: 'handoff'; intentId: string }
  | { kind: 'held'; reason: string; awaitingChoice?: true };

/** This is narrower than a request that starts a new usage unit. */
export function isNewHumanHandoffSend(message: Message): boolean {
  const meta = message.payload.metadata;
  return hasTypedSendOrigin(message) && message.from === 'user' && message.to !== '*' && message.type === 'ask.question'
    && !message.correlationId && !message.payload.taskAttempt
    && !meta?.steer && !meta?.autoWake && !meta?.taskContinuation
    && !meta?.handoffRetry && !meta?.workflowDispatch && !meta?.workflowId && !meta?.workflowDispatchId
    && !meta?.reviewContinuation;
}

/** Only preliminary admission of an already configured approval may proceed while the store
 * is reading a newly observed prefix. The subsequent Start, review or claim must refresh and
 * use the strict state; a lasting gap or repair never qualifies. */
export function handoffPreflightState(state: HandoffState | undefined): HandoffState | undefined {
  return state?.readbackPending && state.current?.configured && state.current.state === 'approved'
    ? { ...state, repair: false } : state;
}

const hold = (reason: string): HandoffGate => ({ kind: 'held', reason });
const ordinary: HandoffGate = { kind: 'ordinary' };

/** The synchronous gate never opens a store or enters its write lane. */
export function handoffGate(state: HandoffState | undefined, actual: HandoffIdentity | undefined,
  conversation: ConversationIdentity | undefined, message?: Message): HandoffGate {
  if (!state) return ordinary;
  if (state.repair && (state.foldRepair || (state.current && !['consumed', 'fresh', 'cleared'].includes(state.current.state)) || state.blockingClaims.length)) return hold('Conversation handoff needs repair before work can start. Retry when task history is available, or use New Model Conversation (keep chat).');
  if (state.blockingClaims.length) {
    return hold('A previous conversation handoff may have been sent. Wait for the earlier request to settle, or close its original window and review again.');
  }
  const intent = state.current;
  if (state.fence && (!conversation || conversation.conversation !== state.boundConversation)) {
    return hold(state.fence.reason === 'remove' ? 'The earlier member with this ID was removed. Use New Model Conversation (keep chat) before continuing.' : 'The selected conversation was reset in another window. Use New Model Conversation (keep chat) before continuing.');
  }
  if (state.fence && (!actual || !conversation || handoffNeedsChoice(conversation.identity, actual))) {
    return hold('The selected conversation destination changed. Resolve the handoff before continuing.');
  }
  if (!intent) return ordinary;
  if (intent.state === 'cleared' && (intent.clearReason === 'reset' || intent.clearReason === 'remove' || intent.clearReason === 'replace')) {
    return hold('The previous conversation was discarded. Use New Model Conversation (keep chat) before continuing.');
  }
  if (intent.state === 'cleared' && intent.clearReason === 'cancelled-edit' && actual
    && handoffDigest(JSON.stringify([actual.backend, actual.connectionId, actual.destination, actual.account])) === intent.require.configBefore) return ordinary;
  if (!intent.configured || intent.state === 'choice-required' || intent.state === 'cleared') {
    return { kind: 'held', reason: 'Choose Send earlier conversation or Start fresh before work can start.', awaitingChoice: true };
  }
  if (!actual || handoffNeedsChoice(intent.require.target.identity, actual)
    || (conversation && (conversation.conversation !== intent.require.target.conversation
      || handoffNeedsChoice(intent.require.target.identity, conversation.identity)))) {
    return hold('The selected conversation destination changed. Resolve the handoff before continuing.');
  }
  if (intent.state === 'attempted' || intent.state === 'uncertain') {
    return hold('A previous conversation handoff may have been sent. Wait for the earlier request to settle, or close its original window and review again.');
  }
  if (intent.state === 'approved') {
    if (!state.sourceCurrent || intent.preview === undefined) {
      return hold('The prior conversation changed. Review it again before continuing.');
    }
    if (message && isNewHumanHandoffSend(message)) return { kind: 'handoff', intentId: intent.require.intentId };
  }
  return ordinary;
}

import { expect, vi } from 'vitest';
import { type AgentBackend, type BackendEvent, type BackendEventHandler,
  type ConversationSnapshot, type TurnAttachments } from '../../backend/AgentBackend';
import { RunLedger } from '../../observability/RunLedger';
import { MessageBus } from '../../bus/MessageBus';
import { captureApprovalWording } from '../../host/ApprovalTaskContext';
import type { AgentConfig, Message } from '../../types';
import { SessionManager, type SessionManagerDeps } from '../SessionManager';
import { createTurnContextManifest } from '../TurnContextManifest';
import { classifyTurnInterruption, processExitInterruption } from '../../backend/TurnInterruption';

export type Agent = 'pm' | 'dev';
export type Packet = { items: string[]; text: string; input?: TurnAttachments; request?: string; thread?: string; members?: readonly string[] };
export const agents = ['pm', 'dev'] as const;
const native = { sessionId: '11111111-1111-4111-8111-111111111111', confirmedModel: 'm1' };
export const marker = (id: string) => `[[${id}]]`;
const itemsIn = (text: string) => [...text.matchAll(/\[\[([\w.-]+)\]\]/g)].map(match => match[1]);
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const fresh = (id: Agent, backend: AgentConfig['backend']): AgentConfig => ({
  id, name: id, role: id === 'pm' ? 'pm' : 'developer', backend, model: 'm1', autoRestart: false,
  skill: '', systemPrompt: '', autoApprove: false, allowedTools: [],
  provider: { providerId: backend === 'claude' ? 'anthropic' : backend === 'codex' ? 'codex' : 'unode', apiKeySecretName: 'fixture' },
});

export class Process implements AgentBackend {
  readonly reportsTurnInputDelivery = true;
  readonly pid = undefined;
  alive = false;
  readyOnStart = true;
  holdReceipts = false;
  resumePending = false;
  steer = false;
  model = 'm1';
  inTurn = false;
  stopGate?: Promise<boolean>;
  handler?: BackendEventHandler;
  packets: Packet[] = [];
  startGate?: ReturnType<typeof deferred<'ready' | 'failed' | 'ended'>>;
  ready = false;
  holdReceipt?: (packet: Packet) => boolean;
  onStart?: () => void;
  constructor(readonly agentId: Agent, readonly launch: number, readonly snapshotKind: AgentConfig['backend'],
    private readonly sent: (packet: Packet) => void) {}
  onEvent(handler: BackendEventHandler) { this.handler = handler; return () => { this.handler = undefined; }; }
  emit(event: BackendEvent) { this.handler?.(event); }
  async start() {
    this.alive = true;
    this.onStart?.();
    const outcome = await this.startGate?.promise;
    if (outcome === 'failed') {
      this.alive = false;
      throw new Error('Fixture launch refused');
    }
    if (this.alive && (outcome === 'ready' || this.readyOnStart)) {
      this.ready = true;
      this.emit({ kind: 'ready' });
    }
  }
  async stop() { const stopped = await (this.stopGate ?? true); this.alive = false; this.inTurn = false; this.startGate?.resolve('ended'); return { stopped }; }
  isAlive() { return this.alive; }
  snapshot(): ConversationSnapshot | undefined {
    return this.snapshotKind === 'claude' ? { version: 3, backend: 'claude', messages: [], claudeNative: native } : undefined;
  }
  restore() { return true; }
  setModel(model: string) { this.model = model; }
  needsNativeRetune() { return this.snapshotKind === 'claude' && this.model !== 'm1'; }
  nativeResumePending() { return this.resumePending; }
  interject(text: string) {
    if (this.steer) this.sent({ text, items: itemsIn(text) });
    return this.steer;
  }
  sendUserTurn(text: string, input?: TurnAttachments) {
    const packet = { text, items: itemsIn(text), input };
    this.packets.push(packet);
    this.inTurn = true;
    this.sent(packet);
    if (!this.holdReceipts && !this.holdReceipt?.(packet)) this.receipt(packet);
  }
  receipt(packet = this.packets.at(-1)) {
    if (packet?.input) this.emit({ kind: 'turn_input_delivered', input: packet.input, userAttachments: [] });
  }
  done() {
    expect(this.inTurn, 'cannot complete a turn the transport did not receive').toBe(true);
    this.inTurn = false;
    this.emit({ kind: 'turn_complete', result: { text: 'Done.', isError: false, responseOutcome: { kind: 'reply' } } });
  }
  exit(confirmed: boolean, ordered = false) {
    const inTurn = this.inTurn;
    this.alive = false;
    this.inTurn = false;
    if (ordered && this.ready && this.snapshotKind === 'codex') {
      const message = 'Fixture Codex process exited';
      this.emit({ kind: 'error', message });
      if (inTurn) this.emit({ kind: 'turn_complete', result: {
        text: message, isError: true, responseOutcome: { kind: 'error' },
        interruption: classifyTurnInterruption(processExitInterruption(new Error(message)), {
          phase: 'native-turn', retry: 'native-unknown',
        }),
      } });
    }
    this.startGate?.resolve('ended');
    this.emit({ kind: 'exit', code: 2, treeSeenStopped: confirmed || undefined });
  }
}

// Read-only observations of the pinned accounting ledger. These are not used to drive the event order.
type SlotView = {
  taskTokens: { current: Map<Agent, string>; open: Map<string, { active: number }> };
};

export function fixture(kind: AgentConfig['backend'] = 'openai-compat', deps: Partial<SessionManagerDeps> = {},
  teammateKind: AgentConfig['backend'] = 'openai-compat') {
  const bus = new MessageBus();
  const launches = { pm: [] as Process[], dev: [] as Process[] };
  const sends = { pm: [] as Packet[], dev: [] as Packet[] };
  const notices: string[] = [];
  const log: string[] = [];
  const offered = new Map<string, Message>();
  const consumed: string[] = [];
  const receipts: { agent: string; thread?: string }[] = [];
  const options: {
    deny: boolean; preReady: boolean; nativeResume: boolean; configure?: (process: Process) => void;
  } = { deny: false, preReady: false, nativeResume: false };
  const snapshots = new Map<string, ConversationSnapshot>();
  const manager = new SessionManager(2, bus, {
    resolveEnv: async () => ({}),
    getTurnContextBundle: () => ({ projectContext: '', contextManifest: createTurnContextManifest([]) }),
    workspaceAvailable: cfg => cfg?.id !== 'pm' || !options.deny,
    loadSnapshot: id => snapshots.get(id),
    saveSnapshot: (id, snapshot) => { snapshots.set(id, structuredClone(snapshot)); },
    createBackend(cfg) {
      const id = cfg.id as Agent;
      const launch = launches[id].length + 1;
      const process = new Process(id, launch, cfg.backend, packet => {
        packet.request = manager.currentRequestId(id);
        packet.thread = manager.currentTurnCorrelationId(id);
        const origin = manager['deliveries'].origin(id);
        if (origin) packet.members = manager['deliveries'].row(id, origin)?.details?.pmPacket?.ordinary?.map(member => member.id);
        sends[id].push(packet);
        log.push(`${id}/${launch} sent ${packet.items.join(',') || '(host continuation)'}`);
      });
      process.readyOnStart = !options.preReady;
      process.resumePending = options.nativeResume;
      options.configure?.(process);
      launches[id].push(process);
      log.push(`${id}/${launch} created`);
      return process;
    },
    ...deps,
  });
  const illegalTransitions: string[] = [];
  const records = manager['deliveries'];
  const reportIllegal = (message: string) => { illegalTransitions.push(message); };
  Object.defineProperty(records, 'illegal', { value: reportIllegal });
  const transition = records.transition.bind(records);
  records.transition = (id, event) => {
    // The ledger silently declines stale work identities. A state change still needs a live owner.
    if (event.kind === 'work-state' && !records.workState(id, event.work)) {
      reportIllegal(`Cannot set delivery work ${event.id} to ${event.state}: its row is missing`);
    }
    return transition(id, event);
  };
  for (const id of agents) manager.create(fresh(id, id === 'pm' ? kind : teammateKind));
  manager.on('session.runtimeNotice', e => notices.push(e.data.text));
  manager.on('session.contextManifest', e => receipts.push({ agent: e.sessionId, thread: e.data.correlationId }));
  const busReturns = () => bus.query({ type: 'system.error' }).filter(m => m.payload.metadata?.startRefused);
  const returned = (id: string) => busReturns().filter(m => m.correlationId === offered.get(id)?.correlationId);
  const process = (id: Agent = 'pm') => launches[id].at(-1)!;
  const start = (id: Agent = 'pm') => manager.start(id, { pin: launches[id].length ? 'reuse' : 'take' });
  const ids = (id: Agent = 'pm') => sends[id].flatMap(packet => packet.items);
  const slots = manager as unknown as SlotView;
  const live = () => [...slots.taskTokens.current.values()];
  const pending = () => agents.flatMap(id => manager.deliverySnapshot(id).pendingSlots.map(slot => slot.taskId));
  function checkSlots() {
    const owners = [...live(), ...pending()];
    for (const request of new Set([...owners, ...slots.taskTokens.open.keys()])) {
      expect(slots.taskTokens.open.get(request)?.active, 'request slot conservation')
        .toBe(owners.filter(id => id === request).length);
    }
  }
  function input(id: string, to: Agent = 'pm', from: Agent | 'user' = 'user', assign = false, attach = false, team = false) {
    expect(offered.has(id)).toBe(false);
    const text = marker(id);
    bus.send(from, to, assign ? 'task.assign' : from === 'user' ? 'ask.question' : 'agent.message',
      { instruction: text, ...(team ? { delegationContentSources: [] } : {}), ...(attach ? { userAttachments: [{ kind: 'file', name: 'notes.txt', mime: 'text/plain',
        dataBase64: 'Zml4dHVyZQ==' }] } : {}) },
      'normal', id, undefined, undefined, message => {
        captureApprovalWording(message, text);
        offered.set(id, message);
      });
  }
  function result(handle: string, revision: number, ready = () => true, prepare?: () => Promise<boolean>) {
    const id = `${handle}.${revision}`;
    return manager.queueAsyncDelegationWake('pm', { handle, resultRevision: revision, ref: 'dev', text: marker(id), runId: 'run' },
      () => ready() && !consumed.includes(id), () => { consumed.push(id); return true; }, prepare);
  }
  function packetReceiptMatches(id: string, packet: Packet): boolean {
    const message = offered.get(id)!;
    const receiptCount = receipts.filter(receipt => receipt.agent === message.to && receipt.thread === packet.thread).length;
    if (receiptCount !== 1) return false;
    if (packet.thread === id) return true;
    return packet.members?.includes(message.id) === true
      && (records.row(message.to, message)?.state === 'selected'
        || ['delivered', 'returned', 'uncertain'].includes(records.outcome(message.to, message.id) ?? ''));
  }
  function check(expectedStranded: ReturnType<typeof stranded> = []) {
    checkSlots();
    for (const id of agents) expect(stranded(id), `live delivery in ${id}`).toEqual(id === 'pm' ? expectedStranded : []);
    for (const [id, message] of offered) {
      const packets = sends[message.to as Agent].filter(packet => packet.items.includes(id));
      const accepted = receipts.filter(receipt => receipt.agent === message.to && receipt.thread === id);
      expect(packets.length + returned(id).length, `duplicate disposition for ${id}`).toBeLessThanOrEqual(1);
      expect(accepted.length, `receipt count for ${id}`).toBe(packets.filter(packet => packet.thread === id).length);
      for (const packet of packets) expect(packetReceiptMatches(id, packet), `receipt identity for ${id}`).toBe(true);
    }
    expect(new Set(consumed).size, 'duplicate exact result acknowledgement').toBe(consumed.length);
  }
  const stranded = (id: Agent) => manager.deliveryLiveness(id).filter(row => 'action' in row ? !row.scheduled : !row.event || !row.owner);
  const drain = async () => {
    await vi.advanceTimersByTimeAsync(0);
    expect(illegalTransitions, 'illegal delivery transitions').toEqual([]);
  };
  async function finish() {
    // Only close turns the transport actually received. This never starts a stopped lane or clears an inbox.
    for (let i = 0; i < 12; i++) {
      const running = agents.filter(id => manager.get(id)?.status === 'running' && process(id)?.isAlive());
      if (!running.length) return;
      for (const id of running) {
        log.push(`${id}/${process(id).launch} complete`);
        process(id).done();
      }
      await drain();
      check();
    }
    throw new Error('Turn drain did not terminate');
  }
  const bind = (handle: string) => manager.bindQueuedDelegationRequest('pm', handle);
  const terminal = (id: string) => agents.flatMap(agent => ids(agent).filter(item => item === id)).length + returned(id).length;
  function end() {
    for (const id of offered.keys()) expect(terminal(id), `terminal disposition for ${id}`).toBe(1);
    expect(live()).toEqual([]);
    expect(pending()).toEqual([]);
    expect(slots.taskTokens.open.size).toBe(0);
  }
  return { bus, manager, start, process, launches, sends, ids, input, bind, result, consumed, returned, notices,
    drain, finish, check, end, terminal, pending, live, slots, checkSlots, offered, receipts, options, log, stranded,
    illegalTransitions, packetReceiptMatches };
}
export type Harness = ReturnType<typeof fixture>;

export const reviewRef = { handle: 'review-A', revision: 1 };
export function scheduledReview() {
  const ledger = new RunLedger();
  ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle: reviewRef.handle, requestedAgent: 'dev',
    agentId: 'dev', instruction: 'Draft', dispatchedAt: new Date().toISOString() });
  ledger.recordDelegationEvidence({ handle: reviewRef.handle, agentId: 'dev', outcome: 'tool-activity-recorded',
    evidence: { completionState: 'complete', outcome: 'tool-activity-recorded', changedFiles: [], hadToolActions: true,
      verification: { ran: false, passed: false }, unrecordedWrites: false } });
  ledger.recordResultSettlement(ledger.resultIdentity('pm', reviewRef.handle)!, 'ready');
  ledger.recordDeliveryDelivered(reviewRef.handle, 'auto-wake', new Date().toISOString());
  expect(ledger.recordReviewContinuation('pm', reviewRef, 'scheduled')).toBe(true);
  return ledger;
}


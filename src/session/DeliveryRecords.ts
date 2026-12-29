import type { TaskTokenRecord, TaskTokenTracker } from './TaskTokenTracker';

type MessageKey = { id: string };
type State = 'published' | 'offered' | 'waiting' | 'selected' | 'handed-over' | 'delivered' | 'uncertain' | 'returned' | 'cancelled';
type Outcome = Extract<State, 'delivered' | 'uncertain' | 'returned' | 'cancelled'>;

interface Delivery<M, P, W> {
  id: string;
  message?: M;
  state: State;
  requestId?: string;
  boundRequestId?: string;
  slot?: string;
  activeSlot?: boolean;
  details?: P;
  work?: W;
  input?: object;
  hold?: AbortController;
  queueOrder?: number;
}

interface Lane<M, P, W> {
  live: Delivery<M, P, W>[];
  turn?: Delivery<M, P, W>;
  packet?: Delivery<M, P, W>;
  settled: Map<string, State>;
  queueOrder: number;
  requestOrder: number;
}

type Event<M, P, W> =
  | { kind: 'offer' | 'ingress'; message: M; requestId?: string; taskId?: string; reserved?: boolean; published?: boolean; packet?: P; details?: P }
  | { kind: 'offer-work'; id: string; work: W; taskId?: string; reserved?: boolean }
  | { kind: 'materialize-work'; id: string; work: W; message: M; details?: P }
  | { kind: 'transfer-slot'; id: string; work: W; message: M }
  | { kind: 'work-state'; id: string; work: W; state: 'waiting' | 'selected' }
  | { kind: 'settle-work'; id: string; work: W; outcome?: Outcome }
  | { kind: 'queue'; message: M; first: boolean }
  | { kind: 'select' | 'admit'; message: M }
  | { kind: 'details'; message: M; patch: Partial<P> }
  | { kind: 'settle'; message: M; outcome: Outcome }
  | { kind: 'root'; requestId: string; title: string }
  | { kind: 'inherit'; taskId?: string }
  | { kind: 'bind'; requestId: string }
  | { kind: 'hold'; hold?: AbortController }
  | { kind: 'clear-hold'; hold: AbortController }
  | { kind: 'handover' | 'receipt' | 'no-submission'; message: M; input: object }
  | { kind: 'end-slot' | 'remove-slot' | 'close' | 'forget-request' | 'remove-agent' };

export class DeliveryRecords<M extends MessageKey, P extends object, W extends { requestId?: string } = never> {
  private readonly lanes = new Map<string, Lane<M, P, W>>();
  private order = 0;

  constructor(private readonly slots: TaskTokenTracker, private readonly finished: (agent: string, task: TaskTokenRecord) => void,
    private readonly illegal: (message: string) => void = message => { throw new Error(message); }) {}

  origin(agent: string): M | undefined { return this.lanes.get(agent)?.turn?.message; }
  request(agent: string): string | undefined { return this.lanes.get(agent)?.turn?.boundRequestId; }
  row(agent: string, message: M): Readonly<Delivery<M, P, W>> | undefined {
    return this.findRow(agent, message);
  }
  private findRow(agent: string, message: M): Delivery<M, P, W> | undefined {
    const lane = this.lanes.get(agent);
    return lane?.packet?.message === message ? lane.packet : lane?.turn?.message === message ? lane.turn
      : lane?.live.find(row => row.message === message);
  }

  work(agent: string): W[] { return this.lanes.get(agent)?.live.flatMap(row => row.work ? [row.work] : []) ?? []; }
  liveRows(agent: string): Readonly<Delivery<M, P, W>>[] {
    const lane = this.lanes.get(agent);
    if (!lane) return [];
    return lane.packet ? [...lane.live, lane.packet] : [...lane.live];
  }
  workState(agent: string, work: W): State | undefined { return this.lanes.get(agent)?.live.find(row => row.work === work)?.state; }
  outcome(agent: string, id: string): State | undefined { return this.lanes.get(agent)?.settled.get(id); }
  packetPending(agent: string): boolean { return !!this.lanes.get(agent)?.packet; }

  queued(agent: string): readonly M[] | undefined {
    const lane = this.lanes.get(agent);
    if (!lane) return;
    const waiting = lane.live.filter(row => row.state === 'waiting' && row.message);
    const packet = lane.packet;
    if (packet?.state === 'waiting') {
      const index = waiting.findIndex(row => row.queueOrder! > packet.queueOrder!);
      waiting.splice(index < 0 ? waiting.length : index, 0, packet);
    }
    return waiting.length ? waiting.map(row => row.message!) : undefined;
  }

  queues(): Array<[string, readonly M[]]> {
    return [...this.lanes].sort((a, b) => a[1].queueOrder - b[1].queueOrder).flatMap(([agent]) => {
      const queue = this.queued(agent);
      return queue ? [[agent, queue]] : [];
    });
  }

  requests(): Array<[string, string]> {
    return [...this.lanes].sort((a, b) => a[1].requestOrder - b[1].requestOrder).flatMap(([agent, lane]) =>
      lane.turn?.boundRequestId === undefined ? [] : [[agent, lane.turn.boundRequestId]]);
  }

  reachableRequests(): string[] {
    return [...this.lanes.values()].flatMap(lane => [
      ...lane.live.flatMap(row => {
        const request = row.work?.requestId ?? row.requestId;
        return request ? [request] : [];
      }),
      ...(lane.turn?.boundRequestId ? [lane.turn.boundRequestId] : []),
    ]);
  }

  snapshot(agent: string): { readonly originId?: string; readonly queuedIds: readonly string[];
    readonly liveIds: readonly string[];
    readonly pendingSlots: readonly Readonly<{ id: string; taskId: string }>[] } {
    return {
      originId: this.origin(agent)?.id,
      queuedIds: this.queued(agent)?.map(message => message.id) ?? [],
      liveIds: this.lanes.get(agent)?.live.map(row => row.id) ?? [],
      pendingSlots: this.lanes.get(agent)?.live.flatMap(row => row.slot ? [{ id: row.id, taskId: row.slot }] : []) ?? [],
    } as const;
  }

  transition(agent: string, event: Event<M, P, W>): boolean {
    let lane = this.lanes.get(agent);
    if (event.kind === 'remove-slot') {
      if (lane?.turn) lane.turn.activeSlot = false;
      this.slots.removeSession(agent);
      return true;
    }
    if (event.kind === 'offer' || event.kind === 'ingress' || event.kind === 'offer-work') {
      if (!lane) {
        lane = { live: [], settled: new Map(), queueOrder: 0, requestOrder: 0 };
        this.lanes.set(agent, lane);
      }
      if (event.kind === 'offer-work') {
        if (lane.settled.has(event.id) || lane.live.some(row => row.id === event.id)) return false;
        lane.live.push({ id: event.id, work: event.work, state: 'waiting', slot: event.taskId });
        if (event.taskId && !event.reserved) this.slots.markPending(event.taskId);
        return true;
      }
      const existing = lane.packet?.id === event.message.id ? lane.packet : lane.live.find(row => row.id === event.message.id);
      if (existing) {
        if (event.kind !== 'ingress' || existing.state !== 'published' || existing.message !== event.message) return false;
        existing.state = 'offered';
        existing.requestId = event.requestId ?? existing.requestId;
        existing.slot = event.taskId;
      } else {
        if (lane.settled.has(event.message.id)) return false;
        const row: Delivery<M, P, W> = { id: event.message.id, message: event.message, state: event.published ? 'published' : 'offered',
          requestId: event.requestId, slot: event.taskId, details: event.packet ?? event.details };
        if (event.packet) {
          if (lane.packet) return false;
          lane.packet = row;
        } else lane.live.push(row);
      }
      if (event.taskId && !event.reserved) this.slots.markPending(event.taskId);
      return true;
    }
    if (!lane) return false;
    if (event.kind === 'remove-agent') {
      for (const row of lane.live) if (row.work && row.slot) this.report(agent, this.slots.cancelPending(row.slot));
      return this.lanes.delete(agent);
    }
    if ('work' in event) {
      const at = lane.live.findIndex(row => row.id === event.id && row.work === event.work);
      if (at < 0) return false;
      const row = lane.live[at];
      if (event.kind === 'materialize-work') {
        row.message = event.message;
        row.requestId = event.work.requestId;
        row.details = event.details;
        row.state = 'offered';
        row.work = undefined;
        return true;
      }
      if (event.kind === 'transfer-slot') {
        const to = this.findRow(agent, event.message);
        if (!to || to.slot || !row.slot) return false;
        to.slot = row.slot;
        row.slot = undefined;
        return true;
      }
      if (event.kind === 'work-state') {
        if (row.state === event.state) {
          this.illegal(`Delivery work ${row.id} is already ${row.state}`);
          return false;
        }
        row.state = event.state;
      }
      else {
        lane.live.splice(at, 1);
        if (event.outcome) lane.settled.set(event.id, event.outcome);
        if (row.slot) this.report(agent, this.slots.cancelPending(row.slot));
      }
      return true;
    }
    const row = 'message' in event ? this.findRow(agent, event.message) : lane.turn;
    if (!row) return false;
    switch (event.kind) {
      case 'queue': {
        if (row.state === 'waiting') return false;
        if (row === lane.turn) throw new Error('Cannot queue an admitted delivery');
        const order = ++this.order;
        if (lane.packet?.state !== 'waiting' && !lane.live.some(item => item.message && item.state === 'waiting')) lane.queueOrder = order;
        row.state = 'waiting';
        row.queueOrder = event.first ? -order : order;
        if (row === lane.packet) break;
        lane.live.splice(lane.live.indexOf(row), 1);
        if (event.first) lane.live.unshift(row); else lane.live.push(row);
        break;
      }
      case 'select':
        if (row.state !== 'waiting' || row === lane.turn) {
          this.illegal(`Cannot select delivery ${row.id} in state ${row.state}`);
          return false;
        }
        row.state = 'selected';
        break;
      case 'admit':
        if (lane.turn?.message || !['offered', 'waiting', 'selected'].includes(row.state)) {
          this.illegal(`Cannot admit delivery ${row.id} in state ${row.state}`);
          return false;
        }
        row.state = 'selected';
        // The previous request stays visible until admission binds this turn.
        row.boundRequestId = lane.turn?.boundRequestId;
        row.hold = lane.turn?.hold;
        lane.turn = row;
        if (lane.packet === row) lane.packet = undefined;
        break;
      case 'details':
        row.details = { ...row.details, ...event.patch } as P;
        break;
      case 'root':
        row.activeSlot = true;
        this.slots.startRoot(agent, event.title, event.requestId);
        break;
      case 'inherit':
        row.activeSlot = true;
        this.slots.startInheritedByTask(agent, event.taskId ?? row.slot);
        row.slot = undefined;
        break;
      case 'bind':
        if (!lane.requestOrder) lane.requestOrder = ++this.order;
        row.boundRequestId = event.requestId;
        row.requestId = undefined;
        break;
      case 'hold': {
        const old = row.hold;
        row.hold = event.hold;
        old?.abort();
        break;
      }
      case 'clear-hold':
        if (row.hold !== event.hold) return false;
        row.hold = undefined;
        break;
      case 'handover':
        if (lane.turn !== row || row.state !== 'selected') throw new Error('Delivery is not selected');
        row.input = event.input;
        row.state = 'handed-over';
        break;
      case 'receipt':
        if (row.state !== 'handed-over' || row.input !== event.input) return false;
        row.input = undefined;
        row.state = 'delivered';
        break;
      case 'no-submission':
        if (row.state !== 'handed-over' || row.input !== event.input) return false;
        row.input = undefined;
        row.state = 'returned';
        break;
      case 'settle':
      case 'close': {
        if (event.kind === 'settle' && row === lane.turn) return false;
        if (!row.message) return false;
        lane.live = lane.live.filter(item => item !== row);
        row.state = event.kind === 'settle' ? event.outcome : row.state === 'handed-over' ? 'uncertain'
          : row.state === 'selected' ? 'cancelled' : row.state;
        if (lane.packet === row) lane.packet = undefined;
        lane.settled.set(row.id, row.state);
        row.message = undefined;
        row.details = undefined;
        row.requestId = undefined;
        row.input = undefined;
        const task = row.slot;
        row.slot = undefined;
        if (task) this.report(agent, this.slots.cancelPending(task));
        break;
      }
      case 'end-slot':
        if (!row.activeSlot) return false;
        row.activeSlot = false;
        this.report(agent, this.slots.endTurn(agent));
        break;
      case 'forget-request':
        row.boundRequestId = undefined;
        lane.requestOrder = 0;
        break;
    }
    return true;
  }

  private report(agent: string, task: TaskTokenRecord | undefined): void {
    if (task) this.finished(agent, task);
  }
}

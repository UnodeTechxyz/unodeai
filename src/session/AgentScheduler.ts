import type { Message } from '../types';

const ordinaryContinuations = ['native command', 'grant', 'task answer'] as const;
const idleContinuations = ['access', 'background'] as const;
export type Continuation = typeof ordinaryContinuations[number] | typeof idleContinuations[number];
export type StartReason = 'ingress' | 'confirmed exit' | 'unconfirmed exit' | 'result' | 'enforcement' | 'crash backoff';
export type Control = 'start requested' | 'pool grant' | 'config changed' | 'model changed' | 'replacement' | 'steer';

/** The launch status line is bounded and remains a single line. */
export function boundedStartWait(message: string): string | undefined {
  const line = String(message ?? '').replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || undefined;
}

export function isOrdinaryNativeRequest(message: Message): boolean {
  const metadata = message.payload.metadata;
  if (message.from === 'unode') return metadata?.autoWake === 'async-delegation-result';
  return (!metadata?.steer || message.from === 'user') && !metadata?.autoWake && !metadata?.taskContinuation;
}

export function isOrdinaryMemberNote(message: Message): boolean {
  return message.type === 'agent.message' && message.from !== 'user' && message.from !== 'unode'
    && Object.keys(message.payload).every(key => key === 'message' || key === 'instruction' || key === 'metadata')
    && !Object.keys(message.payload.metadata ?? {}).length;
}

export function queuedReturnText(message: Message, reason: string, original?: string): string {
  const { contextManifestSources, delegationContentSources, userAttachments, instruction } = message.payload;
  const wording = original ?? (contextManifestSources?.length || delegationContentSources?.length || userAttachments?.length ? '' : instruction);
  const names = [...new Set([
    ...(userAttachments ?? []).map(attachment => attachment.name),
    ...(contextManifestSources ?? []).filter(source => source.kind === 'user-attachment').map(source => source.label),
  ].filter(Boolean))];
  return ['Your queued message was not sent. ' + reason, wording,
    names.length ? 'Attachments: ' + names.join(', ') : ''].filter(Boolean).join('\n\n');
}

export interface AgentSchedule<M, R = never, B = never> {
  recovery?: R;
  replacement?: B;
  carried?: string;
  enforcement?: boolean;
  stopped?: boolean;
  exitedCoordinator?: 'eligible' | 'wake attempted';
  returnDirected?: boolean;
  deferredScheduled?: boolean;
  draining?: boolean;
  flush?: boolean;
  afterFlush?: () => void;
  ingress?: M;
  startReason?: StartReason;
  control: Array<{ kind: Control; run: () => void }>;
}

export function scheduleFor<M, R, B>(schedules: Map<string, AgentSchedule<M, R, B>>, id: string): AgentSchedule<M, R, B> {
  const existing = schedules.get(id);
  if (existing) return existing;
  const schedule: AgentSchedule<M, R, B> = { control: [] };
  schedules.set(id, schedule);
  return schedule;
}

export function schedulingInputs<M extends { id: string }>(queue: readonly M[] | undefined, skipped: ReadonlySet<M>,
  carriedId: string | undefined, isPerson: (message: M) => boolean, accepts: (message: M) => boolean) {
  const available = queue?.filter(message => !skipped.has(message));
  return {
    carried: queue?.find(message => message.id === carriedId),
    person: available?.find(isPerson),
    ordinary: available?.find(accepts),
  };
}

export interface SchedulerFacts<M, W extends { kind: Continuation } = { kind: Continuation }> {
  closed: boolean;
  control?: Control;
  idle: boolean;
  mayStart: boolean;
  pool: boolean;
  replacing: boolean;
  recovery?: 'stop' | 'start' | 'ready' | 'receipt';
  ingress?: M;
  carried?: M;
  continuing?: M;
  person?: M;
  ordinary?: M;
  enforcement: boolean;
  nativeResume: boolean;
  startReason?: StartReason;
  resultReady: boolean;
  orphanedDirected: boolean;
  refreshTrust: boolean;
  deferred: boolean;
  continuation?: (kind: Continuation) => W | undefined;
  noticeTrust?: boolean;
}

export function nextAgentAction<M, W extends { kind: Continuation }>(facts: SchedulerFacts<M, W>) {
  if (facts.control) return { kind: 'control', event: facts.control } as const;
  if (facts.closed) return { kind: 'wait', event: 'agent available' } as const;
  if (facts.pool) return { kind: 'wait', event: 'pool grant' } as const;
  if (facts.recovery === 'start' && facts.mayStart) return { kind: 'start', reason: 'recovery' } as const;
  if (facts.recovery === 'ready') return { kind: 'send recovery' } as const;
  if (facts.recovery) return { kind: 'wait', event: facts.recovery } as const;
  if (facts.replacing) return { kind: 'wait', event: 'replacement ready or failed' } as const;
  if (facts.mayStart && facts.startReason) {
    const reason = facts.startReason;
    if (facts.enforcement) {
      if (facts.person && (reason === 'enforcement' || reason === 'ingress')) return { kind: 'start', reason: 'enforcement' } as const;
    } else if (facts.resultReady && (reason === 'result' || reason === 'unconfirmed exit')) {
      return { kind: 'start', reason: 'result' } as const;
    } else if (reason === 'ingress' || reason === 'crash backoff' || (reason === 'confirmed exit' && facts.person)) {
      return { kind: 'start', reason } as const;
    } else if (reason === 'unconfirmed exit' && facts.person) {
      return { kind: 'return person' } as const;
    }
  }
  if (facts.orphanedDirected) return { kind: 'return directed' } as const;
  if (!facts.idle) return { kind: 'wait', event: 'ready, turn end or exit' } as const;
  if (facts.continuing !== undefined) return { kind: 'send', message: facts.continuing } as const;
  if (facts.person === undefined) {
    if (facts.carried !== undefined) return { kind: 'send', message: facts.carried } as const;
    if (facts.ingress !== undefined) return { kind: 'send', message: facts.ingress } as const;
  }
  if (facts.deferred && facts.person === undefined) return { kind: 'deferred' } as const;
  if (facts.refreshTrust) return { kind: 'refresh trust' } as const;
  if (facts.enforcement && facts.person !== undefined) return { kind: 'send', message: facts.person } as const;
  if (!facts.nativeResume) {
    if (facts.noticeTrust) return { kind: 'notice trust' } as const;
    for (const kind of ordinaryContinuations) {
      const work = facts.continuation?.(kind);
      if (work) return { kind: 'continuation', work } as const;
    }
  }
  if (facts.person !== undefined) return { kind: 'send', message: facts.person } as const;
  if (facts.ordinary !== undefined) return { kind: 'send', message: facts.ordinary } as const;
  if (!facts.nativeResume) {
    for (const kind of idleContinuations) {
      const work = facts.continuation?.(kind);
      if (work) return { kind: 'continuation', work } as const;
    }
  }
  return { kind: 'wait', event: facts.nativeResume ? 'native resume input' : 'input or deferred wake' } as const;
}

/** A synchronous effect can report more facts without reentering the current action. */
export function drainAgent<M, W extends { kind: Continuation }>(schedule: AgentSchedule<M, unknown, unknown>,
  read: (flush: boolean, skipped: ReadonlySet<M>) => SchedulerFacts<M, W>,
  perform: (action: Exclude<ReturnType<typeof nextAgentAction<M, W>>, { kind: 'wait' | 'control' }>, skipped: Set<M>) => boolean): boolean {
  if (schedule.draining) return false;
  schedule.draining = true;
  const skipped = new Set<M>();
  let started = false;
  let flush = false;
  try {
    while (true) {
      flush ||= schedule.flush === true;
      schedule.flush = false;
      const action = nextAgentAction(read(flush, skipped));
      if (action.kind === 'wait') {
        delete schedule.startReason;
        const afterFlush = schedule.afterFlush;
        if (afterFlush) {
          delete schedule.afterFlush;
          afterFlush();
          continue;
        }
        return started;
      }
      if (action.kind === 'control') {
        schedule.control.shift()!.run();
        continue;
      }
      if (action.kind === 'start') started = true;
      flush = perform(action, skipped);
    }
  } finally {
    schedule.draining = false;
  }
}

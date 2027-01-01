import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { RequestLimitsPort } from '../SessionManager';
import { deferred, fixture, reviewRef, scheduledReview, type Agent, type Packet, type Process } from './deliveryOrdersFixture';

const alphabet = [
  'person', 'directed', 'result', 'revision', 'prepared', 'complete', 'receipt',
  'exit unconfirmed', 'exit confirmed', 'exit before ready', 'start succeeds', 'start fails',
  'Stop agent', 'Stop this request', 'limit answer', 'model change', 'settings change',
  'Restart', 'PM role change', 'review saved', 'collection',
] as const;
type Event = typeof alphabet[number];
type Action = { description: string; run: () => void };
type Preparation = { gate: ReturnType<typeof deferred<boolean>>; process: Process };
type Result = {
  handle: string;
  revision: number;
  id: string;
  inScope: boolean;
  prepare?: Preparation;
  accepted: boolean;
  terminal?: 'collected' | 'superseded' | 'scope closed' | 'uncertain';
  submittedBeforeSupersession?: boolean;
};
type Flight = { process: Process; packet: Packet; pending: boolean; lost: boolean; repeated: boolean };
type Issue = { kind: string; item: string; detail?: string };
type Profile = { focus: Agent; review: boolean; limit: boolean; assign: boolean };
const exhaustiveProfile: Profile = { focus: 'pm', review: true, limit: true, assign: true };
const launchRef = (process: Process) => `${process.agentId}/${process.launch}`;
const refusal = 'Fixture launch refused';
const settle = () => setImmediate();

async function scenario(profile: Profile) {
  const ledger = profile.review ? scheduledReview() : undefined;
  const saves: Array<{ process: Process; gate: ReturnType<typeof deferred<void>>; pending: boolean }> = [];
  const limits = new Map<AbortSignal, { id: string; gate: ReturnType<typeof deferred<'proceed' | 'stopped'>>; signal: AbortSignal }>();
  const passedLimits = new Set<string>();
  const results = new Map<string, Result>();
  const latest = new Map<string, Result>();
  const cancelled = new Set<string>();
  const overlappingLaunches = new Set<string>();
  const stoppedRequests = new Set<string>();
  const flights: Flight[] = [];
  const naturallyExited = new Set<Agent>();
  const lostPreparation = new Map<string, string>();
  const abortedAdmissions = new Set<string>();
  const inheritedRefusal = new Set<string>();
  const errors: string[] = [];
  const log: string[] = [];
  const seenPackets = new Set<Packet>();
  const reviewState = () => ledger?.inspectTaskStatus('pm', [reviewRef.handle])[0]?.result?.reviewContinuation;
  let request: string;
  let limitEnabled = false;
  let resultNumber = 0;
  let messageNumber = 0;
  let pm: Agent = 'pm';
  let stoppedPM = false;
  let stoppedReview = false;
  // The delivery gate stays held until personal admission or Restart.
  let stoppedDeliveryLane = false;
  let lastSaveLostLaunch = false;
  let lastPmEnd: 'exit' | 'stop' | 'refusal' | undefined;
  const requestLimits: RequestLimitsPort = {
    begin() {}, release() {}, markObservedOnly() {}, facts: () => undefined, governs: () => true,
    wouldHold: id => limitEnabled && id === request && !passedLimits.has(id),
    boundary: async (id, _kind, signal) => {
      if (!signal || !requestLimits.wouldHold(id)) return 'proceed';
      const gate = deferred<'proceed' | 'stopped'>();
      const hold = { id, gate, signal };
      limits.set(signal, hold);
      signal.addEventListener('abort', () => gate.resolve('stopped'), { once: true });
      try { return await gate.promise; }
      finally { limits.delete(signal); }
    },
  };
  const h = fixture('codex', {
    requestLimits,
    coordinatorTaskStatus: (id, keep) => ledger?.inspectTaskStatusWhere(id, keep) ?? [],
    coordinatorHeld: id => id === 'pm' && stoppedPM,
    consumeReviewContinuationDurably: async (id, refs) => {
      const consumed = refs.filter(ref => ledger?.recordReviewContinuation(id, ref, 'consumed'));
      if (!consumed.length) return { consumed, saved: true };
      const save = { process: h.process(id as Agent), gate: deferred<void>(), pending: true };
      saves.push(save);
      await save.gate.promise;
      return { consumed, saved: true };
    },
    releaseReviewContinuation: (id, ref) => { ledger?.releaseReviewContinuation(id, ref); },
  }, 'codex');
  const order: Agent[] = profile.focus === 'pm' ? ['pm', 'dev'] : ['dev', 'pm'];
  const snapshot = (agent: Agent) => h.manager.deliverySnapshot(agent);
  const facts = new Map<string, { agent: Agent; text: string }>();
  const queueFact = h.manager.queuePmWorkFact.bind(h.manager);
  h.manager.queuePmWorkFact = (id, handle, sender, text, ready) => {
    const agent = id as Agent;
    const prior = snapshot(agent).liveIds;
    queueFact(id, handle, sender, text, ready);
    for (const key of snapshot(agent).liveIds) if (!prior.includes(key)) facts.set(key, { agent, text });
  };
  h.manager.on('session.stopped', event => {
    if (event.sessionId === 'pm' && event.data.resultScope === 'suspend') {
      stoppedPM = true;
      stoppedReview = true;
      if (pm === 'pm') stoppedDeliveryLane = true;
      lastPmEnd = 'stop';
    }
  });
  h.manager.on('session.requestAdmitted', event => {
    if (event.sessionId === 'pm') stoppedDeliveryLane = false;
  });
  h.manager.on('session.started', event => {
    if (event.sessionId === 'pm' && h.process()?.ready && !stoppedPM && pm === 'pm') reofferSaved();
  });
  const launch = (agent: Agent) => h.process(agent);
  const findsProcess = (predicate: (p: Process) => boolean) => order.map(launch).find(p => p?.isAlive() && predicate(p));
  const requested = () => order.map(id => h.manager.currentRequestId(id)).find(id => id && h.manager.requestRunning(id));
  const limit = () => [...limits.values()].find(hold => !hold.signal.aborted);
  const answerLimit = (id: string, answer: 'proceed' | 'stopped') => {
    if (answer === 'proceed') passedLimits.add(id);
    for (const hold of limits.values()) if (hold.id === id) hold.gate.resolve(answer);
  };
  const saving = () => saves.find(save => save.pending);
  const preparing = () => [...results.values()].find(result => result.prepare);
  const pmReady = () => launch('pm')?.isAlive() && launch('pm').ready;
  const busy = (id: Agent) => {
    const process = launch(id);
    return process?.isAlive() && process.inTurn;
  };
  const submitted = (result: Result) => flights.some(flight => flight.packet.items.includes(result.id));
  const originPending = (flight: Flight | undefined) => !!flight?.pending && flight.process.isAlive() && flight.process.inTurn;
  const pendingReceipt = () => flights.find(originPending);
  const complete = () => findsProcess(p => p.inTurn);
  const heldFor = (id: Agent) => [...limits.values()]
    .some(hold => !hold.signal.aborted && hold.id === h.manager.currentRequestId(id));
  const newest = () => latest.values().next().value;
  const collectible = () => [...latest.values()].find(result => result.inScope && !result.terminal && !submitted(result));
  const invoke = (operation: Promise<unknown>) => {
    void operation.catch(error => {
      if ((error as Error).message !== refusal) errors.push(String(error));
    });
  };

  function arrive(agent: Agent, from?: Agent) {
    const id = `${from ? 'directed' : 'person'}-${++messageNumber}`;
    if (agent === 'pm' && !from) stoppedPM = false;
    if (agent === 'pm' && !from) stoppedReview = false;
    h.input(id, agent, from, !!from && from === pm && profile.assign, false, !!from && from === pm && profile.assign);
  }

  function offer(handle: string, revision: number, needsPreparation: boolean) {
    const previous = latest.get(handle);
    if (previous && !previous.terminal && !h.consumed.includes(previous.id)) {
      // Rework reserves the next revision and archives the previous one. A late
      // exact transport receipt cannot mark the new revision as delivered.
      previous.submittedBeforeSupersession = submitted(previous);
      previous.terminal = 'superseded';
      previous.inScope = false;
    }
    const id = `${handle}.${revision}`;
    if (previous && (abortedAdmissions.has(previous.id) || inheritedRefusal.has(previous.id))) inheritedRefusal.add(id);
    const row: Result = { handle, revision, id, inScope: true, accepted: false };
    latest.set(handle, row);
    results.set(id, row);
    offerSaved(row, needsPreparation);
  }

  function offerSaved(row: Result, needsPreparation: boolean) {
    row.accepted = h.result(row.handle, row.revision, () => mailboxReady(row) && !stoppedPM,
      needsPreparation ? () => {
        if (row.prepare) return row.prepare.gate.promise;
        row.prepare = { gate: deferred<boolean>(), process: launch('pm') };
        return row.prepare.gate.promise;
      } : undefined);
  }

  function mailboxReady(row: Result) {
    // The backend may reoffer an exact revision whose transport receipt was lost.
    return row.inScope && (!row.terminal || row.terminal === 'uncertain');
  }

  function reofferSaved() {
    for (const row of latest.values()) {
      if (!mailboxReady(row) || (submitted(row) && row.terminal !== 'uncertain')) continue;
      offerSaved(row, true);
    }
  }

  function finishPreparation(result: Result) {
    const { gate, process } = result.prepare!;
    let cause: string | undefined;
    if (!process.isAlive() || process !== launch('pm')) cause = 'old preparation stalls result after exit or replacement';
    else if (result.terminal === 'collected' || result.terminal === 'superseded' || result.terminal === 'scope closed')
      cause = 'stale preparation stalls result';
    if (cause) for (const row of latest.values()) {
      if (row.inScope && !row.terminal && !submitted(row)) lostPreparation.set(row.id, cause);
    }
    result.prepare = undefined;
    gate.resolve(mailboxReady(result));
  }

  function acknowledge(flight: Flight) {
    if (!flight.pending) flight.repeated = true;
    flight.pending = false;
    flight.process.receipt(flight.packet);
  }

  function loseReceipt(flight: Flight) {
    flight.pending = false;
    flight.lost = true;
    for (const id of flight.packet.items) {
      const row = results.get(id);
      if (row && !h.consumed.includes(id) && !row.terminal) row.terminal = 'uncertain';
    }
  }

  function closeSave(save: NonNullable<ReturnType<typeof saving>>) {
    save.pending = false;
    lastSaveLostLaunch = save.process !== launch('pm') || !save.process.isAlive();
    save.gate.resolve();
  }

  function rememberAbortedAdmission(agent: Agent, replacement = false) {
    if (agent !== 'pm' || !heldFor(agent)) return;
    const { originId } = snapshot(agent);
    const origin = h.bus.query({ to: agent }).find(message => message.id === originId);
    if (!origin?.payload.metadata?.autoWake) return;
    for (const row of latest.values()) {
      if (submitted(row) || !origin.payload.instruction?.includes(`[[${row.id}]]`)) continue;
      abortedAdmissions.add(row.id);
      if (replacement) lostPreparation.set(row.id, 'old preparation stalls result after exit or replacement');
    }
  }

  const quietStop = new Set<string>();
  function noteQueueCancellation(agent: Agent, stopPerson: boolean) {
    const queued = snapshot(agent).queuedIds;
    for (const message of h.offered.values()) {
      if (!queued.includes(message.id)) continue;
      if (message.type === 'agent.message' || stopPerson && message.from === 'user') quietStop.add(message.id);
    }
  }

  function stopAgent(agent: Agent) {
    noteQueueCancellation(agent, true);
    if (agent === 'pm') {
      stoppedPM = true;
      stoppedReview = true;
      lastPmEnd = 'stop';
    }
    invoke(h.manager.stop(agent));
  }

  function edit(agent: Agent, modelOnly: boolean) {
    if (!modelOnly) {
      noteQueueCancellation(agent, false);
      rememberAbortedAdmission(agent, true);
    }
    const info = h.manager.get(agent)!;
    const config = modelOnly
      ? { ...info.config, model: info.config.model === 'm1' ? 'm2' : 'm1' }
      : { ...info.config, systemPrompt: info.config.systemPrompt + '.' };
    h.manager.publishEditedConfig(agent, config);
    invoke(h.manager.configEdited(agent, { backendKindChanged: false, executionChanged: modelOnly, modelOnly }));
  }

  function event(kind: Event, draining = false): Action | string {
    const focus = profile.focus;
    switch (kind) {
      case 'person': return { description: `user → ${focus}/${launch(focus)?.launch ?? '-'} person-${messageNumber + 1}`, run: () => arrive(focus) };
      case 'directed': {
        const sender = [order[1], order[0]].find(id => busy(id));
        if (!sender) return 'no model turn can send directed work';
        const recipient = sender === 'pm' ? 'dev' : 'pm';
        return { description: launchRef(launch(sender)) + " to " + recipient + " directed-" + (messageNumber + 1),
          run: () => arrive(recipient, sender) };
      }
      case 'result': {
        if (pm !== 'pm') return 'original delegation owner is no longer PM';
        const handle = `R${resultNumber + 1}`;
        return { description: `pm ${handle}.1`, run: () => { resultNumber++; offer(handle, 1, resultNumber % 2 === 1); } };
      }
      case 'revision': {
        const row = newest();
        if (pm !== 'pm') return 'original delegation owner is no longer PM';
        if (!row) return 'no prior result revision';
        return { description: `pm ${row.handle}.${row.revision + 1}`, run: () => offer(row.handle, row.revision + 1, false) };
      }
      case 'prepared': {
        const row = preparing();
        return row ? { description: row.id, run: () => finishPreparation(row) } : 'no outstanding result preparation';
      }
      case 'complete': {
        const process = complete();
        return process ? { description: launchRef(process), run: () => {
          for (const flight of flights) if (flight.process === process && originPending(flight)) loseReceipt(flight);
          process.done();
        } } : 'no turn able to complete';
      }
      case 'receipt': {
        const flight = pendingReceipt() ?? (!draining ? flights.find(entry => !entry.repeated) : undefined);
        return flight ? {
          description: `${launchRef(flight.process)} ${flight.packet.items.join(',')}`,
          run: () => acknowledge(flight),
        } : 'no pending, late or duplicate receipt to emit';
      }
      case 'exit unconfirmed':
      case 'exit confirmed':
      case 'exit before ready':
      case 'start succeeds':
      case 'start fails': {
        const ready = kind === 'exit unconfirmed' || kind === 'exit confirmed';
        const process = findsProcess(p => p.ready === ready);
        if (!process) return ready ? 'no ready process can exit' : 'no pre-ready launch';
        return {
          description: launchRef(process),
          run: () => {
            if (kind.startsWith('exit')) {
              rememberAbortedAdmission(process.agentId);
              naturallyExited.add(process.agentId);
              if (process.agentId === 'pm') lastPmEnd = process.ready ? 'exit' : 'refusal';
              process.exit(kind === 'exit confirmed', true);
            } else {
              if (process.agentId === 'pm' && kind === 'start fails') lastPmEnd = 'refusal';
              process.startGate!.resolve(kind === 'start succeeds' ? 'ready' : 'failed');
            }
          },
        };
      }
      case 'Stop agent': {
        const process = findsProcess(() => true);
        return process ? { description: launchRef(process), run: () => stopAgent(process.agentId) } : 'no process or launch to stop';
      }
      case 'Stop this request': {
        const id = limit()?.id ?? requested();
        return id ? {
          description: `request ${id}`, run: () => {
            stoppedRequests.add(id);
            for (const agent of order) if (h.manager.currentRequestId(agent) === id) noteQueueCancellation(agent, false);
            h.manager.stopRequest(id);
            answerLimit(id, 'stopped');
          },
        } : 'no selectable live request';
      }
      case 'limit answer': {
        const hold = limit();
        return hold ? { description: `Continue ${hold.id}`, run: () => answerLimit(hold.id, 'proceed') } : 'no request-limit question';
      }
      case 'model change': return { description: focus, run: () => edit(focus, true) };
      case 'settings change': return { description: focus, run: () => edit(focus, false) };
      case 'Restart': return { description: focus, run: () => {
        noteQueueCancellation(focus, false);
        rememberAbortedAdmission(focus, true);
        if (focus === 'pm') stoppedDeliveryLane = false;
        invoke(h.manager.restart(focus).then(() => {
          if (focus !== 'pm' || !stoppedPM || !pmReady()) return;
          stoppedPM = false;
          if (pm === 'pm') reofferSaved();
        }));
      } };
      case 'PM role change': return { description: `${pm} → ${pm === 'pm' ? 'dev' : 'pm'}`, run: () => {
        const next = pm === 'pm' ? 'dev' : 'pm';
        h.manager.publishEditedConfig(next, { ...h.manager.get(next)!.config, role: 'pm' });
        h.manager.publishEditedConfig(pm, { ...h.manager.get(pm)!.config, role: 'developer' });
        pm = next;
        if (pm === 'dev') for (const row of results.values()) {
          if (submitted(row) || row.terminal || h.consumed.includes(row.id)) continue;
          row.inScope = false;
          row.terminal = 'scope closed';
        }
      } };
      case 'review saved': {
        const save = saving();
        return save ? { description: `${launchRef(save.process)} ${reviewRef.handle}.${reviewRef.revision}`, run: () => closeSave(save) } : 'no outstanding review save';
      }
      case 'collection': {
        if (!busy('pm')) return 'no PM model turn can collect';
        const row = collectible();
        return row ? { description: `pm ${row.id}`, run: () => {
          row.terminal = 'collected';
          h.manager.resultCollected('pm', row.handle, row.revision);
        } } : 'no collectible revision';
      }
    }
  }

  async function drain() {
    await settle();
    for (const agent of order) for (const process of h.launches[agent]) for (const packet of process.packets) {
      if (seenPackets.has(packet)) continue;
      seenPackets.add(packet);
      if (packet.items.some(item => results.has(item))) flights.push({ process, packet, pending: true, lost: false, repeated: false });
    }
    for (const flight of flights) if (flight.pending && !flight.process.isAlive()) loseReceipt(flight);
    for (const [id, message] of h.offered) if (quietStop.has(message.id)
      && !snapshot(message.to as Agent).queuedIds.includes(message.id) && !h.terminal(id)
      && !h.bus.query({ type: 'system.error' }).some(reply => reply.correlationId === id && reply.payload.metadata?.cancelled))
      cancelled.add(id);
    quietStop.clear();
  }

  function check(end = false): Issue[] {
    const issues: Issue[] = errors.map(error => ({ kind: 'unexpected host error', item: error }));
    const issue = (kind: string, item: string, detail?: string) => issues.push({ kind, item, detail });
    for (const message of h.illegalTransitions) issue('illegal delivery transition', message);
    const returns = new Map<string, number>();
    const snapshots = { pm: snapshot('pm'), dev: snapshot('dev') };
    for (const agent of order) for (const row of h.stranded(agent)) issue('delivery has no scheduled action', row.id, JSON.stringify(row));
    for (const message of h.bus.query({ type: 'system.error' })) {
      const id = message.correlationId;
      if (!id || !h.offered.has(id)) continue;
      const metadata = message.payload.metadata;
      const sent = h.sends[h.offered.get(id)!.to as Agent].some(packet => packet.items.includes(id));
      if (metadata?.startRefused || (!sent && message.from === h.offered.get(id)!.to)) {
        returns.set(id, (returns.get(id) ?? 0) + 1);
      }
    }
    for (const launch of overlappingLaunches) issue('two processes', launch);
    for (const [id, message] of h.offered) {
      const agent = message.to as Agent;
      const packets = h.sends[agent].filter(packet => packet.items.includes(id));
      const receiptCount = h.receipts.filter(receipt => receipt.agent === agent && receipt.thread === id).length;
      const dispositions = packets.length + (returns.get(id) ?? 0) + Number(cancelled.has(id));
      if (dispositions > 1) issue('duplicate message disposition', id);
      if (packets.filter(packet => packet.thread === id).length !== receiptCount || packets.some(packet => !h.packetReceiptMatches(id, packet)))
        issue('message receipt identity', id);
      if (dispositions) continue;
      const inQueue = snapshots[agent].queuedIds.includes(message.id);
      const sameOrigin = snapshots[agent].originId === message.id;
      const waitsForLimit = sameOrigin && heldFor(agent);
      const waitsForLaunch = inQueue && launch(agent)?.isAlive() && !launch(agent).ready;
      const waitsForTurn = inQueue && (busy(agent) || heldFor(agent));
      if (!waitsForLimit && !waitsForLaunch && !waitsForTurn) {
        const exitOrphan = inQueue && message.type === 'agent.message' && naturallyExited.has(agent) && !launch(agent)?.isAlive();
        issue(exitOrphan ? 'exit strands directed message' : 'stranded message', id,
          `${agent} ${h.manager.get(agent)?.status} ${inQueue ? 'queued' : 'missing'} from ${message.from}`);
      }
    }
    const owned = [...h.live(), ...h.pending()];
    for (const requestId of new Set([...owned, ...h.slots.taskTokens.open.keys()])) {
      if (h.slots.taskTokens.open.get(requestId)?.active !== owned.filter(id => id === requestId).length)
        issue('slot conservation', requestId);
    }
    if (end && (owned.length || h.slots.taskTokens.open.size)) {
      const residual = h.live().length + h.pending().length;
      if (residual) issue('slots remain', String(residual));
    }
    if (end) for (const agent of order) {
      for (const id of snapshots[agent].liveIds) {
        const result = [...results.values()].find(row => id === JSON.stringify(['result', row.handle, row.revision]));
        const heldResult = result && !result.terminal && (stoppedDeliveryLane || stoppedRequests.has(request)
          || !pmReady() && lastPmEnd === 'refusal');
        const heldReview = id === JSON.stringify(['review', reviewRef.handle, reviewRef.revision])
          && reviewState() === 'scheduled' && (stoppedReview || stoppedDeliveryLane || !pmReady());
        const fact = facts.get(id);
        if (fact?.agent === agent && !launch(agent)?.isAlive()
          && ['stopped', 'error'].includes(h.manager.get(agent)?.status ?? '') && !h.manager.get(agent)?.pendingStart) continue;
        if (agent !== 'pm' || !heldResult && !heldReview) issue('live delivery remains', id, agent);
      }
    }
    if (stoppedDeliveryLane && !snapshots.pm.stoppedWake)
      issue('Stop hold cleared before personal admission', 'PM');
    if (h.notices.filter(text => text.includes('may have been sent')).length !== flights.filter(flight => flight.lost).length)
      issue('uncertain result disposition', 'PM', 'lost transport receipt and uncertainty notice differ');
    for (const row of results.values()) {
      const attempts = flights.filter(flight => flight.packet.items.includes(row.id));
      const receipts = h.consumed.filter(id => id === row.id).length;
      if (attempts.length > 1) issue(attempts[0].lost ? 'uncertain replay' : 'duplicate result send', row.id);
      if (receipts > 1 || receipts > attempts.length || attempts.some(flight => flight.lost) && receipts)
        issue('result receipt identity', row.id);
      if (row.terminal && row.terminal !== 'uncertain' && attempts.length > Number(!!row.submittedBeforeSupersession))
        issue('result sent after settlement', row.id, row.terminal);
      const delivered = receipts === 1;
      const stopped = stoppedPM || stoppedDeliveryLane || stoppedRequests.has(request);
      const parked = !row.accepted || stopped || (!pmReady() && lastPmEnd === 'refusal');
      const waits = originPending(attempts[0])
        || !!preparing() || heldFor('pm') || busy('pm')
        || (launch('pm')?.isAlive() && !launch('pm').ready);
      if (!row.terminal && !delivered && !parked && !waits) {
        const cause = inheritedRefusal.has(row.id) ? 'new revision inherits old refusal hold'
          : pmReady() && snapshot('pm').stoppedWake ? 'Stop latch survives explicit Restart'
          : lostPreparation.get(row.id) ?? (abortedAdmissions.has(row.id) ? 'aborted limit admission defers unsent result' : 'stranded result');
        issue(cause, row.id, `pm ${h.manager.get('pm')?.status} after ${log.at(-1)}`);
      }
    }
    const reviewPackets = h.sends.pm.filter(packet => packet.text.includes('automatic review turn'));
    if (reviewPackets.length > 1) issue('duplicate review', reviewRef.handle);
    if (ledger && (reviewState() === 'scheduled' || reviewState() === 'consumed') && reviewPackets.length === 0 && !saving()
      && pm === 'pm' && !stoppedReview && !stoppedDeliveryLane
      && pmReady() && !busy('pm') && !heldFor('pm') && !preparing()) {
      // A stale result flush returns before its standalone review fallback too.
      const blockedResultPass = issues.find(row => row.kind === 'stale preparation stalls result');
      const cause = lastSaveLostLaunch ? 'old review save stalls successor' : blockedResultPass?.kind ?? 'stranded review';
      issue(cause, reviewRef.handle, reviewState());
    }
    return issues;
  }

  async function finish(afterDrain: () => void) {
    for (let i = 0; i < 32; i++) {
      const action = (['receipt', 'prepared', 'review saved', 'limit answer', 'start succeeds', 'complete'] as const)
        .map(kind => [kind, event(kind, true)] as const).find(([, candidate]) => typeof candidate !== 'string');
      if (!action) return;
      const [kind, completion] = action;
      if (typeof completion === 'string') throw new Error(completion);
      log.push(`drain ${kind} ${completion.description}`);
      completion.run();
      await drain();
      afterDrain();
    }
    errors.push('fixture completions did not quiesce');
  }

  await h.start();
  await h.start('dev');
  h.input('initial-pm');
  await settle();
  const initialRequest = h.manager.currentRequestId('pm');
  if (!initialRequest) throw new Error('Initial PM turn lost its request');
  request = initialRequest;
  for (let i = 1; i <= 17; i++) h.bind(`R${i}`);
  // Give the teammate an independent personal turn. A teammate working on a PM
  // assignment would use task-bound messaging to its own coordinator.
  h.input('initial-dev', 'dev');
  await settle();
  h.process().done();
  await drain();
  limitEnabled = profile.limit;
  h.options.configure = process => {
    naturallyExited.delete(process.agentId);
    process.readyOnStart = false;
    process.startGate = deferred<'ready' | 'failed' | 'ended'>();
    process.holdReceipt = packet => packet.items.some(id => results.has(id));
    process.onStart = () => {
      if (h.launches[process.agentId].some(previous => previous !== process && previous.isAlive()))
        overlappingLaunches.add(launchRef(process));
    };
  };
  h.process().holdReceipt = packet => packet.items.some(id => results.has(id));

  function dispose() {
    h.manager.dispose();
    h.bus.dispose();
    vi.clearAllTimers();
  }

  async function closeParked() {
    for (const agent of order) if (snapshot(agent).liveIds.length) {
      await h.manager.remove(agent);
      expect(snapshot(agent).liveIds).toEqual([]);
    }
  }

  async function resumeHeldFact() {
    expect([...facts]).toHaveLength(1);
    const [id, { agent, text }] = [...facts][0];
    expect(snapshot(agent).liveIds).toContain(id);
    expect(h.sends[agent].filter(packet => packet.text.includes(text))).toEqual([]);
    arrive(agent);
    await drain();
    launch(agent).startGate!.resolve('ready');
    await drain();
    expect(launch(agent).inTurn).toBe(true);
    launch(agent).done();
    await drain();
    expect(h.sends[agent].filter(packet => packet.text.includes(text))).toHaveLength(1);
    expect(snapshot(agent).liveIds).not.toContain(id);
  }

  return { event, drain, check, finish, closeParked, dispose, resumeHeldFact, log, transport: h.log };
}
type Run = Awaited<ReturnType<typeof runSequence>>;

async function runSequence(events: readonly Event[], profile = exhaustiveProfile) {
  const box = await scenario(profile);
  try {
    const found = new Map<string, Issue>();
    const check = (end = false) => {
      for (const issue of box.check(end)) found.set(`${issue.kind}:${issue.item}`, issue);
    };
    for (const event of events) {
      const action = box.event(event);
      if (typeof action === 'string') return { invalid: action, issues: [] as Issue[], next: [], log: [], transport: [] };
      box.log.push(`${event} ${action.description}`);
      action.run();
      await box.drain();
      check();
    }
    const next = alphabet.map(event => [event, box.event(event)] as const);
    await box.finish(check);
    check(true);
    if (!found.size) await box.closeParked();
    return { issues: [...found.values()], next, log: box.log, transport: box.transport };
  } finally {
    box.dispose();
    await settle();
  }
}

const withoutReview = { ...exhaustiveProfile, review: false };
const repaired: ReadonlyArray<{ cause: string; events: Event[]; profile?: Profile }> = [
  { cause: 'stale preparation stalls result', events: ['result', 'revision', 'prepared'], profile: withoutReview },
  { cause: 'old preparation stalls result after exit or replacement', events: ['result', 'exit unconfirmed', 'prepared'], profile: withoutReview },
  { cause: 'old review save stalls successor', events: ['Restart', 'start succeeds', 'review saved'] },
  { cause: 'new revision inherits old refusal hold', events: ['result', 'prepared', 'settings change', 'revision'], profile: withoutReview },
  { cause: 'preparation and review after replacement', events: ['result', 'revision', 'settings change'] },
  { cause: 'returned assignment after a role change', events: ['PM role change', 'person', 'directed', 'PM role change', 'exit unconfirmed'] },
  { cause: 'stopped result loses its coordinator', events: ['result', 'revision', 'Stop this request', 'PM role change'] },
  { cause: 'held result loses its coordinator before restart', events: ['result', 'prepared', 'PM role change', 'Restart', 'start succeeds'] },
  { cause: 'review is still owed after a role round trip', events: ['result', 'revision', 'PM role change', 'PM role change'] },
  { cause: 'saved review stays owed after a failed successor', events: ['result', 'review saved', 'Restart', 'exit before ready'] },
  { cause: 'collection settles the result before Stop', events: ['review saved', 'result', 'collection', 'Stop agent'] },
  { cause: 'saved review stays owed after exit without a successor', events: ['result', 'review saved', 'prepared', 'exit confirmed'],
    profile: { ...exhaustiveProfile, limit: false } },
  { cause: 'a new revision retires stale work after a failed launch', events: ['exit confirmed', 'result', 'exit before ready', 'review saved', 'revision'] },
];

function example(events: readonly Event[], result: Run) {
  return { events, issues: result.issues, timeline: result.log, transport: result.transport };
}

async function minimize(events: readonly Event[], reproduces: (events: Event[]) => Promise<boolean>) {
  let candidate = [...events];
  // Seeded witnesses may be much longer than the exhaustive search. Reduce
  // those first by deletion, then check every shorter subsequence of the result.
  if (candidate.length > 5) {
    for (let i = 0; i < candidate.length;) {
      const shorter = candidate.filter((_, index) => index !== i);
      if (await reproduces(shorter)) {
        candidate = shorter;
        i = 0;
      } else i++;
    }
  }
  if (candidate.length > 5) return candidate;
  for (let length = 0; length < candidate.length; length++) {
    for (let mask = 0; mask < 2 ** candidate.length; mask++) {
      const shorter = candidate.filter((_, index) => mask & 2 ** index);
      if (shorter.length === length && await reproduces(shorter)) return shorter;
    }
  }
  return candidate;
}

function fakeTime() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
}

it('holds the fact from a displaced PM after a refused launch and delivers it on the next start', async () => {
  fakeTime();
  const box = await scenario(exhaustiveProfile);
  try {
    for (const event of ['directed', 'PM role change', 'exit unconfirmed', 'exit confirmed', 'exit before ready'] as const) {
      const action = box.event(event);
      if (typeof action === 'string') throw new Error(action);
      action.run();
      await box.drain();
    }
    expect(box.check()).toEqual([]);
    await box.resumeHeldFact();
    await box.finish(() => expect(box.check()).toEqual([]));
    expect(box.check(true)).toEqual([]);
  } finally {
    box.dispose();
    vi.useRealTimers();
  }
});

for (const fault of repaired) {
  it(`settles delivery · ${fault.cause} · ${fault.events.join(' → ')}`, async () => {
    fakeTime();
    try {
      const outcome = await runSequence(fault.events, fault.profile);
      expect(outcome.invalid).toBeUndefined();
      expect(outcome.issues, JSON.stringify(example(fault.events, outcome))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
}

const fixed: Event[][] = [
  ['person', 'directed', 'exit unconfirmed'],
  ['result', 'prepared', 'exit unconfirmed'],
  ['Stop agent', 'result', 'Restart', 'start succeeds'],
  ['result', 'Stop agent', 'person', 'start fails', 'directed'],
];
for (const events of fixed) {
  it('settles delivery · ' + events.join(' → '), async () => {
    fakeTime();
    try {
      const outcome = await runSequence(events, withoutReview);
      expect(outcome.invalid).toBeUndefined();
      expect(outcome.issues, JSON.stringify(example(events, outcome))).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
}

it('enumerates causal disruptive delivery orders and checks seeded longer orders', async () => {
  fakeTime();
  try {
    const counts = Array.from({ length: 6 }, () => ({ run: 0, skipped: 0, omitted: 0 }));
    const rejected: Record<string, number> = {};
    const groups = new Map<string, Array<{ events: readonly Event[]; profile: Profile; seed?: number }>>();
    const memo = new Map<string, string[]>();
    const key = (events: readonly Event[], profile: Profile) => JSON.stringify([profile, events]);
    const maxDepth = import.meta.env.MODE === 'delivery-full' ? 5 : 3;
    const fifthStride = 52;
    let fifthConsidered = 0;
    const record = (events: readonly Event[], profile: Profile, run: Run, seed?: number) => {
      const causes = [...new Set(run.issues.map(issue => issue.kind))];
      if (causes.length || seed !== undefined) memo.set(key(events, profile), causes);
      for (const cause of causes) {
        const group = groups.get(cause) ?? [];
        group.push({ events, profile, seed });
        groups.set(cause, group);
      }
    };
    async function visit(prefix: readonly Event[], run: Run) {
      counts[prefix.length].run++;
      record(prefix, exhaustiveProfile, run);
      for (const [event, action] of run.next) {
        const depth = prefix.length + 1;
        if (depth > maxDepth) break;
        if (typeof action === 'string') {
          rejected[`${event}: ${action}`] = (rejected[`${event}: ${action}`] ?? 0) + 1;
          for (let n = depth; n <= maxDepth; n++) counts[n].skipped += alphabet.length ** (n - depth);
          continue;
        }
        if (depth === 5 && fifthConsidered++ % fifthStride !== 0) {
          counts[depth].omitted++;
          continue;
        }
        const events = [...prefix, event];
        const outcome = await runSequence(events);
        if (outcome.invalid) throw new Error(`Replay diverged for ${events.join(' → ')}: ${outcome.invalid}`);
        await visit(events, outcome);
      }
    }
    await visit([], await runSequence([]));
    // Seed generation uses only the same causal enablement as enumeration.
    const randomSeedCount = 64;
    for (let seed = 0; seed < randomSeedCount; seed++) {
      const length = 8 + seed % 8;
      const profile: Profile = { focus: seed & 8 ? 'dev' : 'pm', review: !(seed & 16), limit: !(seed & 32), assign: !(seed & 4) };
      let state = Math.imul(seed + 1010, 0x9e3779b9) >>> 0;
      const events: Event[] = [];
      let outcome = await runSequence(events, profile);
      for (let i = 0; i < length; i++) {
        const possible = outcome.next.filter(([, action]) => typeof action !== 'string');
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        events.push(possible[Math.floor(state / 2 ** 32 * possible.length)][0]);
        outcome = await runSequence(events, profile);
      }
      record(events, profile, outcome, seed + 1010);
    }
    const collectionSeed: Event[] = ['result', 'result', 'person', 'collection', 'complete', 'prepared', 'model change', 'model change'];
    const collectionProfile = { ...withoutReview, limit: false };
    const collectionOutcome = await runSequence(collectionSeed, collectionProfile);
    expect(collectionOutcome.invalid).toBeUndefined();
    record(collectionSeed, collectionProfile, collectionOutcome, 1074);
    const failures = [];
    const summaries = [];
    for (const [cause, group] of groups) {
      let shortest: { events: Event[]; profile: Profile; seed?: number } | undefined;
      for (const { events, profile, seed } of group) {
        const reproduces = async (shorter: Event[]) => {
          const id = key(shorter, profile);
          let causes = memo.get(id);
          if (!causes) {
            // All primary-profile candidates through length four already ran or
            // had a causal rejection. Store only the nonempty outcomes there.
            if (seed === undefined && shorter.length <= 4) return false;
            const outcome = await runSequence(shorter, profile);
            causes = [...new Set(outcome.issues.map(issue => issue.kind))];
            memo.set(id, causes);
          }
          return causes.includes(cause);
        };
        const reduced = await minimize(events, reproduces);
        if (!shortest || reduced.length < shortest.events.length) shortest = { events: reduced, profile, seed };
      }
      if (!shortest) throw new Error(cause);
      summaries.push({ cause, count: group.length, shortest: shortest.events, seed: shortest.seed });
      const outcome = await runSequence(shortest.events, shortest.profile);
      failures.push({ cause, seed: shortest.seed, profile: shortest.profile, ...example(shortest.events, outcome) });
    }
    for (let depth = 1; depth <= maxDepth; depth++) {
      const { run, skipped, omitted } = counts[depth];
      expect(run + skipped + omitted, 'enumeration accounting').toBe(alphabet.length ** depth);
      if (depth < maxDepth) expect(omitted).toBe(0);
    }
    console.log(JSON.stringify({ counts, rejected, seedCount: randomSeedCount + 1, groups: summaries, failures }));
    if (failures.length) throw new Error(JSON.stringify(failures, null, 2));
  } finally { vi.useRealTimers(); }
}, 180_000);

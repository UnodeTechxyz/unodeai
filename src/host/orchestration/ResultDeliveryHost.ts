import { createHash } from 'node:crypto';
import type { AsyncDelegationResult } from '../../backend/TeamTools';
import type { ResultRef, ResultScopeEvent } from '../../backend/DelegationResultProjection';
import { DelegationResultMailbox, resultMailboxKey, type ResultCompletionIdentity } from '../../state/DelegationResultMailbox';
import { DelegationResultBodyStore, type ResultBodyFileRef } from '../../state/DelegationResultBodyStore';
import type { PersistenceManager } from '../../state/PersistenceManager';
import type { RunLedger } from '../../observability/RunLedger';
import type { Message } from '../../types';
import { taskTiming } from '../../observability/TaskTiming';

type Via = 'auto-wake' | 'collect-ready' | 'blocking-tool';
type DeliveryReceipt = { via: Via; observedAt: string };
type WakeNotice = 'handoff-unconfirmed' | 'handoff-save-failed';
export interface ResultDeliveryHostPort {
  persistence: PersistenceManager;
  ledger: RunLedger;
  storageUri: { scheme: string; fsPath: string } | undefined;
  workspaceId: string;
  assertCurrent(): void;
  owns(coordinatorId: string, handle: string): boolean;
  /** Existing host conversation journal, not a model-supplied marker. */
  archive(identity: ResultCompletionIdentity, text: string): { conversationId: string; messageId: string };
  deliveryReceipt(identity: ResultCompletionIdentity, digest: string): DeliveryReceipt | undefined;
  recordDelivery(identity: ResultCompletionIdentity, digest: string, via: Via): Promise<void>;
  saveLedger(): Promise<void>;
  saveArchive(): Promise<void>;
  notice(coordinatorId: string, result?: 'unavailable' | WakeNotice): boolean | void;
  saveStateChanged?(): void;
  /** One fixed category per source of the recovery reminder, for the log. Never content, a path or a key. */
  logRecoveryWarning?(coordinatorId: string, source: RecoveryWarningSource): void;
  recoveryReady?(coordinatorId: string, results: readonly AsyncDelegationResult[]): void;
}

export type RecoveryWarningSource = 'closed-result-reclaim' | 'legacy-identity' | 'reservation-refused' | 'settlement-refused'
  | 'retained-save-failed' | 'prepared-save-failed' | 'prepared-save-pending' | 'storage-queue-error' | 'body-unavailable'
  | 'handoff-marker-write' | 'handoff-marker-read';

/**
 * v0.9.99: how long a delivery's recovery save may stay pending, from the moment its work is created, before the
 * person is told recovery is unavailable or still saving. A save that is merely slow under disk load (the handoff
 * still waits 500 ms for it) is not reported; a failure is reported at once by the failure paths.
 */
export const RECOVERY_PENDING_NOTICE_MS = 30_000;
export type ResultSaveState = 'pending' | 'saved' | 'failed' | 'unavailable';

/** Actual host consumer. The mailbox owns delivery claims; the ledger owns identity and lifecycle.
 * Recovery failure never controls whether a worker can run. No background scheduler or second ownership lease. */
export class ResultDeliveryHost {
  private store?: DelegationResultBodyStore;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly rows = new Map<string, AsyncDelegationResult>();
  private readonly reservations = new Set<string>();
  private readonly held = new Set<string>();
  private readonly warned = new Set<string>();
  private readonly pendingNotices = new Set<string>();
  private readonly unavailable = new Set<string>();
  private readonly identities = new Map<string, ResultCompletionIdentity>();
  private readonly preparations = new Map<string, Promise<unknown>>();
  private readonly wakeBodySaves = new Map<string, Promise<ResultBodyFileRef>>();
  private readonly wakeFailures = new Set<string>();
  private readonly enforcementHeld = new Set<string>();
  private readonly pendingWakeNotices = new Map<string, Set<WakeNotice>>();
  /** v0.9.99: one recovery-pending deadline per preparation work, cleared when that work settles or on close. */
  private readonly recoveryDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly saveStates = new Map<string, { settledEventId: string; state: ResultSaveState; reminderFile?: ResultBodyFileRef }>();
  private closed = false;
  private recovery?: Promise<void>;
  /** v0.9.101 S4.1: open() has started the store and it has neither opened nor failed yet. */
  private storeOpening = false;
  /** v0.9.101 S4.1: settled results held in memory while the store opens, one per result, in the order they settled. */
  private readonly unsaved = new Map<string, { identity: ResultCompletionIdentity; key: string; attempted: boolean }>();
  private readonly mailbox: DelegationResultMailbox;
  constructor(private readonly port: ResultDeliveryHostPort) {
    this.mailbox = new DelegationResultMailbox({
      ownsCoordinator: id => { try { port.assertCurrent(); return !this.held.has(id); } catch { return false; } },
      currentCompletion: identity => this.current(identity),
      currentDelivery: (_context, identity) => this.current(identity),
      archive: async () => undefined, // Cached Memento state is not a durable body-deletion receipt.
      reportStorageError: () => {},
    });
  }
  private current(identity: ResultCompletionIdentity): boolean {
    return !this.held.has(identity.coordinatorId) && this.ownsCurrentResult(identity);
  }
  private currentForRecord(identity: ResultCompletionIdentity): boolean {
    return !this.closed && this.ownsCurrentResult(identity, true) && !this.closedByLedger(identity);
  }
  private ownsCurrentResult(identity: ResultCompletionIdentity, recordingDelivery = false): boolean {
    try {
      this.port.assertCurrent();
      const current = recordingDelivery
        ? this.port.ledger.resultIdentityForDeliveryRecord(identity.coordinatorId, identity.ref.handle)
        : this.port.ledger.resultIdentity(identity.coordinatorId, identity.ref.handle);
      return this.port.owns(identity.coordinatorId, identity.ref.handle)
        && !!current && current.ref.revision === identity.ref.revision && current.attemptId === identity.attemptId
        && current.settledEventId === identity.settledEventId;
    } catch { return false; }
  }
  private warn(id: string, source: RecoveryWarningSource, identity?: ResultCompletionIdentity): void {
    try { this.port.logRecoveryWarning?.(id, source); } catch { /* The log never decides what the person is told. */ }
    if (identity && this.port.saveStateChanged) {
      if (source === 'prepared-save-pending') {
        this.noteSave(identity, 'pending');
        return;
      }
      const alreadyFailed = this.saveState(id, identity.ref.handle, identity.settledEventId) === 'failed';
      this.noteSave(identity, 'failed');
      if (alreadyFailed || this.port.notice(id) !== false) return;
    }
    this.tell(id);
  }
  private noteSave(identity: ResultCompletionIdentity, state: ResultSaveState, reminderFile?: ResultBodyFileRef): void {
    if (this.closed || !this.current(identity)) return;
    const key = JSON.stringify([identity.coordinatorId, identity.ref.handle]);
    const previous = this.saveStates.get(key);
    this.saveStates.delete(key);
    this.saveStates.set(key, { settledEventId: identity.settledEventId, state,
      reminderFile: reminderFile ?? (previous?.settledEventId === identity.settledEventId ? previous.reminderFile : undefined) });
    if (this.saveStates.size > 512) this.saveStates.delete(this.saveStates.keys().next().value!);
    try { this.port.saveStateChanged?.(); } catch { /* Presentation cannot affect persistence. */ }
  }
  saveState(coordinatorId: string, handle: string, settledEventId: string): ResultSaveState | undefined {
    const entry = this.saveStates.get(JSON.stringify([coordinatorId, handle]));
    return entry?.settledEventId === settledEventId ? entry.state : undefined;
  }

  private reminderBody(coordinatorId: string, ref: ResultRef) {
    const identity = this.port.ledger.resultIdentity(coordinatorId, ref.handle);
    if (this.closed || !this.store || !identity || identity.ref.revision !== ref.revision || !this.ownsCurrentResult(identity)) return undefined;
    const saved = this.saveStates.get(JSON.stringify([coordinatorId, ref.handle]));
    if (saved?.settledEventId !== identity.settledEventId || !saved.reminderFile) return undefined;
    return { identity, file: saved.reminderFile };
  }

  hasSavedReminderResult(coordinatorId: string, ref: ResultRef): boolean {
    return !!this.reminderBody(coordinatorId, ref);
  }

  async readSavedReminderResult(coordinatorId: string, ref: ResultRef): Promise<string | undefined> {
    const entry = this.reminderBody(coordinatorId, ref);
    if (!entry || !this.store) return undefined;
    const text = await this.store.read(entry.file);
    const current = this.reminderBody(coordinatorId, ref);
    return current?.file === entry.file && current.identity.attemptId === entry.identity.attemptId ? text : undefined;
  }
  private tell(id: string): void {
    if (this.warned.has(id)) return;
    if ((this.unavailable.has(id) ? this.port.notice(id, 'unavailable') : this.port.notice(id)) === false) this.pendingNotices.add(id);
    else { this.warned.add(id); this.pendingNotices.delete(id); }
  }
  private tellWake(id: string, notice: WakeNotice): void {
    if (this.port.notice(id, notice) !== false) return;
    const pending = this.pendingWakeNotices.get(id) ?? new Set<WakeNotice>();
    pending.add(notice);
    this.pendingWakeNotices.set(id, pending);
  }
  flushWakeNotices(): void {
    for (const [id, notices] of [...this.pendingWakeNotices]) {
      this.pendingWakeNotices.delete(id);
      for (const notice of notices) this.tellWake(id, notice);
    }
  }
  private enqueue<T>(id: string, action: () => Promise<T>): Promise<T | undefined> {
    const trace = taskTiming('persistence-enqueue');
    const next = this.tail.then(async () => {
      trace?.('persistence-start');
      try { return await action(); } finally { trace?.('persistence-end'); }
    }).catch(() => { this.warn(id, 'storage-queue-error'); return undefined; });
    this.tail = next; return next;
  }
  /** Optional recovery must not keep extension activation waiting on a hung storage device. */
  async open(): Promise<void> {
    this.storeOpening = true; this.recovery = this.recoverStorage(); await this.withinRecoveryBudget(this.recovery);
  }
  private async recoverStorage(): Promise<void> {
    // Every result whose body this recovery found, restored or not: a delivered one is not restored, and it is not lost.
    const found = new Set<string>();
    const { ledger } = this.port;
    try {
      const recoveredKeys = new Set<string>();
      const adopted = ledger.batchChanges(() => {
        let changed = false;
        for (const { coordinatorId, handle } of ledger.delegationRunRefs()) {
          changed = ledger.adoptSettledResultOwner(coordinatorId, handle) || changed;
          const identity = ledger.resultIdentity(coordinatorId, handle);
          if (identity) this.identities.set(resultMailboxKey(identity.coordinatorId, identity.ref), identity);
        }
        return changed;
      });
      if (adopted) await this.port.saveLedger();
      this.store = await DelegationResultBodyStore.open({ storageUri: this.port.storageUri, workspaceId: this.port.workspaceId,
        assertCurrent: key => {
          this.port.assertCurrent(); const identity = key && this.identities.get(key);
          if (key && (!identity || !this.current(identity))) throw new Error('Result owner changed');
        }, reservations: () => [...new Set([...this.reservations, ...this.wakeBodySaves.keys()])] });
      this.storeOpened();
      for (const archived of this.port.persistence.archivedResultBodies()) {
        try { await this.reclaimClosed(archived); }
        catch { this.warn(archived.coordinatorId, 'closed-result-reclaim'); }
      }
      const legacy = this.port.persistence.loadPendingDelegationResults();
      if (legacy.length) {
        ledger.batchChanges(() => {
          for (const row of legacy) {
            const identity = ledger.adoptLegacyResultIdentity(row.coordinatorId, row.handle, row.ref);
            if (!identity || !this.current(identity)) { this.warn(row.coordinatorId, 'legacy-identity'); continue; }
            this.reserve(row.coordinatorId, row.handle);
            this.mailbox.settle(identity, row.outcome?.status === 'failed' ? 'failed' : 'ready', row.text, this.port.archive(identity, row.text));
            recoveredKeys.add(resultMailboxKey(row.coordinatorId, identity.ref));
          }
        });
        await this.port.saveArchive(); await this.port.saveLedger();
        await this.port.persistence.migratePendingResultMailbox(this.store, row => {
          const identity = this.port.ledger.resultIdentity(row.coordinatorId, row.handle);
          return identity && this.mailbox.lookup(row.coordinatorId, identity.ref);
        }, () => this.port.assertCurrent());
        this.reservations.clear();
      }
      for (const key of this.port.persistence.loadResultMailboxIndex() ?? []) {
        const entry = await this.port.persistence.readResultMailboxEntry(key, this.store, () => this.port.assertCurrent());
        if (!entry?.body || !this.current(entry) || entry.conflict) continue;
        found.add(key);
        const delivered = this.port.deliveryReceipt(entry, entry.body.sourceDigest);
        const delegation = this.port.ledger.resultDeliveryFacts(entry.ref.handle, entry.ref.revision);
        let handoffStarted = false;
        try { handoffStarted = await this.store.hasHandoffStarted(entry, entry.body.sourceDigest); }
        catch {
          this.port.logRecoveryWarning?.(entry.coordinatorId, 'handoff-marker-read');
          handoffStarted = true; // A failed exact lookup is insufficient evidence to replay this body.
        }
        if (!this.current(entry) || this.closed) continue;
        const file = { key, bytes: entry.body.bytes, sha256: createHash('sha256').update(entry.body.text).digest('hex') };
        if (handoffStarted && !delivered) {
          // Keep custody for exact closure without making the body available to any recovered claimant.
          this.mailbox.restore(entry);
          this.noteSave(entry, 'saved', file);
          ledger.resultRecovery(entry.coordinatorId, entry.ref.handle, 'delivery-unknown');
          this.tellWake(entry.coordinatorId, 'handoff-unconfirmed');
          continue;
        }
        if (delivered || entry.delivery === 'delivered' || entry.deliveryAttempted || delegation?.delivered
          || delegation?.recovery === 'delivery-unknown') {
          if (delivered && handoffStarted) this.mailbox.restore(entry); // Keep custody until exact closure.
          ledger.batchChanges(() => {
            if (delivered) ledger.recordDeliveryDelivered(entry.ref.handle, delivered.via, delivered.observedAt, entry);
            else this.noteSave(entry, 'saved', file);
            ledger.resultRecovery(entry.coordinatorId, entry.ref.handle, delivered ? undefined : 'delivery-unknown');
          });
          continue; // An intent without a recovered marker is unknown; never blindly replay it.
        }
        if (this.mailbox.restore(entry) || recoveredKeys.has(key)) {
          recoveredKeys.add(key);
          if (delegation) this.rows.set(key, { handle: entry.ref.handle, ref: delegation.agentId, text: entry.body.text, resultRevision: entry.ref.revision,
            restoredProvenance: { source: 'result-mailbox', attemptId: entry.attemptId, ...(delegation.settledAt ? { observedAt: delegation.settledAt } : {}) } });
          ledger.resultRecovery(entry.coordinatorId, entry.ref.handle, undefined);
        }
      }
      for (const id of new Set(this.mailbox.index().filter(row => recoveredKeys.has(row.key)).map(row => row.coordinatorId))) {
        const results = this.recover(id).filter(result => result.resultRevision
          && recoveredKeys.has(resultMailboxKey(id, { handle: result.handle, revision: result.resultRevision }))
          && this.canDeliver(id, result.handle, result.resultRevision));
        if (results.length) this.port.recoveryReady?.(id, results);
      }
    } catch { /* Optional recovery failure does not refuse ordinary task work. */ }
    if (this.storeOpening) this.dropUnsaved(); // The store did not open.
    await this.reconcileUnavailableResults(found);
  }

  /** v0.9.101 S4.1: the store is ready. Each result held for it is saved once, in the order it settled. */
  private storeOpened(): void {
    this.storeOpening = false;
    for (const [slot, item] of this.unsaved) void this.enqueue(item.identity.coordinatorId, async () => {
      if (this.unsaved.get(slot) !== item) return; // close() came first and reported it.
      this.unsaved.delete(slot);
      this.reservations.add(item.key); // A body is written only under its reservation, as on the ordinary path.
      await this.saveRetained(item.identity, item.key, item.attempted);
      // A decision made while the store was opening found nothing to archive; archive it now that it is saved.
      this.archiveDecided(item.identity.coordinatorId, item.identity.ref.handle);
    });
  }

  /** v0.9.101 S4.1: the store failed to open, or the host closed first. A held result is reported as a failed save. */
  private dropUnsaved(): void {
    this.storeOpening = false;
    const held = [...this.unsaved.values()]; this.unsaved.clear();
    let reported: string | undefined;
    this.port.ledger.batchChanges(() => {
      for (const { identity } of held) {
        // As at the ordinary save: a result that stopped being current, or was already handed over, owes no recovery.
        if (!this.current(identity) || this.mailbox.lookup(identity.coordinatorId, identity.ref)?.delivery === 'delivered') continue;
        this.port.ledger.resultRecovery(identity.coordinatorId, identity.ref.handle, 'recovery-data-not-saved');
        this.warn(identity.coordinatorId, 'retained-save-failed'); reported = identity.coordinatorId;
      }
    });
    if (reported) void this.enqueue(reported, () => this.port.saveLedger());
  }

  /**
   * v0.9.100: a result the ledger still calls collectable, whose body nothing here holds, cannot be handed over now.
   * Keeping it collectable would promise a wake that cannot come. Whether its save failed or its file could not be read
   * is one rule: its run stays open until a later reload reads it, the coordinator decides on it, or Stop.
   */
  private async reconcileUnavailableResults(found: ReadonlySet<string>): Promise<void> {
    try {
      const { ledger } = this.port;
      const changed = ledger.batchChanges(() => {
        let unavailable = false;
        for (const { coordinatorId, handle } of ledger.resultsAwaitingCollection()) {
          const identity = ledger.resultIdentity(coordinatorId, handle);
          if (!identity || !this.current(identity) || this.mailbox.lookup(coordinatorId, identity.ref)
            || found.has(resultMailboxKey(coordinatorId, identity.ref))) continue;
          ledger.resultRecovery(coordinatorId, handle, 'body-unavailable');
          this.unavailable.add(coordinatorId);
          this.warn(coordinatorId, 'body-unavailable');
          unavailable = true;
        }
        return unavailable;
      });
      if (changed) await this.port.saveLedger();
    } catch { /* The next reload reconciles again. */ }
  }

  private async reclaimClosed(entry: import('../../state/ResultMailboxMetadata').ResultMailboxMetadata): Promise<void> {
    if (!this.store || !entry.body?.location) return;
    const assertClosed = () => {
      this.port.assertCurrent();
      if (!this.port.owns(entry.coordinatorId, entry.ref.handle) || !this.closedByLedger(entry)
        || this.port.persistence.loadResultMailboxIndex()?.includes(entry.key)) throw new Error('Archive scope changed');
    };
    assertClosed();
    // The host has archived and decided/closed this result. Journal retention and editor process identity
    // are not extra deletion authorities: they made ordinary window reloads permanently exhaust recovery.
    await this.store.reclaimHandoffStarted(entry, entry.body.sourceDigest, assertClosed);
    await this.store.reclaimArchived(entry.body.file, { assertClosed });
    // An already absent body is also reclaimed (e.g. a crash between unlink and metadata cleanup).
    await this.port.persistence.forgetReclaimedResult(entry.key, assertClosed);
    // A directory opened at quota skips its publish probe and is initially read-only. Once reclaiming
    // creates room, restore write capability too; deleting files alone must not leave recovery disabled.
    if (this.store.readOnly) await this.store.checkAdmission();
  }
  private async withinRecoveryBudget(work: Promise<unknown>): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work.then(() => true, () => false), new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 500);
    })]); } finally { if (timer) clearTimeout(timer); }
  }
  private closedByLedger(identity: ResultCompletionIdentity): boolean {
    const task = this.port.ledger.resultDeliveryFacts(identity.ref.handle, identity.ref.revision, identity.coordinatorId);
    const result = task?.result;
    if (!result || result.conflict || result.attemptId !== identity.attemptId || result.settledEventId !== identity.settledEventId) return false;
    return result.scope === 'closed'
      || (task?.reservedRevision ?? 0) > identity.ref.revision
      || !!result.decision && !['needs-rework', 'needs-human'].includes(result.decision);
  }

  archiveDecided(coordinatorId: string, handle: string): void {
    void this.enqueue(coordinatorId, async () => {
      if (!this.store) return;
      for (const item of this.mailbox.index().filter(row => row.coordinatorId === coordinatorId && row.ref.handle === handle)) {
        const entry = this.mailbox.lookup(coordinatorId, item.ref);
        if (!entry?.body || entry.conflict || !this.closedByLedger(entry)) continue;
        await this.port.saveArchive(); await this.port.saveLedger();
        const current = () => { this.port.assertCurrent(); if (!this.port.owns(coordinatorId, handle) || !this.closedByLedger(entry)) throw new Error('Archive changed'); };
        if (await this.port.persistence.retireArchivedResult(item.key, 'host-archive', current)) {
          this.mailbox.forgetArchived(coordinatorId, item.ref, entry.body.sourceDigest);
          this.rows.delete(item.key);
          this.wakeFailures.delete(item.key);
          this.preparations.delete(item.key); this.identities.delete(item.key);
          const archived = this.port.persistence.archivedResultBodies().find(row => row.key === item.key);
          if (archived) await this.reclaimClosed(archived);
        }
      }
    });
  }
  reserve(coordinatorId: string, handle: string): void {
    const identity = this.port.ledger.resultIdentity(coordinatorId, handle);
    if (!identity || !this.current(identity)) return;
    const result = this.mailbox.reserve(identity);
    if (result === 'reserved' || result === 'existing') this.identities.set(resultMailboxKey(coordinatorId, identity.ref), identity);
    if (result === 'reserved') this.reservations.add(resultMailboxKey(coordinatorId, identity.ref));
    else if (result !== 'existing') this.warn(coordinatorId, 'reservation-refused');
  }
  recover(coordinatorId: string): AsyncDelegationResult[] {
    return [...this.rows.entries()].filter(([key]) => {
      const row = this.mailbox.index().find(item => item.key === key);
      return row?.coordinatorId === coordinatorId && !this.isHeld(coordinatorId);
    }).map(([, result]) => ({ ...result }));
  }
  canDeliver(coordinatorId: string, handle: string, revision?: number): boolean {
    return this.deliverableIdentity(coordinatorId, handle, revision) !== undefined;
  }
  canCollect(coordinatorId: string, handle: string, revision?: number): boolean {
    if (revision !== undefined) return this.canDeliver(coordinatorId, handle, revision);
    if (this.closed || this.isHeld(coordinatorId) || this.port.ledger.pmTaskFollowUpBlocked(coordinatorId, handle)) return false;
    // With no revision there is no custody to claim. A numbered or terminal ledger entry cannot use this fallback.
    const facts = this.port.ledger.resultDeliveryFacts(handle, 0, coordinatorId);
    try {
      this.port.assertCurrent();
      return !facts || (this.port.owns(coordinatorId, handle) && facts.reservedRevision === undefined && !facts.delivered && !facts.recovery);
    } catch { return false; }
  }
  private deliverableIdentity(coordinatorId: string, handle: string, revision?: number): ResultCompletionIdentity | undefined {
    if (this.closed || this.enforcementHeld.has(coordinatorId) || this.port.ledger.pmTaskFollowUpBlocked(coordinatorId, handle)) return;
    const identity = this.port.ledger.resultIdentity(coordinatorId, handle);
    if (!identity || revision !== undefined && identity.ref.revision !== revision || !this.current(identity)) return;
    const entry = this.mailbox.lookup(coordinatorId, identity.ref);
    const row = this.port.ledger.resultDeliveryFacts(handle, identity.ref.revision, coordinatorId);
    const result = row?.result;
    if (result?.scope === 'suspended' || result?.scope === 'closed' || result?.decision || row?.delivered) return;
    // In a live prepare the body is still offered. On an uncertain reload only the mailbox retains it for closure.
    if (row?.recovery === 'delivery-unknown' && !this.rows.has(resultMailboxKey(coordinatorId, identity.ref))) return;
    if (!entry || entry.delivery === 'pending' && !entry.conflict) return identity;
  }
  retain(coordinatorId: string, result: AsyncDelegationResult): number | undefined {
    const identity = this.port.ledger.resultIdentity(coordinatorId, result.handle);
    if (!identity || !this.current(identity)) return;
    this.reserve(coordinatorId, result.handle);
    const location = this.port.archive(identity, result.text);
    const state = result.outcome?.status === 'failed' ? 'failed' : 'ready';
    this.port.ledger.recordResultSettlement(identity, state);
    // v0.9.106: a review's numbered findings, joined to this settlement by host identities (the ledger checks them).
    if (result.reviewReport) this.port.ledger.recordReviewSet(identity, result.reviewReport);
    const settled = this.mailbox.settle(identity, state, result.text, location);
    if (settled !== 'settled' && settled !== 'duplicate') { this.warn(coordinatorId, 'settlement-refused'); return identity.ref.revision; }
    const key = resultMailboxKey(coordinatorId, identity.ref);
    if (settled === 'duplicate' && this.rows.has(key)) return identity.ref.revision;
    this.rows.set(key, { ...result, resultRevision: identity.ref.revision });
    void this.enqueue(coordinatorId, () => this.saveRetained(identity, key));
    return identity.ref.revision;
  }
  /** `attempted`: a handoff of this result began while it was held, so it is saved marked as `prepare()` marks it. */
  private async saveRetained(identity: ResultCompletionIdentity, key: string, attempted = false): Promise<void> {
    const { coordinatorId } = identity;
    try {
      const entry = this.mailbox.lookup(coordinatorId, identity.ref);
      await this.port.saveArchive();
      // v0.9.101 S4.1: the store is still opening. Hold the result and save it when the store opens; report nothing yet.
      if (entry && !this.store && this.storeOpening && !this.closed && this.current(identity)) this.hold(identity, key);
      else {
        const saved = !!entry && !!this.store && this.current(identity) && !!await this.port.persistence.saveResultMailboxEntry(
          attempted ? { ...entry, deliveryAttempted: true } : entry, this.store, () => { if (!this.current(identity)) throw new Error('stale result'); });
        // A result that stopped being the current one while this waited owes no recovery: nothing can be lost by not saving it.
        if (!saved && this.current(identity)) {
          this.port.ledger.resultRecovery(coordinatorId, identity.ref.handle, 'recovery-data-not-saved');
          this.warn(coordinatorId, 'retained-save-failed', identity);
        }
      }
      await this.port.saveLedger();
    } finally { this.reservations.delete(key); }
  }
  /** A later revision of the same result replaces the earlier one, which is no longer current and owes nothing. */
  private hold(identity: ResultCompletionIdentity, key: string): void {
    const slot = JSON.stringify([identity.coordinatorId, identity.ref.handle]);
    this.unsaved.delete(slot); this.unsaved.set(slot, { identity, key, attempted: false });
  }
  /** The wake lane uses the synced body store without waiting on the Memento persistence queue. */
  async prepareWake(coordinatorId: string, result: AsyncDelegationResult): Promise<boolean> {
    const { handle, resultRevision } = result;
    const identity = this.port.ledger.resultIdentity(coordinatorId, handle);
    if (!identity || resultRevision !== undefined && identity.ref.revision !== resultRevision) return false;
    const key = resultMailboxKey(coordinatorId, identity.ref);
    const row = this.rows.get(key);
    const body = this.mailbox.lookup(coordinatorId, identity.ref)?.body;
    const eligible = () => !this.closed && this.rows.get(key) === row && this.current(identity)
      && this.canDeliver(coordinatorId, handle, identity.ref.revision);
    if (!body || row?.text !== result.text || this.wakeFailures.has(key) || !eligible()) return false;
    if (this.storeOpening) await this.recovery;
    if (!eligible()) return false;
    let file: ResultBodyFileRef;
    try {
      if (!this.store) throw new Error('Result storage unavailable');
      // Keep the body in the same custody as the marker even while archive or mailbox metadata is saving.
      // The store verifies an already published body and writes it only if it is missing.
      let saving = this.wakeBodySaves.get(key);
      if (!saving) {
        saving = this.store.write(key, body.text).finally(() => this.wakeBodySaves.delete(key));
        this.wakeBodySaves.set(key, saving);
      }
      file = await saving;
      if (!eligible()) return false;
      await this.store.writeHandoffStarted(identity, body.sourceDigest);
    } catch {
      if (eligible() && !this.wakeFailures.has(key)) {
        this.wakeFailures.add(key);
        this.port.logRecoveryWarning?.(coordinatorId, 'handoff-marker-write');
        this.tellWake(coordinatorId, 'handoff-save-failed');
      }
      return false;
    }
    if (!eligible()) return false;
    this.noteSave(identity, 'saved', file);
    // Recovery uses the durable marker after restart. A live wake stays pending until delivery
    // so an intervening PM reply leaves its run open.
    return eligible();
  }
  /** Await before the synchronous handoff. A crash in the gap becomes delivery-unknown, not a duplicate. */
  async prepare(coordinatorId: string, handle: string, revision?: number): Promise<void> {
    if (this.enforcementHeld.has(coordinatorId)) return;
    const identity = this.port.ledger.resultIdentity(coordinatorId, handle);
    const entry = identity && this.mailbox.lookup(coordinatorId, identity.ref);
    if (!identity || revision !== undefined && identity.ref.revision !== revision || !entry || entry.delivery !== 'pending'
      || entry.conflict || !this.current(identity)) return;
    this.port.ledger.resultRecovery(coordinatorId, handle, 'delivery-unknown');
    const key = resultMailboxKey(coordinatorId, identity.ref);
    let work = this.preparations.get(key);
    if (!work) {
      work = this.enqueue(coordinatorId, async () => {
        this.reservations.add(key);
        try {
          await this.port.saveLedger();
          // v0.9.101 S4.1: a result held for a store still opening is saved, marked as handed over, when the store opens.
          const waiting = this.unsaved.get(JSON.stringify([coordinatorId, handle]));
          if (waiting?.key === key) { waiting.attempted = true; if (!this.store) return; }
          const saved = this.store && await this.port.persistence.saveResultMailboxEntry({ ...entry, deliveryAttempted: true }, this.store,
            () => { if (!this.current(identity)) throw new Error('stale result'); });
          if (!saved && this.current(identity)) this.warn(coordinatorId, 'prepared-save-failed', identity);
          if (saved && this.saveState(coordinatorId, handle, identity.settledEventId)) this.noteSave(identity, 'saved');
        } catch (error) {
          if (!this.port.saveStateChanged) throw error;
          if (this.current(identity)) this.warn(coordinatorId, 'prepared-save-failed', identity);
        } finally { this.reservations.delete(key); }
      }); this.preparations.set(key, work);
      const pending = work;
      // The deadline counts from the work's creation, so time queued behind earlier work counts too. It can only fire
      // while the work is pending: settling and close() both clear it.
      if (!this.closed) {
        const deadline = setTimeout(() => this.warn(coordinatorId, 'prepared-save-pending', identity), RECOVERY_PENDING_NOTICE_MS);
        (deadline as { unref?: () => void }).unref?.();
        this.recoveryDeadlines.set(key, deadline);
      }
      void work.finally(() => {
        if (this.preparations.get(key) === pending) this.preparations.delete(key);
        const deadline = this.recoveryDeadlines.get(key);
        if (deadline) { clearTimeout(deadline); this.recoveryDeadlines.delete(key); }
      });
    }
    // The handoff still waits up to 500 ms for the save. A save still pending then is not reported here: the deadline
    // above reports one still pending at 30 s, and a failed save is reported by its own path.
    await this.withinRecoveryBudget(work);
  }
  delivered(coordinatorId: string, handle: string, via: Via, revision?: number): void {
    this.claim(coordinatorId, handle, via, revision)?.('sent');
  }

  claimCollection(coordinatorId: string, handle: string, via: Exclude<Via, 'auto-wake'>, revision?: number): boolean {
    if (revision === undefined) return this.canCollect(coordinatorId, handle);
    const identity = this.deliverableIdentity(coordinatorId, handle, revision);
    if (!identity) return false;
    if (this.mailbox.lookup(coordinatorId, identity.ref)) return this.claim(coordinatorId, handle, via, revision)?.('sent') ?? false;
    // Capacity kept the body in TeamTools. Record its exact handoff without creating a mailbox entry.
    this.port.ledger.recordDeliveryDelivered(handle, via, undefined, identity);
    return true;
  }

  claim(coordinatorId: string, handle: string, via: Via, revision?: number): import('../../session/SessionManager').ResultHandover | undefined {
    const identity = this.deliverableIdentity(coordinatorId, handle, revision);
    if (!identity) return;
    const token = this.mailbox.tryClaim(coordinatorId, identity.ref, via, { coordinatorId, sessionId: coordinatorId, requestId: identity.settledEventId });
    if (!token) return;
    return outcome => {
      if (outcome === 'released') return this.mailbox.releaseClaim(token);
      if (!this.mailbox.ackDelivery(token)) return false;
      this.recordClaimDelivery(identity, via);
      return true;
    };
  }

  private recordClaimDelivery(identity: ResultCompletionIdentity, via: Via): void {
    const { coordinatorId, ref: { handle } } = identity;
    this.rows.delete(resultMailboxKey(coordinatorId, identity.ref));
    // The live handoff is confirmed even when the recovery journal is still saving.
    if (this.port.ledger.inspectTaskStatus(coordinatorId, [handle])[0]?.result?.recovery === 'delivery-unknown') {
      this.port.ledger.resultRecovery(coordinatorId, handle, undefined);
    }
    void this.enqueue(coordinatorId, async () => {
      const entry = this.mailbox.lookup(coordinatorId, identity.ref);
      if (!entry?.body || !this.currentForRecord(identity)) return;
      await this.port.recordDelivery(identity, entry.body.sourceDigest, via);
      if (!this.currentForRecord(identity)) return;
      if (this.store) await this.port.persistence.saveResultMailboxEntry(entry, this.store, () => { if (!this.current(identity)) throw new Error('stale result'); });
      if (this.currentForRecord(identity)) await this.port.saveLedger();
    });
  }
  holdForEnforcement(coordinatorId: string): void {
    if (!this.closed) this.enforcementHeld.add(coordinatorId);
  }

  resumeEnforcement(coordinatorId: string): void {
    if (this.enforcementHeld.delete(coordinatorId) && !this.held.has(coordinatorId)) {
      this.port.recoveryReady?.(coordinatorId, this.recover(coordinatorId));
    }
  }

  resumeDirected(coordinatorId: string): void {
    const released = this.enforcementHeld.delete(coordinatorId);
    this.scope(coordinatorId, 'explicit-resume', false, released);
  }

  async resumeOnStart(coordinatorId: string, stillAllowed: () => boolean): Promise<void> {
    await this.recovery;
    if (!this.closed && !this.isHeld(coordinatorId) && stillAllowed()) this.scope(coordinatorId, 'explicit-resume');
  }

  /** `turnStopped`: this Stop ended a running turn of the coordinator, the one Stop the reminder says closes a result with no body. */
  scope(coordinatorId: string, cause: ResultScopeEvent['cause'], turnStopped = false, offerOnResume = false): void {
    if (this.pendingNotices.has(coordinatorId)) this.tell(coordinatorId);
    if (cause === 'explicit-resume') this.held.delete(coordinatorId); else this.held.add(coordinatorId);
    const items = this.mailbox.index().filter(row => row.coordinatorId === coordinatorId);
    const resuming = cause === 'explicit-resume' && items.some(item =>
      this.port.ledger.resultDeliveryFacts(item.ref.handle, item.ref.revision, coordinatorId)?.result?.scope === 'suspended');
    const closesUnavailable = cause === 'coordinator-stopped' ? turnStopped : cause !== 'explicit-resume';
    const closed = closesUnavailable ? this.port.ledger.closeUnavailableResults(coordinatorId, cause) : 0;
    for (const handle of new Set(items.map(item => item.ref.handle))) {
      this.port.ledger.resultScope(coordinatorId, handle, { cause, state: cause === 'explicit-resume' ? 'reopened'
        : cause === 'coordinator-stopped' ? 'suspended' : 'closed', recordedAt: new Date().toISOString(), by: 'host-lifecycle' });
    }
    if (items.length || closed) void this.enqueue(coordinatorId, () => this.port.saveLedger());
    if (resuming || offerOnResume) this.port.recoveryReady?.(coordinatorId, this.recover(coordinatorId));
    if (cause !== 'explicit-resume' && cause !== 'coordinator-stopped') {
      this.enforcementHeld.delete(coordinatorId);
      for (const item of items) this.archiveDecided(coordinatorId, item.ref.handle);
    }
  }
  /** v0.9.99: Stop has stopped or suspended this coordinator until the person resumes it. */
  isHeld(coordinatorId: string): boolean { return this.held.has(coordinatorId) || this.enforcementHeld.has(coordinatorId); }
  async drain(): Promise<void> { await this.recovery; await this.tail; }
  /** v0.9.99: the owner is going away. Clears every recovery-pending deadline; a late one never warns. */
  close(): void {
    this.closed = true;
    for (const deadline of this.recoveryDeadlines.values()) clearTimeout(deadline);
    this.recoveryDeadlines.clear();
    this.dropUnsaved(); // v0.9.101 S4.1: nothing held is saved after close.
  }
}

export const resultTextDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Compare only the closed host identity, not JSON property order or extra recovery-body fields. */
export function resultDeliveryMarkerMatches(message: Message, identity: ResultCompletionIdentity, digest: string): boolean {
  const marker = message.payload.metadata?.resultDelivery as ResultCompletionIdentity | undefined;
  return message.from === 'unode' && message.to === identity.coordinatorId && message.type === 'system.heartbeat'
    && marker?.coordinatorId === identity.coordinatorId && marker.ref?.handle === identity.ref.handle
    && marker.ref.revision === identity.ref.revision && marker.attemptId === identity.attemptId
    && marker.settledEventId === identity.settledEventId && message.payload.metadata?.sourceDigest === digest;
}

export function recoveredResultDelivery(messages: readonly Message[], identity: ResultCompletionIdentity, digest: string): DeliveryReceipt | undefined {
  for (const message of messages) {
    const via = message.payload.metadata?.via;
    if ((via === 'auto-wake' || via === 'collect-ready' || via === 'blocking-tool')
      && Number.isFinite(Date.parse(message.timestamp)) && resultDeliveryMarkerMatches(message, identity, digest)) {
      return { via, observedAt: message.timestamp };
    }
  }
  return undefined;
}

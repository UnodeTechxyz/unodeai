import { createHash } from 'node:crypto';
import { isDeepStrictEqual, TextDecoder } from 'node:util';
import { unverifiableAdminPolicy, validateAdminPolicy, type AdminPolicyState } from './AdminPolicy';
import type { AdminPolicyAdapter, PolicyRead } from './AdminPolicyAdapter';
import { linuxAdminPolicyAdapter } from './LinuxAdminPolicyAdapter';
import { macAdminPolicyAdapter } from './MacAdminPolicyAdapter';
import { windowsAdminPolicyAdapter } from './WindowsAdminPolicyAdapter';

// Unchanged non-unmanaged state gets a forced ownership recheck at most once
// per minute (two probes per successful verification). The normal five-second
// poll still checks chain/file identity; an outstanding read may delay a poll.
const OWNERSHIP_RECHECK_MS = 60_000;
const NOT_READ = Object.freeze({ kind: 'not-read' } as const);

export function createAdminPolicyAdapter(applicationRoot: string, platform = process.platform): AdminPolicyAdapter {
  switch (platform) {
    case 'win32': return windowsAdminPolicyAdapter(applicationRoot);
    case 'darwin': return macAdminPolicyAdapter();
    case 'linux': return linuxAdminPolicyAdapter();
    default: return {
      read: async () => ({ kind: 'unsupported', reason: 'Admin policy not supported on this platform' }),
    };
  }
}

/** Editor-independent snapshot publisher. A poll watches even an initially absent directory or atomic replacement.
 * Polls are hints only: callers must await refresh() at each authoritative decision boundary.
 */
export class AdminPolicyLoader {
  private snapshot: AdminPolicyState | typeof NOT_READ = NOT_READ;
  private pending?: Promise<AdminPolicyState>;
  private outstanding = 0;
  private timer?: ReturnType<typeof setInterval>;
  private intervalMs = 5000;
  private readonly listeners = new Set<(state: AdminPolicyState) => void>();

  constructor(private readonly adapter: AdminPolicyAdapter) {}

  get state(): AdminPolicyState | typeof NOT_READ {
    return this.snapshot;
  }

  get decisionState(): AdminPolicyState {
    if (this.snapshot.kind === 'not-read') throw new Error('Organization policy has not been read.');
    return this.snapshot;
  }

  /** Serialize a fresh read for each authoritative decision. */
  refresh(reverify = false): Promise<AdminPolicyState> {
    return this.enqueueRead(reverify, false);
  }

  /** Initialization from a surface may join a decision's in-flight read. */
  async ensureRead(): Promise<void> {
    if (this.snapshot.kind === 'not-read') await (this.pending ?? this.refresh());
  }

  private enqueueRead(reverify: boolean, backgroundPoll: boolean): Promise<AdminPolicyState> {
    this.outstanding++;
    const next = (this.pending ?? Promise.resolve()).then(async () => {
      let result: PolicyRead;
      try {
        result = await this.adapter.read(reverify, backgroundPoll);
      } catch {
        result = { kind: 'unverifiable', reason: 'Policy read failed' };
      }
      const state = this.resolve(result);
      if (!isDeepStrictEqual(state, this.snapshot)) {
        this.snapshot = Object.freeze(state);
        for (const listener of this.listeners) {
          try { listener(this.snapshot); } catch { /* A subscriber must not break publication. */ }
        }
      }
      this.startPolling();
      return this.decisionState;
    }).finally(() => { this.outstanding--; });
    this.pending = next;
    return next;
  }

  /** Subscribe now. Poll only once the first decision or interaction has obtained a snapshot. */
  watch(onChange: (state: AdminPolicyState) => void, intervalMs = 5000): () => void {
    if (this.listeners.size === 0) this.intervalMs = intervalMs;
    this.listeners.add(onChange);
    this.startPolling();
    return () => {
      this.listeners.delete(onChange);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
  }

  private startPolling(): void {
    if (this.timer || !this.listeners.size || this.snapshot.kind === 'not-read') return;
    let lastRecheck = performance.now();
    this.timer = setInterval(() => {
      if (this.outstanding !== 0) return;
      const now = performance.now();
      // Absence with no trusted snapshot needs no periodic ACL probe. A new
      // directory/file changes chain identity; file ChangeTime (ctimeNs on
      // Windows) also invalidates cached reads. Recheck parent protection and
      // retry verification failures on the slower cadence for managed state.
      const reverify = this.snapshot.kind !== 'unmanaged' && now - lastRecheck >= OWNERSHIP_RECHECK_MS;
      if (reverify || this.snapshot.kind === 'unmanaged') lastRecheck = now;
      void this.enqueueRead(reverify, true);
    }, this.intervalMs);
    this.timer.unref();
  }

  private resolve(result: PolicyRead): AdminPolicyState {
    if (result.kind === 'unsupported') return { kind: 'unmanaged', reason: result.reason };
    if (result.kind === 'absent') {
      if (result.verified || this.snapshot.kind === 'not-read' || this.snapshot.kind === 'unmanaged' || this.snapshot.kind === 'unverifiable') return { kind: 'unmanaged' };
      return this.retainOrWarn('Policy removal could not be verified');
    }
    if (result.kind === 'unverifiable') return this.retainOrWarn(result.reason);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes));
    } catch {
      return this.retainOrWarn('Invalid policy JSON or encoding');
    }
    const validation = validateAdminPolicy(parsed);
    if (validation.kind === 'invalid') return this.retainOrWarn(validation.reason);
    return {
      kind: 'verified', policy: validation.policy,
      contentIdentity: createHash('sha256').update(result.bytes).digest('hex'),
    };
  }

  private retainOrWarn(reason: string): AdminPolicyState {
    if (this.snapshot.kind === 'verified' || this.snapshot.kind === 'retained') {
      return { kind: 'retained', policy: this.snapshot.policy, contentIdentity: this.snapshot.contentIdentity,
        reason: `Organization policy could not be verified; retaining last trusted revision: ${reason}` };
    }
    return unverifiableAdminPolicy(reason);
  }
}

import { SessionStatus } from '../types';

/** True when an Agent Builder edit must rebuild the live backend to pick up config changes. */
export function shouldRestartAfterAgentConfigEdit(status: SessionStatus): boolean {
  return status === 'idle' || status === 'running';
}

export function normalizeEpoch(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** Resolves when the operation settles or the timeout elapses. */
export function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

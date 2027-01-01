import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { RunLedger, RunRecord } from '../../observability/RunLedger';

type Snapshot = Map<string, string>;
type Check = { before: Snapshot; depth: number; operation?: string };
const checked = new Map<RunLedger, Check>();
const faults: string[] = [];
let checking = false;

// These queries only read stored records. Skip their final snapshot while still tracking
// depth so an internal lookup does not trigger the check. Check new methods by default.
const recordQueries = new Set<string>([
  'get',
  'retainedRunIds',
  'delegationRunRefs',
  'resultDeliveryFacts',
  'resultIdentity',
  'resultIdentityForDeliveryRecord',
  'inspectTaskStatus',
  'pmTaskFollowUpBlocked',
  'hasActiveDelegations',
  'hasOwedContinuations',
  'hasOpenAccessWaits',
  'hasOpenResultScopes',
] satisfies Array<keyof RunLedger>);

function snapshot(ledger: RunLedger): Snapshot {
  // Compare what storage sees, including removed IDs and ignoring undefined object fields.
  const live = (ledger as unknown as { records: RunRecord[] }).records;
  return new Map(live.map(record => [record.id, JSON.stringify(record)]));
}

function difference(before: Snapshot, after: Snapshot): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(id => {
    const previous = before.get(id);
    const current = after.get(id);
    if (previous === current) return false;
    // Parse only differing records. A change in object key order alone is not a change to the record.
    return previous === undefined || current === undefined
      || !isDeepStrictEqual(JSON.parse(previous), JSON.parse(current));
  });
}

function state(ledger: RunLedger): Check {
  let check = checked.get(ledger);
  if (!check) {
    check = { before: snapshot(ledger), depth: 0 };
    checked.set(ledger, check);
  }
  return check;
}

function checkEnd(ledger: RunLedger, check: Check, operation: string): void {
  const after = snapshot(ledger);
  for (const id of difference(check.before, after)) {
    const before = JSON.parse(check.before.get(id) ?? '{}');
    const current = JSON.parse(after.get(id) ?? '{}');
    const keys = [...new Set([...Object.keys(before), ...Object.keys(current)])]
      .filter(key => !isDeepStrictEqual(before[key], current[key]));
    faults.push(`${operation}: changed ${id} without an emit (${keys.join(', ')})`);
  }
  check.before = after;
}

beforeEach(() => { checking = true; });
afterEach(() => {
  checking = false;
  checked.clear();
  expect(faults.splice(0)).toEqual([]);
});

vi.mock('../../observability/RunLedger', async importOriginal => {
  const actual = await importOriginal<typeof import('../../observability/RunLedger')>();
  // Keep the real class and its instances. Observe each emit after the host's implicit closes
  // and before the batch or listeners receive its IDs. No test hooks in production.
  const prototype = actual.RunLedger.prototype as unknown as Record<string, unknown>;
  const publish = prototype.publishChange as (this: RunLedger, progress: boolean, ids: ReadonlySet<string>, ...details: unknown[]) => void;
  prototype.publishChange = function (this: RunLedger, progress: boolean, ids: ReadonlySet<string>, ...details: unknown[]) {
    if (!checking) return publish.call(this, progress, ids, ...details);
    const check = state(this);
    const after = snapshot(this);
    const actual = new Set(difference(check.before, after));
    for (const id of actual) {
      if (!ids.has(id)) faults.push(`${check.operation}: emit missing changed ID ${id}`);
    }
    for (const id of ids) {
      if (!actual.has(id)) faults.push(`${check.operation}: emit included unchanged ID ${id}`);
    }
    check.before = after;
    publish.call(this, progress, ids, ...details);
  };
  for (const name of Object.getOwnPropertyNames(prototype)) {
    if (['constructor', 'publishChange', 'snapshot'].includes(name)) continue;
    const operation = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    if (typeof operation !== 'function') continue;
    const readsRecords = recordQueries.has(name);
    prototype[name] = function (this: RunLedger, ...args: unknown[]) {
      if (!checking) return operation.apply(this, args);
      const check = state(this);
      if (check.depth++ === 0) check.operation = name;
      try {
        return operation.apply(this, args);
      } finally {
        if (--check.depth === 0 && !readsRecords) checkEnd(this, check, name);
      }
    };
  }
  return actual;
});

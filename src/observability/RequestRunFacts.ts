/*---------------------------------------------------------------------------------------------
 *  UnodeAi - request run facts (v0.9.94)
 *  What a request closeout says about the coordinated run its turn belongs to: the run's state and its
 *  tasks by state. A pure reading of one run record; it changes nothing and takes no text of a task.
 *--------------------------------------------------------------------------------------------*/
import type { RequestRunObservation } from './RequestCloseout';
import { MAX_REQUEST_COUNT, MAX_RUN_HANDLES, boundedObservations } from './RequestCloseoutBounds';
import type { PmCancellationStatus } from './PmTaskClosure';

const HANDLE = /^[A-Za-z0-9._:-]{1,128}$/;

/** The fields of a run this reads. A run record has them; a test can give just these. */
export interface RequestRunSource {
  id: string;
  status: 'open' | 'closed';
  delegations: ReadonlyArray<{
    handle: string;
    state: 'active' | 'settled' | 'cancelled' | 'interrupted';
    cancellation?: PmCancellationStatus;
  }>;
  refusedDispatches: ReadonlyArray<{ taskState?: 'no-executor' | 'policy-refused' | 'not-started' | 'needs-access' }>;
}

export function requestRunObservation(run: RequestRunSource): RequestRunObservation {
  const tasks = { active: 0, settled: 0, cancelled: 0, interrupted: 0 };
  const running: string[] = [];
  let userCancelled = 0;
  let unverifiedStops = 0;
  for (const delegation of run.delegations) {
    const { cancellation } = delegation;
    const state = cancellation ? 'cancelled' : delegation.state;
    tasks[state] = Math.min(MAX_REQUEST_COUNT, tasks[state] + 1);
    if (cancellation) userCancelled = Math.min(MAX_REQUEST_COUNT, userCancelled + 1);
    if (cancellation === 'unverified') unverifiedStops = Math.min(MAX_REQUEST_COUNT, unverifiedStops + 1);
    // A handle the record could not carry is counted with the tasks that are not listed.
    if (state === 'active' && HANDLE.test(delegation.handle) && !running.includes(delegation.handle)) running.push(delegation.handle);
  }
  // The handles name the tasks that run, one each. A repeated handle is counted as a task and listed once.
  const handles = boundedObservations(running, MAX_RUN_HANDLES);
  return {
    runId: run.id,
    state: run.status,
    tasks,
    ...(userCancelled > 0 ? { userCancelled, unverifiedStops } : {}),
    // v0.9.101 (H2a): work kept waiting for access was not refused.
    refusedDispatches: Math.min(MAX_REQUEST_COUNT, run.refusedDispatches.filter((refusal) => refusal.taskState !== 'needs-access').length),
    policyRefused: Math.min(MAX_REQUEST_COUNT, run.refusedDispatches.filter((refusal) => refusal.taskState === 'policy-refused').length),
    handles: handles.kept,
    omittedHandles: tasks.active - handles.kept.length,
  };
}

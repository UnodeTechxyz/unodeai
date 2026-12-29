import { randomUUID } from 'node:crypto';
import type { ApprovalKind, ExpiredApprovalEvent } from '../views/approvals';
import type { KeyedWorkspaceMemento } from './RootScopedWorkspaceState';

const PREFIX = 'unode.expiredApproval.v1.';
type ProjectState = Pick<KeyedWorkspaceMemento, 'keys' | 'get' | 'update'>;

/** A display receipt only. The broker's closed approval cannot be reopened from this record. */
export interface ExpiredApprovalReceipt {
  id: string;
  approvalId: string;
  kind: ApprovalKind;
  agentId: string;
  agentName: string;
  sessionId: string;
  expiredAt: string;
  requestId?: string;
}

export async function retainExpiredApproval(
  state: ProjectState, event: ExpiredApprovalEvent, requestId?: string,
): Promise<void> {
  // One key per event keeps simultaneous expiries and retains no command or tool arguments.
  const id = randomUUID();
  const receipt: ExpiredApprovalReceipt = {
    id, approvalId: event.approvalId, kind: event.kind, agentId: event.agent.id, agentName: event.agent.name,
    sessionId: event.sessionId, expiredAt: event.expiredAt, ...(requestId ? { requestId } : {}),
  };
  await state.update(PREFIX + id, receipt);
}

export function readExpiredApprovals(state: ProjectState): ExpiredApprovalReceipt[] {
  const receipts: ExpiredApprovalReceipt[] = [];
  for (const key of state.keys()) {
    if (!key.startsWith(PREFIX)) continue;
    const receipt = readExpiredApproval(state, key.slice(PREFIX.length));
    if (receipt) receipts.push(receipt);
  }
  return receipts.sort((a, b) => a.expiredAt.localeCompare(b.expiredAt) || a.id.localeCompare(b.id));
}

export function readExpiredApproval(state: ProjectState, id: string): ExpiredApprovalReceipt | undefined {
  const receipt = state.get<ExpiredApprovalReceipt>(PREFIX + id);
  return receipt?.id === id && Number.isFinite(Date.parse(receipt.expiredAt)) ? receipt : undefined;
}

export function removeExpiredApproval(state: ProjectState, id: string): PromiseLike<void> {
  return state.update(PREFIX + id, undefined);
}

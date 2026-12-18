import type { MessageBus } from '../bus/MessageBus';
import type { SessionManager } from '../session/SessionManager';
import type { WorkflowInstance } from '../types';
import { WorkflowEngine, type GateDeps, type WorkflowAuthoringStore, type WorkflowCleanupStore } from './WorkflowEngine';

export interface WorkflowPersistence extends WorkflowAuthoringStore, WorkflowCleanupStore {
  loadWorkflows(): WorkflowInstance[];
  saveCurrentWorkflows(capture: () => WorkflowInstance[] | undefined, onFailure?: () => void): Promise<void>;
}

/** Activation installs the admission guard before roster restore; restore runs after the roster settles. */
export function createPersistentWorkflowEngine(
  manager: SessionManager,
  bus: MessageBus,
  persistence: WorkflowPersistence,
  gates: GateDeps,
  saveFailed: (error: unknown) => void,
  cleanupFailed?: (error: unknown) => void,
): WorkflowEngine {
  const retainedIds = new Set(persistence.loadWorkflows().map(run => run.id));
  const engine: WorkflowEngine = new WorkflowEngine(manager, bus, onFailure => {
    const saved = persistence.saveCurrentWorkflows(() => engine.captureLiveState(), onFailure);
    // Event callbacks also save without awaiting. Observe rejection while preserving it for dispatch/gate barriers.
    void saved.catch(saveFailed);
    return saved;
  }, gates, persistence, persistence, cleanupFailed);
  manager.setWorkflowAdmissionGuard(message => {
    const runId = message.payload.metadata?.workflowId ?? message.correlationId;
    if (typeof runId === 'string' && retainedIds.has(runId) && !engine.getWorkflow(runId)) return false;
    return engine.canDeliver(message);
  });
  return engine;
}

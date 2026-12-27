import { v4 as createRunId } from 'uuid';
import { isDeepStrictEqual } from 'node:util';
import { MessageBus } from '../bus/MessageBus';
import { SessionManager } from '../session/SessionManager';
import {
  Message,
  MessagePayload,
  WorkflowConfig,
  WorkflowInstance,
  WorkflowStep,
} from '../types';
import { TierController } from './TierController';
import { WorkflowGate, decideGate, migrateWorkflowBranchLabel, resolveBranch } from './GatedWorkflow';
import { validateWorkflowGotos } from './workflowSerialize';
import type { VerificationCheckOutcome } from '../backend/CompletionVerificationCheck';
import { verificationUnrunOrUnknown } from '../backend/CompletionVerificationPolicy';
import { defaultBackendKind } from '../backend/backendKind';
import { captureApprovalWording } from '../host/ApprovalTaskContext';

export interface WorkflowTemplate {
  id: string;
  name: string;
  description: string;
  steps: WorkflowStep[];
  builtin?: boolean;
  gates?: WorkflowGate[];
  /** Full stored data, retained before projection and pinned on launch. */
  savedDefinition?: WorkflowConfig;
}

export class WorkflowLaunchError extends Error {
  constructor(message: string, readonly repair: 'picker' | 'editor' | 'add-agent') { super(message); }
}

export interface WorkflowAuthoringStore {
  loadTeamConfig(): Promise<{ workflows: WorkflowConfig[] } | undefined>;
  saveCustomWorkflows(workflows: WorkflowConfig[]): Promise<void>;
}

export interface GateDeps {
  tierController?: TierController;
  workspaceRoot?: () => string;
  /**
   * `required` (v0.9.99): false when the current policy does not explicitly require the check (no command the user set,
   * and a policy the host can read). Only then may a check that could not run, or whose outcome is unknown, let the
   * workflow continue unverified. Absent means required, as before.
   */
  runChecks?: (request: WorkflowCheckRequest) => Promise<{ ok: boolean; output?: string; blocked?: boolean; check?: VerificationCheckOutcome; required?: boolean }>;
  /** v0.9.99: one non-modal line for the user, e.g. that a workflow continued past an unverified gate. Optional. */
  notifyUser?: (message: string) => void;
  notifyInterruptedContinue?: (run: WorkflowInstance) => void;
}

export interface WorkflowCheckRequest {
  runId: string;
  workflowDispatchId: string;
  workspaceRoot?: string;
  signal: AbortSignal;
  isCurrent(): boolean;
}

type StopListening = () => void;

const transitionBudget = 100;

const standardWorkflows: readonly WorkflowTemplate[] = [
  {
    id: 'code-review',
    name: 'Code Review Pipeline',
    description: 'Senior dev writes code → Tester runs tests → Security audits',
    steps: [
      workflowStep('step1', 'architect', 'senior-dev', 'Implement the requested change with tests'),
      workflowStep('step2', 'senior-dev', 'tester', 'Run and extend the test suite for the change'),
      workflowStep('step3', 'tester', 'security', 'Security-audit the change'),
    ],
  },
  {
    id: 'feature-implement',
    name: 'Feature Implementation',
    description: 'Architect designs → Senior dev implements → QA validates',
    steps: [
      workflowStep('step1', 'pm', 'architect', 'Produce a design spec for the feature'),
      workflowStep('step2', 'architect', 'senior-dev', 'Implement the design spec'),
      workflowStep('step3', 'senior-dev', 'tester', 'Validate the implementation'),
    ],
  },
  {
    id: 'bug-fix',
    name: 'Bug Fix Pipeline',
    description: 'Tester reproduces → Senior dev fixes → Tester verifies',
    steps: [
      workflowStep('step1', 'pm', 'senior-dev', 'Diagnose and fix the reported bug'),
      workflowStep('step2', 'senior-dev', 'tester', 'Verify the fix and guard it with a regression test'),
    ],
  },
  {
    id: 'docs-generate',
    name: 'Documentation Generation',
    description: 'Senior dev explains code → Tech writer documents',
    steps: [workflowStep('step1', 'senior-dev', 'tech-writer', 'Document the code/system for developers')],
  },
  {
    id: 'feature-gated',
    name: 'Feature (Gated, cost-optimized)',
    description: 'Architect designs → Dev implements → run_checks gate → QA validates',
    steps: [
      workflowStep('design', 'pm', 'architect', 'Design the feature + public contracts'),
      workflowStep('code', 'architect', 'senior-dev', 'Implement to the contracts with tests'),
      workflowStep('qa', 'senior-dev', 'tester', 'Validate the implementation'),
    ],
    gates: [{
      after: 'code',
      objective: true,
      onPass: { 'senior-dev': 'economy' },
      onFail: { setTier: { 'senior-dev': 'premium' }, maxRetries: 2, onExhaust: 'human' },
    }],
  },
];

export interface WorkflowCleanupWrite {
  removedIds: string[];
  instances: WorkflowInstance[];
  enabled?: boolean;
  commit(): void;
}

export interface WorkflowCleanupStore {
  loadWorkflowCleanup(): { enabled: boolean; removedIds: string[] };
  saveWorkflowCleanup(prepare: () => WorkflowCleanupWrite | undefined): Promise<void>;
}

const WORKFLOW_RECORD_LIMIT = 100;

/** Owns live workflow state and message subscriptions. Storage is supplied by the host. */
export class WorkflowEngine {
  private readonly runs = new Map<string, WorkflowInstance>();
  private readonly listeners = new Map<string, StopListening>();
  private readonly gatesByRun = new Map<string, WorkflowGate[]>();
  private readonly gateChecks = new Map<string, AbortController>();
  private readonly runWorkspaces = new Map<string, string>();
  private disposed = false;
  private readonly launchSelections = new Map<string, WorkflowTemplate>();
  private readonly continueClaims = new Set<string>();
  private readonly continueHoldsNeedingSave = new Set<string>();
  private readonly recordListeners = new Set<() => void>();
  private recordsChanged = false;
  private readonly deniedRunIds: Set<string>;
  private cleanupEnabled: boolean;
  private lastAutomaticCleanup?: { remaining: number; removed: number };
  private automaticCleanupPending = false;
  private lastAutomaticAttempt?: string;

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly messageBus: MessageBus,
    private readonly saveState: (onFailure?: () => void) => void | Promise<void> = () => {},
    private readonly gateDeps: GateDeps = {},
    private readonly authoringStore?: WorkflowAuthoringStore,
    private readonly cleanupStore?: WorkflowCleanupStore,
    private readonly cleanupFailed?: (error: unknown) => void,
  ) {
    const cleanup = cleanupStore?.loadWorkflowCleanup();
    this.cleanupEnabled = cleanup?.enabled ?? false;
    this.deniedRunIds = new Set(cleanup?.removedIds);
  }

  getWorkflowTemplates(): WorkflowTemplate[] {
    return standardWorkflows.map((template) => copyTemplate(template, true));
  }

  async listWorkflows(): Promise<WorkflowTemplate[]> {
    const saved = (await this.authoringStore?.loadTeamConfig())?.workflows ?? [];
    return [...this.getWorkflowTemplates(), ...saved.map(templateFromConfig)];
  }

  private async resolveSelection(selection: WorkflowTemplate): Promise<WorkflowTemplate> {
    const current = selection.builtin
      ? this.getWorkflowTemplates().find(w => w.id === selection.id)
      : ((await this.authoringStore?.loadTeamConfig())?.workflows ?? [])
        .filter(w => w.id === selection.id).map(templateFromConfig)[0];
    if (!current || !isDeepStrictEqual(current, selection)) {
      throw new WorkflowLaunchError(`Workflow "${selection.name}" was deleted or edited. Reopen Run Workflow.`, 'picker');
    }
    return current;
  }

  async runSelection(selection: WorkflowTemplate, seedContext: Record<string, unknown>, approvalUserWords?: string): Promise<WorkflowInstance> {
    const current = await this.resolveSelection(selection);
    return this.start(current, seedContext, selection, approvalUserWords);
  }

  async saveWorkflow(raw: WorkflowConfig): Promise<{ ok: true } | { ok: false; error: string }> {
    const workflow = prepareWorkflow(raw);
    const error = this.customWorkflowError(workflow);
    if (error) {
      return { ok: false, error };
    }
    if (!this.authoringStore) {
      return { ok: false, error: 'Workflow persistence is not available.' };
    }

    const saved = (await this.authoringStore.loadTeamConfig())?.workflows ?? [];
    await this.authoringStore.saveCustomWorkflows([
      ...saved.filter((candidate) => candidate.id !== workflow.id),
      workflow,
    ]);
    return { ok: true };
  }

  async deleteWorkflow(id: string): Promise<void> {
    if (!this.authoringStore || isStandardWorkflow(id)) {
      return;
    }
    const saved = (await this.authoringStore.loadTeamConfig())?.workflows ?? [];
    await this.authoringStore.saveCustomWorkflows(saved.filter((workflow) => workflow.id !== id));
  }

  getActiveWorkflows(): WorkflowInstance[] {
    return [...this.runs.values()];
  }

  getWorkflow(workflowId: string): WorkflowInstance | undefined {
    return this.runs.get(workflowId);
  }

  getRetainedRunRecords(): WorkflowInstance[] {
    return this.getActiveWorkflows().filter(run => run.status === 'paused').sort(compareRunRecords);
  }

  onRunRecordsChanged(listener: () => void): { dispose(): void } {
    this.recordListeners.add(listener);
    return { dispose: () => this.recordListeners.delete(listener) };
  }

  getContinueBoundary(id: string): string | undefined {
    const run = this.runs.get(id);
    if (!run || this.disposed || this.deniedRunIds.has(id) || !this.canRemoveRunRecord(id)) return;
    return manualBoundary(run);
  }

  async continueRun(id: string, boundary: string): Promise<WorkflowInstance | 'save-failed' | undefined> {
    const run = this.runs.get(id);
    const step = run && this.currentStep(run);
    const currentBoundary = this.getContinueBoundary(id);
    if (!run || !step || !currentBoundary || currentBoundary !== boundary) return;

    // Remove reserves its denial synchronously as well. Both claims enter the same persistence queue.
    this.continueClaims.add(id);
    try {
      if (this.continueHoldsNeedingSave.has(id) && !await this.confirmContinueHold(id)) return 'save-failed';
      if (this.disposed) return;
      const original = { ...run };
      run.status = 'running';
      this.recordsChanged = true;
      run.manualBoundary = undefined;
      run.heldReason = undefined;
      run.continuingStep = step.id;
      if (this.gateDeps.workspaceRoot) this.runWorkspaces.set(id, this.gateDeps.workspaceRoot());
      this.installGates(run, run.pinnedGates);
      this.subscribe(id);

      let saveFailed = false;
      await this.dispatch(run, step, () => {
        if (saveFailed || this.disposed) return;
        saveFailed = true;
        this.detach(id);
        Object.assign(run, original, { continuingStep: undefined });
        this.continueHoldsNeedingSave.add(id);
      });
      if (saveFailed) {
        await this.confirmContinueHold(id);
        return 'save-failed';
      }
      return run;
    } finally {
      this.continueClaims.delete(id);
      this.notifyRecordListeners();
      this.scheduleAutomaticCleanup();
    }
  }

  private async confirmContinueHold(id: string): Promise<boolean> {
    try {
      await this.saveState();
      this.continueHoldsNeedingSave.delete(id);
      return true;
    } catch {
      return false;
    }
  }

  canRemoveRunRecord(id: string): boolean {
    const run = this.runs.get(id);
    return run?.status === 'paused' && !this.continueClaims.has(id) && !this.listeners.has(id) && !this.gateChecks.has(id);
  }

  getRunRecordCleanup() {
    return {
      enabled: this.cleanupEnabled,
      excess: Math.max(0, this.eligibleRunRecords().length - WORKFLOW_RECORD_LIMIT),
      lastAutomaticCleanup: this.lastAutomaticCleanup,
    };
  }

  async removeRunRecord(id: string): Promise<'removed' | 'missing' | 'protected'> {
    if (!this.runs.has(id)) return 'missing';
    if (!this.canRemoveRunRecord(id)) return 'protected';
    this.deniedRunIds.add(id);
    let result: 'removed' | 'missing' | 'protected' = 'missing';
    await this.writeCleanup(undefined, () => {
      if (!this.runs.has(id)) return [];
      if (!this.canRemoveRunRecord(id)) { result = 'protected'; return []; }
      result = 'removed';
      return [id];
    });
    return result;
  }

  setRunRecordCleanup(enabled: boolean): Promise<{ remaining: number; removed: number }> {
    return this.writeCleanup(enabled, () => enabled ? this.excessRunIds() : []);
  }

  private eligibleRunRecords(): WorkflowInstance[] {
    return this.getRetainedRunRecords().filter(run => this.canRemoveRunRecord(run.id) && !manualBoundary(run));
  }

  private excessRunIds(): string[] {
    return this.eligibleRunRecords().slice(WORKFLOW_RECORD_LIMIT).map(run => run.id);
  }

  private async writeCleanup(enabled: boolean | undefined, select: () => string[], automatic = false) {
    const store = this.cleanupStore;
    if (!store) throw new Error('Workflow cleanup persistence is unavailable.');
    let removed = 0;
    await store.saveWorkflowCleanup(() => {
      if (this.disposed || (automatic && !this.cleanupEnabled)) return;
      const removedIds = select();
      if (!removedIds.length && enabled === undefined) return;
      for (const id of removedIds) this.deniedRunIds.add(id);
      return {
        removedIds,
        instances: removedIds.length ? this.exportState() : [],
        enabled: enabled === this.cleanupEnabled ? undefined : enabled,
        commit: () => {
          for (const id of removedIds) {
            this.detach(id);
            this.runs.delete(id);
            this.continueHoldsNeedingSave.delete(id);
          }
          removed = removedIds.length;
          if (enabled !== undefined) {
            this.cleanupEnabled = enabled;
            this.lastAutomaticAttempt = undefined;
          }
          if (enabled === false) this.lastAutomaticCleanup = undefined;
          if ((automatic || enabled === true) && removed) {
            this.lastAutomaticCleanup = { remaining: this.eligibleRunRecords().length, removed };
          }
          if (removed) this.notifyRecordListeners();
        },
      };
    });
    this.scheduleAutomaticCleanup();
    return { remaining: this.eligibleRunRecords().length, removed };
  }

  private scheduleAutomaticCleanup(): void {
    if (this.disposed || !this.cleanupEnabled || this.automaticCleanupPending) return;
    const ids = this.excessRunIds();
    if (!ids.length) return;
    const attempt = JSON.stringify(ids);
    if (attempt === this.lastAutomaticAttempt) return;
    this.lastAutomaticAttempt = attempt;
    this.automaticCleanupPending = true;
    void this.writeCleanup(undefined, () => {
      const currentIds = this.excessRunIds();
      this.lastAutomaticAttempt = JSON.stringify(currentIds);
      return currentIds;
    }, true)
      .catch(error => this.cleanupFailed?.(error))
      .finally(() => {
        this.automaticCleanupPending = false;
        this.scheduleAutomaticCleanup();
      });
  }

  private notifyRecordListeners(): void {
    this.recordsChanged = false;
    for (const listener of this.recordListeners) listener();
  }

  private changed(onFailure?: () => void): void | Promise<void> {
    const saved = this.saveState(onFailure);
    this.scheduleAutomaticCleanup();
    if (this.recordsChanged) this.notifyRecordListeners();
    return saved;
  }

  async run(templateOrId: string | WorkflowTemplate, seedContext: Record<string, unknown> = {}): Promise<WorkflowInstance> {
    const template = this.resolveTemplate(templateOrId);
    if (!template) {
      throw new Error('Workflow template \'' + String(templateOrId) + '\' not found');
    }

    return this.start(template, seedContext);
  }

  private async start(template: WorkflowTemplate, seedContext: Record<string, unknown>, selection?: WorkflowTemplate,
    approvalUserWords?: string): Promise<WorkflowInstance> {
    if (!template.builtin) {
      const config = template.savedDefinition ?? template;
      const invalid = validateWorkflowGotos(config);
      const ids = template.steps.map(s => s.id);
      const customGates = (template.savedDefinition as (WorkflowConfig & { gates?: unknown }) | undefined)?.gates;
      const error = invalid ?? (!ids.length ? 'No steps are configured.'
        : new Set(ids).size !== ids.length ? 'Step IDs must be unique.'
        : customGates && (!Array.isArray(customGates) || customGates.length) ? 'Custom gates are not supported.' : undefined);
      if (error) throw new WorkflowLaunchError(`Workflow "${template.name}": ${error} Use UnodeAi: Edit Workflow.`, 'editor');
    }
    this.ensureRecipients(template);
    const instance = this.begin(template, seedContext);
    if (approvalUserWords?.trim()) instance.approvalUserWords = approvalUserWords;
    if (selection) this.launchSelections.set(instance.id, selection);
    this.runs.set(instance.id, instance);
    if (this.gateDeps.workspaceRoot) this.runWorkspaces.set(instance.id, this.gateDeps.workspaceRoot());
    this.installGates(instance, template.gates);
    this.subscribe(instance.id);
    await this.dispatchCurrent(instance);
    return instance;
  }

  restore(instances: WorkflowInstance[]): void {
    const resumable: WorkflowInstance[] = [];
    for (const raw of instances) {
      if (this.deniedRunIds.has(raw.id) || this.runs.has(raw.id) || !['running', 'paused'].includes(raw.status)) continue;
      const instance = structuredClone(raw);
      instance.origin ??= isStandardWorkflow(instance.config.id) ? 'builtin' : 'unknown';
      instance.pinnedGates ??= persistedGates(instance)
        ?? (instance.origin === 'builtin' ? standardWorkflows.find(t => t.id === instance.config.id)?.gates : undefined);
      // Legacy gate definitions become host data, never later prompt context.
      delete instance.context.__gates;
      this.runs.set(instance.id, instance);
      const current = this.currentStep(instance);
      if (instance.status === 'paused') {
        this.recordsChanged = true;
        if (instance.workflowPhase !== 'held') instance.manualBoundary = undefined;
        if (!instance.manualBoundary && !instance.continueIssue) {
          instance.heldReason ??= 'The workflow was paused before reload.';
        }
        instance.workflowPhase = 'held';
      } else if (instance.continuingStep) {
        instance.currentStep = instance.continuingStep;
        this.hold(instance);
        instance.continueIssue = { kind: 'interrupted' };
        this.gateDeps.notifyInterruptedContinue?.(instance);
      } else if (instance.origin !== 'builtin') {
        this.hold(instance, instance.origin === 'saved'
          ? 'The editor reloaded during this saved workflow. Prior assignment or check execution is unproven; it will not restart automatically.'
          : 'The origin of this legacy workflow is unknown. It will not restart automatically.');
      } else if (!current || !this.sessionManager.resolveByRoleOrId(current.to)) {
        this.hold(instance, current ? 'The recipient for step "' + current.id + '" is unavailable: ' + current.to + '.'
          : 'The retained current step is unavailable.');
      } else {
        resumable.push(instance);
      }
    }
    // Classify every held record before any dispatch can synchronously deliver a result.
    for (const instance of resumable) {
      if (this.gateDeps.workspaceRoot) this.runWorkspaces.set(instance.id, this.gateDeps.workspaceRoot());
      this.installGates(instance, instance.pinnedGates);
      this.subscribe(instance.id);
      void this.dispatchCurrent(instance);
    }
    this.changed();
  }

  exportState(): WorkflowInstance[] {
    return structuredClone(this.getActiveWorkflows().filter((instance) => instance.status === 'running' || instance.status === 'paused'));
  }

  captureLiveState(): WorkflowInstance[] | undefined {
    if (!this.disposed) return this.exportState();
  }

  /** History is queryable but can never authorize a saved replay or a superseded continuation. */
  canDeliver(message: Message): boolean {
    const metadata = message.payload.metadata;
    const correlation = message.correlationId;
    if ((correlation && this.deniedRunIds.has(correlation))
      || (typeof metadata?.workflowId === 'string' && this.deniedRunIds.has(metadata.workflowId))) return false;
    const runId = metadata?.workflowId
      ?? (message.correlationId && this.runs.has(message.correlationId) ? message.correlationId : undefined);
    if (typeof runId !== 'string') return metadata?.workflowId === undefined && metadata?.workflowDispatchId === undefined;
    const run = this.runs.get(runId);
    return !this.disposed && !!run && run.status === 'running' && run.workflowPhase === 'assignment'
      && !!run.workflowDispatchId && (typeof message.payload.metadata?.workflowDispatchId === 'string'
        ? run.workflowDispatchId === message.payload.metadata.workflowDispatchId : message.type !== 'task.assign');
  }

  dispose(): void {
    this.disposed = true;
    this.recordListeners.clear();
    for (const id of this.runs.keys()) this.detach(id);
  }

  cancel(workflowId: string): void {
    const instance = this.runs.get(workflowId);
    if (!instance || instance.status !== 'running') {
      return;
    }
    this.finish(instance, 'cancelled');
    this.changed();
  }

  private resolveTemplate(value: string | WorkflowTemplate): WorkflowTemplate | undefined {
    if (typeof value !== 'string') {
      return copyTemplate(value, value.builtin === true);
    }
    const found = standardWorkflows.find((template) => template.id === value);
    return found ? copyTemplate(found, true) : undefined;
  }

  private customWorkflowError(workflow: WorkflowConfig): string | undefined {
    if (!workflow.id) {
      return 'Workflow id is required.';
    }
    if (!workflow.name) {
      return 'Workflow name is required.';
    }
    if (isStandardWorkflow(workflow.id)) {
      return 'Workflow "' + workflow.id + '" is built-in and cannot be overwritten.';
    }
    return validateWorkflowGotos(workflow) ?? undefined;
  }

  private stepError(name: string, current: WorkflowStep): string | undefined {
    const recipient = this.sessionManager.resolveByRoleOrId(current.to);
    if (!recipient) return `Workflow "${name}", step "${current.id}": recipient "${current.to}" is missing. Add the member to your team, or use UnodeAi: Edit Workflow to change the recipient.`;
    if (offeredBranchLabels(current.branches)?.length
      && (recipient.config.backend ?? defaultBackendKind(recipient.config)) === 'codex') {
      return `Workflow "${name}", step "${current.id}": "${recipient.config.name ?? recipient.id}" cannot select a branch on Codex. Use UnodeAi: Edit Workflow to choose a compatible recipient.`;
    }
    return undefined;
  }

  private ensureRecipients(template: WorkflowTemplate): void {
    if (template.builtin) {
      const missing = [...new Set(template.steps.filter(step => !this.sessionManager.resolveByRoleOrId(step.to)).map(step => step.to))];
      if (missing.length) throw new WorkflowLaunchError(`Workflow needs agents for: ${missing.join(', ')}. Add them to your team first.`, 'add-agent');
    }
    for (const current of template.steps) {
      const error = this.stepError(template.name, current);
      if (error) throw new WorkflowLaunchError(error, 'editor');
    }
  }

  private begin(template: WorkflowTemplate, context: Record<string, unknown>): WorkflowInstance {
    const config: WorkflowConfig = {
      ...structuredClone(template.savedDefinition),
      id: template.id,
      name: template.name,
      description: template.description,
      steps: template.steps.map(copyStep),
    };
    return {
      id: createRunId(),
      config,
      origin: template.builtin === true ? 'builtin' : 'saved',
      status: 'running',
      currentStep: config.steps[0]?.id,
      startedAt: new Date().toISOString(),
      context: structuredClone(context),
    };
  }

  private hold(instance: WorkflowInstance, reason?: string): void {
    instance.status = 'paused';
    this.recordsChanged = true;
    instance.workflowPhase = 'held';
    instance.heldReason = reason;
    instance.manualBoundary = undefined;
    instance.continuingStep = undefined;
    instance.continueIssue = undefined;
    this.detach(instance.id);
  }

  private subscribe(runId: string): void {
    const complete = this.messageBus.onType('task.complete', (message) => this.accept(runId, message, false));
    const partial = this.messageBus.onType('task.partial', (message) => this.acceptPartial(runId, message));
    const error = this.messageBus.onType('system.error', (message) => this.accept(runId, message, true));
    this.listeners.set(runId, () => {
      complete();
      partial();
      error();
    });
  }

  private acceptPartial(runId: string, message: Message<'task.partial'>): void {
    if (message.correlationId !== runId) {
      return;
    }
    const instance = this.runs.get(runId);
    if (!instance || instance.status !== 'running') {
      return;
    }
    if (!this.consumeOutcome(instance, message)) return;
    this.retainOutput(instance, message.payload);
    const step = instance.currentStep ?? 'unknown';
    instance.context = {
      ...instance.context,
      [`${step}_unfinishedActivity`]: message.payload.metadata.unfinishedActivity.slice(0, 1_000),
    };
    instance.completedAt = message.timestamp;
    this.hold(instance, 'Step "' + step + '" returned partial progress: ' + message.payload.metadata.unfinishedActivity.slice(0, 1_000));
    this.changed();
  }

  private accept(runId: string, message: Message, failed: boolean): void {
    if (message.correlationId !== runId) {
      return;
    }
    const instance = this.runs.get(runId);
    if (!instance || instance.status !== 'running') {
      return;
    }
    // An enforcement-stopped PM turn can have a successor within the same admitted assignment.
    if (failed && message.payload.metadata?.continuesInTurn === true
      && message.payload.metadata.workflowDispatchId === instance.workflowDispatchId) return;
    if (!this.consumeOutcome(instance, message)) return;
    if (failed) {
      this.finish(instance, 'failed');
      this.changed();
      return;
    }

    this.retainOutput(instance, message.payload);
    this.advance(instance, message);
  }

  private consumeOutcome(instance: WorkflowInstance, message: Message): boolean {
    const dispatchId = message.payload.metadata?.workflowDispatchId;
    if (!instance.workflowDispatchId || dispatchId !== instance.workflowDispatchId
      || instance.workflowPhase !== 'assignment') {
      const reason = typeof dispatchId !== 'string' ? 'untagged result'
        : dispatchId !== instance.workflowDispatchId ? 'unknown or superseded dispatch' : 'duplicate result';
      const records = instance.ignoredWorkflowResults ?? [];
      instance.ignoredWorkflowResults = [...records, {
        messageId: message.id, type: message.type, dispatchId, reason,
      }].slice(-20);
      this.gateDeps.notifyUser?.('Workflow "' + instance.config.name + '" kept a result in Activity (' + reason
        + ') without changing its active step.');
      this.changed();
      return false;
    }
    instance.completedWorkflowDispatchId = instance.workflowDispatchId;
    instance.workflowPhase = 'settled';
    return true;
  }

  private retainOutput(instance: WorkflowInstance, payload: MessagePayload): void {
    const completed = instance.currentStep ?? 'unknown';
    instance.context = {
      ...instance.context,
      [completed + '_output']: payload.instruction ?? '',
    };
    instance.lastResult = { step: completed, dispatchId: instance.completedWorkflowDispatchId, output: payload.instruction ?? '' };
  }

  private advance(instance: WorkflowInstance, message: Message): void {
    const steps = instance.config.steps;
    const completedIndex = steps.findIndex((candidate) => candidate.id === instance.currentStep);
    const completed = completedIndex >= 0 ? steps[completedIndex] : undefined;
    const following = completedIndex >= 0 ? steps[completedIndex + 1] : undefined;
    const gate = completed
      ? this.gatesByRun.get(instance.id)?.find((candidate) => candidate.after === completed.id)
      : undefined;

    if (gate && completed) {
      void this.evaluateGate(instance, gate, completed, following);
      return;
    }

    instance.lastVerifiedStep = completed?.id;

    const targetId = branchDestination(completed?.branches, selectedBranch(message));
    if (targetId) {
      this.takeBranch(instance, targetId);
    } else {
      this.moveForward(instance, following, completed);
    }
    this.changed();
  }

  private takeBranch(instance: WorkflowInstance, targetId: string): void {
    const target = instance.config.steps.find((candidate) => candidate.id === targetId);
    if (!target || !this.recordTransition(instance)) {
      this.finish(instance, 'failed');
      return;
    }
    instance.continuingStep = undefined;
    this.dispatch(instance, target);
  }

  private moveForward(instance: WorkflowInstance, following: WorkflowStep | undefined, verified?: WorkflowStep): void {
    instance.continuingStep = undefined;
    if (!following) {
      this.finish(instance, 'completed');
    } else if (following.autoTransition) {
      this.dispatch(instance, following);
    } else {
      instance.currentStep = following.id;
      const dispatchId = instance.completedWorkflowDispatchId;
      if (verified && dispatchId) {
        this.hold(instance);
        instance.manualBoundary = { precedingStep: verified.id, dispatchId };
      } else {
        this.hold(instance, `Auto Transition is off at step "${following.id}". Rerunning may repeat completed work and stop here again. Use UnodeAi: Edit Workflow to change it for a new run.`);
      }
    }
  }

  private dispatchCurrent(instance: WorkflowInstance): void | Promise<void> {
    const current = this.currentStep(instance);
    if (!current) {
      this.finish(instance, 'completed');
      this.changed();
      return;
    }
    return this.dispatch(instance, current);
  }

  private holdDispatchError(instance: WorkflowInstance, current: WorkflowStep, error: string, restoreHold?: () => void): void | Promise<void> {
    const continuing = instance.continuingStep === current.id;
    instance.currentStep = current.id;
    this.hold(instance, error);
    if (continuing) {
      instance.continueIssue = this.sessionManager.resolveByRoleOrId(current.to)
        ? { kind: 'incompatible-route' } : { kind: 'missing-recipient', recipient: current.to };
    }
    const saved = this.changed(restoreHold);
    if (continuing) return Promise.resolve(saved).catch(() => restoreHold?.());
  }

  private dispatch(instance: WorkflowInstance, current: WorkflowStep, restoreHold?: () => void): void | Promise<void> {
    const recipient = this.sessionManager.resolveByRoleOrId(current.to);
    if (!recipient) {
      return this.holdDispatchError(instance, current, this.stepError(instance.config.name, current)!, restoreHold);
    }
    if (restoreHold) {
      const error = this.stepError(instance.config.name, current);
      if (error) {
        return this.holdDispatchError(instance, current, error, restoreHold);
      }
    }

    this.gateChecks.get(instance.id)?.abort();
    this.gateChecks.delete(instance.id);
    instance.currentStep = current.id;
    instance.workflowDispatchId = createRunId();
    instance.workflowPhase = 'assignment';
    const dispatchId = instance.workflowDispatchId;
    const ownsAssignment = () => !this.disposed && this.runs.get(instance.id) === instance
      && !this.deniedRunIds.has(instance.id) && instance.status === 'running'
      && instance.workflowPhase === 'assignment' && instance.workflowDispatchId === dispatchId;
    const enqueue = async () => {
      if (!ownsAssignment()) return;
      const selection = this.launchSelections.get(instance.id);
      if (selection) {
        try {
          await this.resolveSelection(selection);
          this.ensureRecipients(selection);
        } catch (error) {
          if (!ownsAssignment()) return;
          this.hold(instance, (error as Error).message);
          this.changed();
          return;
        }
      }
      if (!ownsAssignment()) return;
      this.launchSelections.delete(instance.id);
      const error = this.stepError(instance.config.name, current);
      if (error) {
        return this.holdDispatchError(instance, current, error);
      }
      const recipient = this.sessionManager.resolveByRoleOrId(current.to)!;
      const sender = this.sessionManager.resolveByRoleOrId(current.from)?.id ?? 'workflow';
      const payload: MessagePayload = {
        instruction: current.action,
        workflowBranchLabels: offeredBranchLabels(current.branches),
        context: workflowPromptContext(instance.context),
        metadata: { workflowId: instance.id, step: current.id, workflowDispatchId: instance.workflowDispatchId },
      };
      const words = instance.approvalUserWords;
      this.messageBus.send(sender, recipient.id, 'task.assign', payload, 'high', instance.id, undefined, undefined,
        typeof words === 'string' ? message => captureApprovalWording(message, words, Date.parse(instance.startedAt)) : undefined);
    };
    const onSaveFailure = () => {
      if (!ownsAssignment()) return;
      if (restoreHold) restoreHold();
      else {
        this.hold(instance, 'The workflow state could not be saved. This assignment was not sent.');
        this.scheduleAutomaticCleanup();
        this.notifyRecordListeners();
      }
    };
    const saved = this.changed(restoreHold ? onSaveFailure : undefined);
    if (saved && typeof saved.then === 'function') {
      return saved.then(enqueue, onSaveFailure);
    }
    return enqueue();
  }

  private async evaluateGate(
    instance: WorkflowInstance,
    gate: WorkflowGate,
    completed: WorkflowStep,
    following: WorkflowStep | undefined,
  ): Promise<void> {
    if (this.gateChecks.has(instance.id)) return;
    const controller = new AbortController();
    this.gateChecks.set(instance.id, controller);
    const step = instance.currentStep;
    const dispatchId = instance.completedWorkflowDispatchId!;
    instance.workflowPhase = 'gate-pending';
    // Snapshot the consumed completion and pending gate before verification can yield.
    const saved = this.changed();
    const root = this.runWorkspaces.get(instance.id);
    const ownsGate = () => !controller.signal.aborted && this.gateChecks.get(instance.id) === controller
      && this.runs.get(instance.id) === instance && !this.deniedRunIds.has(instance.id) && instance.status === 'running'
      && instance.currentStep === step && instance.workflowDispatchId === dispatchId
      && instance.completedWorkflowDispatchId === dispatchId && instance.workflowPhase === 'gate-pending'
      && this.gatesByRun.get(instance.id)?.includes(gate) === true;
    const request: WorkflowCheckRequest = {
      runId: instance.id, workflowDispatchId: dispatchId, workspaceRoot: root, signal: controller.signal,
      isCurrent: () => ownsGate()
        && (!this.gateDeps.workspaceRoot || this.gateDeps.workspaceRoot() === root),
    };
    try { if (saved) await saved; } catch {
      if (ownsGate()) {
        this.hold(instance, 'The workflow state could not be saved. Verification was not started.');
        this.scheduleAutomaticCleanup();
        this.notifyRecordListeners();
      }
      return;
    }
    if (!ownsGate()) return;
    const result = await this.runGateCheck(gate, request);
    // A superseded callback has no authority even to pause the newer visit.
    if (!ownsGate()) return;
    const currentWorkspace = request.isCurrent();
    this.gateChecks.delete(instance.id);
    if (!currentWorkspace) {
      instance.context.__blockedReason = 'The original workflow or its workspace changed during verification. No implementation retry was requested.';
      this.hold(instance, instance.context.__blockedReason as string);
      this.changed();
      return;
    }
    instance.workflowPhase = 'settled';
    instance.lastGateReceipt = { dispatchId, after: gate.after, ...result };
    if (result.blocked && result.unverified) {
      // v0.9.99: the check could not run or its outcome is unknown, and the policy does not require it. The workflow
      // continues, marked unverified for this gate (never as a pass: no pass tiers, no attempt counted), and the
      // user is told. A failed check takes the retry/escalation path below; a required check still pauses.
      const unverifiedGates = (instance.context.__unverifiedGates as Array<{ after: string; reason: string }> | undefined) ?? [];
      const reason = result.output ?? 'The check could not run.';
      instance.context.__unverifiedGates = [...unverifiedGates, { after: gate.after, reason }];
      this.gateDeps.notifyUser?.(`Workflow "${instance.config.name}" continued after step "${completed.id}" without a verified check: `
        + `${reason.replace(/\.$/, '')}. Run the project's checks yourself before you rely on the result.`);
      this.moveForward(instance, following);
      this.changed();
      return;
    }
    if (result.blocked) {
      instance.completedAt = new Date().toISOString();
      instance.context.__blockedReason = result.output ??
        'run_checks could not run: command execution is disabled. Set unode.commandApproval to "allowlist" and configure unode.verifyCommand to enable the gate.';
      this.hold(instance, instance.context.__blockedReason as string);
      this.changed();
      return;
    }

    const decision = decideGate(gate, result.ok, this.incrementAttempt(instance, gate.after));
    if (decision.applyTiers) {
      this.gateDeps.tierController?.applyTiers(decision.applyTiers);
    }

    if (decision.proceed) {
      instance.lastVerifiedStep = completed.id;
      this.moveForward(instance, following, !gate.objective || this.gateDeps.runChecks ? completed : undefined);
    } else if (decision.retry) {
      this.dispatch(instance, decision.route ? { ...completed, to: decision.route } : completed);
    } else {
      this.finish(instance, decision.escalate === 'human' ? 'paused' : 'failed');
    }
    this.changed();
  }

  private async runGateCheck(gate: WorkflowGate, request: WorkflowCheckRequest): Promise<{ ok: boolean; blocked: boolean; output?: string; unverified?: boolean }> {
    if (!gate.objective || !this.gateDeps.runChecks) {
      return { ok: true, blocked: false };
    }
    try {
      const result = await this.gateDeps.runChecks(request);
      if (result.check) {
        const check = result.check;
        return { ok: check.kind === 'passed', blocked: check.kind !== 'passed' && check.kind !== 'failed',
          output: check.kind === 'not-run' ? check.detail : check.output,
          unverified: result.required === false && verificationUnrunOrUnknown(check) };
      }
      return { ok: result.ok, blocked: result.blocked === true, output: result.output };
    } catch {
      return { ok: false, blocked: true, output: 'The verification outcome could not be observed. No implementation retry was requested.' };
    }
  }

  private incrementAttempt(instance: WorkflowInstance, gateId: string): number {
    const history = (instance.context.__attempts as Record<string, number> | undefined) ?? {};
    const attempt = (history[gateId] ?? 0) + 1;
    instance.context.__attempts = { ...history, [gateId]: attempt };
    return attempt;
  }

  private recordTransition(instance: WorkflowInstance): boolean {
    const count = ((instance.context.__transitions as number | undefined) ?? 0) + 1;
    instance.context.__transitions = count;
    return count <= transitionBudget;
  }

  private currentStep(instance: WorkflowInstance): WorkflowStep | undefined {
    return instance.config.steps.find((candidate) => candidate.id === instance.currentStep);
  }

  private installGates(instance: WorkflowInstance, gates: WorkflowGate[] | undefined): void {
    if (!gates?.length) {
      return;
    }
    const copied = gates.map(copyGate);
    this.gatesByRun.set(instance.id, copied);
    instance.pinnedGates = copied.map(copyGate);
  }

  private finish(instance: WorkflowInstance, status: WorkflowInstance['status']): void {
    if (status === 'paused') {
      this.hold(instance, 'Verification exhausted its implementation retries and needs review.');
      instance.completedAt = new Date().toISOString();
      return;
    }
    instance.status = status;
    instance.continuingStep = undefined;
    instance.completedAt = new Date().toISOString();
    this.detach(instance.id);
  }

  private detach(runId: string): void {
    this.launchSelections.delete(runId);
    this.gateChecks.get(runId)?.abort();
    this.gateChecks.delete(runId);
    this.runWorkspaces.delete(runId);
    this.listeners.get(runId)?.();
    this.listeners.delete(runId);
    this.gatesByRun.delete(runId);
  }
}

function manualBoundary(run: WorkflowInstance): string | undefined {
  const proof = run.manualBoundary;
  if (!proof?.dispatchId || run.status !== 'paused' || run.workflowPhase !== 'held' || run.continueIssue || run.continuingStep
    || (run.origin !== 'saved' && run.origin !== 'builtin')) return;
  const index = run.config.steps.findIndex(step => step.id === run.currentStep);
  if (index < 1 || run.config.steps[index].autoTransition || run.config.steps[index - 1].id !== proof.precedingStep
    || run.workflowDispatchId !== proof.dispatchId || run.completedWorkflowDispatchId !== proof.dispatchId
    || run.lastResult?.dispatchId !== proof.dispatchId || run.lastResult.step !== proof.precedingStep) return;
  if (run.pinnedGates?.some(gate => gate.after === proof.precedingStep)) {
    const receipt = run.lastGateReceipt;
    if (receipt?.dispatchId !== proof.dispatchId || receipt.after !== proof.precedingStep
      || !receipt.ok || receipt.blocked || receipt.unverified) return;
  }
  return proof.dispatchId;
}

function compareRunRecords(a: WorkflowInstance, b: WorkflowInstance): number {
  const start = (run: WorkflowInstance) => {
    const time = Date.parse(run.startedAt ?? '');
    return Number.isFinite(time) ? time : -Infinity;
  };
  return start(b) - start(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function workflowStep(id: string, from: string, to: string, action: string): WorkflowStep {
  return { id, from, to, action, autoTransition: true };
}

function isStandardWorkflow(id: string): boolean {
  return standardWorkflows.some((template) => template.id === id);
}

function copyTemplate(template: WorkflowTemplate, builtin: boolean): WorkflowTemplate {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    steps: template.steps.map(copyStep),
    ...(template.gates ? { gates: template.gates.map(copyGate) } : {}),
    builtin,
    ...(template.savedDefinition ? { savedDefinition: structuredClone(template.savedDefinition) } : {}),
  };
}

function templateFromConfig(workflow: WorkflowConfig): WorkflowTemplate {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description ?? '',
    steps: workflow.steps.map(copyStep),
    builtin: false,
    savedDefinition: structuredClone(workflow),
  };
}

function copyStep(current: WorkflowStep): WorkflowStep {
  return {
    ...current,
    ...(current.branches ? { branches: current.branches.map((branch) => ({ ...branch })) } : {}),
  };
}

function copyGate(gate: WorkflowGate): WorkflowGate {
  return {
    ...gate,
    ...(gate.onPass ? { onPass: { ...gate.onPass } } : {}),
    ...(gate.onFail ? {
      onFail: {
        ...gate.onFail,
        ...(gate.onFail.setTier ? { setTier: { ...gate.onFail.setTier } } : {}),
      },
    } : {}),
  };
}

function prepareWorkflow(workflow: WorkflowConfig): WorkflowConfig {
  return {
    ...workflow,
    id: String(workflow.id ?? '').trim(),
    name: String(workflow.name ?? '').trim(),
    steps: Array.isArray(workflow.steps) ? workflow.steps.map(normalizeStep) : [],
  };
}

function normalizeStep(current: WorkflowStep): WorkflowStep {
  return {
    ...current,
    id: String(current.id ?? '').trim(),
    from: String(current.from ?? '').trim(),
    to: String(current.to ?? '').trim(),
    action: String(current.action ?? ''),
    autoTransition: current.autoTransition !== false,
    ...(current.branches ? {
      branches: current.branches.map((branch) => ({
        ...migrateWorkflowBranchLabel(branch as import('../types').WorkflowBranch & { whenResultContains?: unknown }),
        goto: String(branch.goto ?? '').trim(),
      })),
    } : {}),
  };
}

function normalizedBranches(
  branches: import('../types').WorkflowBranch[] | undefined,
): import('../types').WorkflowBranch[] | undefined {
  return branches?.map((branch) => ({
    ...migrateWorkflowBranchLabel(branch as import('../types').WorkflowBranch & { whenResultContains?: unknown }),
    goto: branch.goto,
  }));
}

export function offeredBranchLabels(branches: import('../types').WorkflowBranch[] | undefined): string[] | undefined {
  const labels = (normalizedBranches(branches) ?? [])
    .filter((branch) => !branch.fallback)
    .map((branch) => branch.label);
  return labels.length ? labels : undefined;
}

function branchDestination(
  branches: import('../types').WorkflowBranch[] | undefined,
  label: string | undefined,
): string | undefined {
  return resolveBranch(normalizedBranches(branches), label);
}

function selectedBranch(message: Message): string | undefined {
  const value = message.payload.metadata?.workflowBranchLabel;
  return typeof value === 'string' ? value : undefined;
}

function persistedGates(instance: WorkflowInstance): WorkflowGate[] | undefined {
  const gates = instance.pinnedGates ?? instance.context.__gates;
  return Array.isArray(gates) ? gates as WorkflowGate[] : undefined;
}

function workflowPromptContext(context: Record<string, unknown>): Record<string, unknown> {
  const prompt = structuredClone(context);
  // Keep the unverified gate mark for the next member; host diagnostics stay available only for inspection.
  for (const key of ['__gates', '__lastGateReceipt', '__ignoredWorkflowResults', '__blockedReason']) {
    delete prompt[key];
  }
  return prompt;
}

import * as path from 'node:path';
import { isReviewSetV1 } from '../backend/ReviewFindings';
import { projectJobOutcome, jobOutcomeView, unavailableJobOutcome, type JobOutcomeV1, type JobOutcomeViewV1, type JobUsageLookup } from './JobOutcome';
import { projectRequestSummary, closingTurnCloseout, displayedJobOutcomeView, type RequestCloseoutRecordV1, type RequestSummaryViewV1 } from './RequestCloseout';
import { projectReviewLoop, reviewLoopSection } from './ReviewLoopProjection';
import type { RunLedger, RunRecord } from './RunLedger';

export interface ResultCardInputs {
  ledger: () => RunLedger | undefined;
  workspaceRoot: () => string | undefined;
  agentName: (id: string) => string | undefined;
  participationName: (id: string) => string;
  coordinatorId: () => string | undefined;
  closeout: (agentId: string, turnId: string) => RequestCloseoutRecordV1 | undefined;
  usage: () => JobUsageLookup;
  physicalPath: (absolutePath: string) => string;
  effectPath: (physicalRoot: string, physicalFile: string) => string | undefined;
}

type OutcomeCard = {
  key: string;
  view: JobOutcomeViewV1;
  runIds: ReadonlySet<string>;
  closingTurn: { coordinatorId: string; closingTurnId?: string } | undefined;
  usageUnitIds: readonly string[];
  paths: ReadonlyMap<string, string | undefined>;
  names: ReadonlyMap<string, string | undefined>;
  participationNames: ReadonlyMap<string, string>;
};

/** Display only. The ledger announces which cached views need to read their records again. */
export class ResultCardProjection {
  private readonly outcomes = new Map<string, OutcomeCard>();
  private readonly cardsByRun = new Map<string, Set<string>>();
  // Key by record identity, since legacy ledgers can hold distinct records with the same ID.
  private chainCopies = new WeakMap<RunRecord, { run: RunRecord; chain: RunRecord[] }>();
  private readonly summaries = new WeakMap<RequestCloseoutRecordV1, { key: string; view: RequestSummaryViewV1 }>();
  private ledger?: RunLedger;
  private unsubscribe?: () => void;

  constructor(private readonly inputs: ResultCardInputs) {}

  /** Bind before other ledger listeners can publish a view. Lazy callers also handle a replaced ledger. */
  observeLedger(): RunLedger | undefined {
    const ledger = this.inputs.ledger();
    if (ledger === this.ledger) return ledger;
    this.dispose();
    this.ledger = ledger;
    // A new ledger starts with an empty cache, including any constructor repairs already applied.
    this.unsubscribe = ledger?.onDidChange((_progressOnly, changed, reordered) => this.invalidate(ledger, reordered ? undefined : changed),
      { includePersistedMerges: true });
    return ledger;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.ledger = undefined;
    this.outcomes.clear();
    this.cardsByRun.clear();
    this.chainCopies = new WeakMap();
  }

  jobView(runId: string, anchor: 'anchored' | 'conflict' = 'anchored'): JobOutcomeViewV1 {
    if (anchor === 'conflict') return jobOutcomeView(unavailableJobOutcome(runId, 'anchor-conflict'));
    const ledger = this.observeLedger();
    if (!ledger) return jobOutcomeView(unavailableJobOutcome(runId, 'run-not-retained'));
    const root = this.inputs.workspaceRoot();
    const before = this.outcomes.get(runId);
    const current = before && this.externalFacts(root, before.closingTurn, before.usageUnitIds);
    if (before && before.key === current?.key && namesMatch(before.names, this.inputs.agentName)
      && namesMatch(before.participationNames, this.inputs.participationName)) return before.view;
    const { run, chain } = ledger.jobOutcomeRuns(runId, this.chainCopies);
    const closingTurn = run && { coordinatorId: run.coordinatorId, closingTurnId: run.closingTurnId };
    const usageUnitIds = run?.turns.flatMap(turn => turn.state === 'recorded' && turn.usageUnitId ? [turn.usageUnitId] : []) ?? [];
    const { closing, units, key } = current ?? this.externalFacts(root, closingTurn, usageUnitIds);
    const paths = new Map<string, string | undefined>();
    const names = new Map<string, string | undefined>();
    const participationNames = new Map<string, string>();
    const labels = { agentName: captureNames(names, this.inputs.agentName) };
    const outcome = this.projectOutcome(runId, run, chain, root, id => units.get(id),
      captureNames(participationNames, this.inputs.participationName), paths);
    const displayed = displayedJobOutcomeView(jobOutcomeView(outcome, labels), run, () => closing);
    const view = Object.freeze(withReviewLoop(displayed, chain, root, closing, labels.agentName));
    const runIds = new Set([runId, ...chain.map(row => row.id)]);
    this.forget(runId);
    this.outcomes.set(runId, { key, view, runIds, closingTurn, usageUnitIds, paths, names, participationNames });
    for (const id of runIds) {
      const cards = this.cardsByRun.get(id) ?? new Set<string>();
      cards.add(runId);
      this.cardsByRun.set(id, cards);
    }
    return view;
  }

  /** Continuation checks the current authoritative ledger before offering a new request. */
  currentOutcome(runId: string): JobOutcomeV1 {
    const { run, chain } = this.inputs.ledger()?.jobOutcomeRuns(runId) ?? { chain: [] };
    return this.projectOutcome(runId, run, chain, this.inputs.workspaceRoot(), this.inputs.usage(), this.inputs.participationName);
  }

  summaryView(record: RequestCloseoutRecordV1): RequestSummaryViewV1 {
    const rootIsCoordinator = this.inputs.coordinatorId() === record.rootAgentId;
    const units = this.usageUnits(record.usageUnitIds);
    const key = JSON.stringify([rootIsCoordinator, [...units],
      record.observations.routes.agents.map(row => this.inputs.agentName(row.agentId))]);
    const before = this.summaries.get(record);
    if (before?.key === key) return before.view;
    const view = Object.freeze(projectRequestSummary(record, { rootIsCoordinator, usage: id => units.get(id), agentName: this.inputs.agentName }));
    // The store publishes frozen records and revisions. Other callers may reuse a mutable record object.
    if (Object.isFrozen(record)) this.summaries.set(record, { key, view });
    return view;
  }

  retainRuns(ids: ReadonlySet<string>): void {
    for (const id of this.outcomes.keys()) if (!ids.has(id)) this.forget(id);
  }

  /** On focus, recheck each distinct path once and retire only views with a changed resolution. */
  refreshPaths(): boolean {
    const current = this.memoizedPhysicalPaths();
    let affected = false;
    for (const [id, entry] of this.outcomes) {
      let changed = false;
      for (const [input, previous] of entry.paths) {
        // Compare the resolved spelling too, since it feeds the displayed relative path.
        if (current(input) !== previous) changed = true;
      }
      if (changed) {
        this.forget(id);
        affected = true;
      }
    }
    return affected;
  }

  private invalidate(ledger: RunLedger, changed: ReadonlySet<string> | undefined): void {
    if (ledger !== this.ledger || changed?.size === 0) return;
    this.chainCopies = new WeakMap();
    if (this.outcomes.size === 0) return;
    if (!changed) {
      this.outcomes.clear();
      this.cardsByRun.clear();
      return;
    }
    const affected = new Set(ledger.jobOutcomeRelatedIds(changed));
    // Retired runs and lost links are still dependencies of the views built before the change.
    for (const id of changed) for (const card of this.cardsByRun.get(id) ?? []) affected.add(card);
    for (const id of affected) this.forget(id);
  }

  private forget(runId: string): void {
    const entry = this.outcomes.get(runId);
    if (!entry) return;
    this.outcomes.delete(runId);
    for (const id of entry.runIds) {
      const cards = this.cardsByRun.get(id)!;
      cards.delete(runId);
      if (cards.size === 0) this.cardsByRun.delete(id);
    }
  }

  private externalFacts(root: string | undefined, turn: OutcomeCard['closingTurn'], usageUnitIds: readonly string[]) {
    let closing: RequestCloseoutRecordV1 | undefined;
    try { closing = closingTurnCloseout(turn, this.inputs.closeout); } catch { /* Use the run alone. */ }
    const units = this.usageUnits(usageUnitIds);
    const key = JSON.stringify([root, closing?.observations.limits, closing?.observations.changes.files,
      closing?.observations.changes.documents, [...units]]);
    return { closing, units, key };
  }

  private usageUnits(ids: readonly string[]) {
    const usage = this.inputs.usage();
    return new Map([...new Set(ids)].map(id => [id, usage(id)]));
  }

  private projectOutcome(runId: string, run: RunRecord | undefined, chain: RunRecord[], root: string | undefined,
    usage: JobUsageLookup, participationName: ResultCardInputs['participationName'], resolutions?: Map<string, string | undefined>): JobOutcomeV1 {
    const physical = this.memoizedPhysicalPaths(resolutions);
    const relativePaths = new Map<string, string | undefined>();
    const absoluteRoot = root ? path.resolve(root) : undefined;
    return projectJobOutcome(runId, run, usage, recorded => {
      if (!absoluteRoot || !path.isAbsolute(recorded)) return undefined;
      if (!relativePaths.has(recorded)) {
        let relative: string | undefined;
        const physicalRoot = physical(absoluteRoot);
        const physicalFile = physical(recorded);
        try {
          if (physicalRoot !== undefined && physicalFile !== undefined) {
            relative = this.inputs.effectPath(physicalRoot, physicalFile);
          }
        } catch { /* The path is withheld as before. */ }
        relativePaths.set(recorded, relative);
      }
      return relativePaths.get(recorded);
    }, chain, participationName);
  }

  private memoizedPhysicalPaths(paths = new Map<string, string | undefined>()): (input: string) => string | undefined {
    return input => {
      if (!paths.has(input)) {
        let resolved: string | undefined;
        try { resolved = this.inputs.physicalPath(input); } catch { /* The path is withheld. */ }
        paths.set(input, resolved);
      }
      return paths.get(input);
    };
  }
}

function captureNames<T>(names: Map<string, T>, lookup: (id: string) => T): (id: string) => T {
  return id => {
    const name = lookup(id);
    names.set(id, name);
    return name;
  };
}

function namesMatch<T>(names: ReadonlyMap<string, T>, lookup: (id: string) => T): boolean {
  for (const [id, name] of names) if (lookup(id) !== name) return false;
  return true;
}

function withReviewLoop(view: JobOutcomeViewV1, chain: readonly RunRecord[], root: string | undefined,
  closing: RequestCloseoutRecordV1 | undefined, agentName: ResultCardInputs['agentName']): JobOutcomeViewV1 {
  if (!view.available) return view;
  try {
    const loop = projectReviewLoop(chain);
    const delegations = chain.flatMap(entry => entry.delegations);
    const reviewed = new Set(delegations.flatMap(delegation => (delegation.reviewSets ?? []).filter(isReviewSetV1)
      .flatMap(set => set.review.target && root ? [path.relative(root, set.review.target.lexicalPath).split(path.sep).join('/')] : [])));
    const own = (closing?.observations.changes.files ?? []).filter(file => file.origin === 'own' && !file.restore && !reviewed.has(file.path))
      .map(file => file.path);
    const section = reviewLoopSection(loop, { agentName, unreviewedOwnFiles: own,
      reviewerOf: handle => delegations.find(delegation => delegation.handle === handle)?.agentId });
    if (!section) return view;
    const sections = [...view.sections];
    const review = sections.findIndex(entry => entry.title === 'Review');
    const checks = sections.findIndex(entry => entry.title === 'Checks');
    if (review >= 0) sections[review] = { ...section, rows: [...sections[review].rows, ...section.rows] };
    else sections.splice(checks >= 0 ? checks + 1 : sections.length, 0, section);
    return { ...view, sections };
  } catch {
    return view;
  }
}

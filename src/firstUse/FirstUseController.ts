import {
  FIRST_USE_RECORD_KEY, FIRST_USE_TEXT_LIMIT, type FirstUseRecord, type FirstUseStart, type FirstUseStartKind,
  firstUseRequestId, handoverReceiver, parseFirstUseRecord, recoverFirstUseStart, retireAcceptedText, startInProgress,
} from './firstUseRecord';
import type { FirstUseReadiness, FirstUseReadinessInput, FirstUseRepair, FirstUseRepairAction } from './firstUseReadiness';
import type { ReturningTeamChoice } from './returningTeam';

export const FIRST_USE_SUGGESTIONS: readonly string[] = Object.freeze([
  'Explain how this project is organised and where I should start.',
  'Find one bug in this project, fix it, and show me how you checked the fix.',
  'Total the numbers in a spreadsheet in this project and make a PowerPoint slide with an editable chart. Ask me which file to use if it is not clear.',
]);

export type FirstUsePhase = 'connect' | 'task' | 'start';
export type FirstUseProviderPage = 'signup' | 'create-key' | 'add-funds';

export interface FirstUseConnectionOption {
  id: string;
  label: string;
  status?: 'found' | 'saved' | 'environment';
  preferred?: boolean;
  installCommand?: string;
  website?: boolean;
}

/** The saved team a returning person can load in one click. */
export interface FirstUseReturningOffer {
  id: string;
  /** The button's text, e.g. "Load your team: Release crew". */
  label: string;
  /** Why this team: used last, or saved most recently when there is no record of use. */
  detail: string;
}

/** What the Chat page shows of first use. The page renders it; every decision stays here. */
export interface FirstUseView {
  /** True while no agent exists: the Chat shows only the goal box and what the goal needs. */
  active: boolean;
  text: string;
  revision: number;
  phase: FirstUsePhase;
  startOfferId?: string;
  checking?: boolean;
  starting?: boolean;
  connections?: readonly FirstUseConnectionOption[];
  unodeKeyLinks?: boolean;
  pasteKey?: { id: string; label: string };
  installCli?: string;
  readyStrip?: FirstUseStartKind;
  workspace?: 'folder' | 'trust';
  connection?: { label: string; note?: string };
  repair?: { title: string; detail: string; steps?: string[]; actionLabel: string };
  error?: string;
  returning?: FirstUseReturningOffer;
  suggestions: readonly string[];
  /** An unsent goal for an agent's message box. Only the page of `container` applies it. */
  handover?: { agentId: string; text: string; revision: number; container: 'sidebar' | 'workbench' };
  /** A goal the page did not put into a message box because that agent already had a draft. */
  unsent?: { agentId: string; text: string; revision: number };
}

export type FirstUseAction =
  | 'continue' | 'start-team' | 'start-solo' | 'custom-team' | 'repair' | 'change-connection' | 'load-team'
  | 'other-teams' | 'move-unsent' | 'connect' | 'more-connections' | 'other-service' | 'change-task'
  | 'provider-website' | 'create-key-page' | 'add-funds-page' | 'paste-key' | 'choose-program' | 'check-program'
  | 'dismiss-ready';

export interface FirstUseConnectionChoice {
  connectionId: string;
  model?: string;
}

export interface FirstUseControllerDeps {
  /** Workspace-scoped state (the bound-root namespace). */
  state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
  /** Without a project store, setup can proceed in memory until the task is ready to start. */
  folderless?: boolean;
  listAgents: () => ReadonlyArray<{ id: string; role: string }>;
  /** The current default connection, resolved at display time. */
  defaultConnectionId: () => string;
  /** True when the person set `unode.defaultProvider` themselves. */
  defaultExplicit: () => boolean;
  connectionOptions: (preferred?: string) => Promise<FirstUseConnectionOption[]>;
  addGateway: () => Promise<string | undefined>;
  openProviderPage: (connectionId: string, page: FirstUseProviderPage) => Promise<void>;
  pasteKey?: (connectionId: string) => Promise<boolean>;
  readyStripSeen?: () => boolean;
  markReadyStripSeen?: () => PromiseLike<void>;
  connectionLabel: (connectionId: string) => string | undefined;
  connectionAdvisory?: (connectionId: string) => string | undefined;
  readiness: (input: FirstUseReadinessInput) => Promise<FirstUseReadiness>;
  /** The existing connection picker; undefined when cancelled. Never changes the global default. */
  chooseConnection: (currentConnectionId: string) => Promise<string | undefined>;
  /** The existing model picker of a custom gateway; undefined when cancelled. */
  chooseModel: (connectionId: string) => Promise<string | undefined>;
  /**
   * Outside repairs need a separate recheck. A cancelled prompt leaves Connect open.
   */
  runRepair: (action: FirstUseRepairAction) => Promise<'done' | 'outside' | 'cancelled'>;
  /** Create the starter team on exactly this connection; returns the PM's id, or undefined when nothing was created. */
  createTeam: (connection: FirstUseConnectionChoice) => Promise<string | undefined>;
  /** Create Solo on exactly this connection; returns its id, or undefined when nothing was created. */
  createSolo: (connection: FirstUseConnectionChoice) => Promise<string | undefined>;
  /**
   * Admit the goal as the agent's task through the Chat's own send path, under the start's request identity, which
   * is stored with the admitted message. True, or the reason it was refused.
   */
  admit: (agentId: string, text: string, requestId: string) => true | string;
  /** True when the agent's conversation holds the message admitted under this request identity. Never by text. */
  admitted: (agentId: string, requestId: string) => boolean;
  /** Show this agent's conversation in the Chat, so its message box can take the handed-over goal. */
  selectAgent: (agentId: string) => void;
  /** Append a goal to an agent's message box, on the person's own action. */
  insertIntoComposer: (agentId: string, text: string) => void;
  openCustomTeam: () => Promise<void>;
  returningOffer: () => Promise<ReturningTeamChoice | undefined>;
  loadReturningTeam: (choice: ReturningTeamChoice) => Promise<'changed' | void>;
  openOtherSavedTeams: () => Promise<void>;
  /** The chat page that should take a hand-over now, or undefined when none is visible. */
  handoverContainer: () => 'sidebar' | 'workbench' | undefined;
  changed: () => void;
  newId: () => string;
  now: () => Date;
  log?: (line: string) => void;
}

export class FirstUseController {
  private record: FirstUseRecord;
  private rosterReady = false;
  private options: FirstUseConnectionOption[] = [];
  private pendingChoice?: FirstUseConnectionChoice;
  private connectBusy = false;
  private signupOpening?: Promise<void>;
  private repair?: FirstUseRepair;
  /** The repair's action was taken and is finished elsewhere: the card's one action is now Check again. */
  private repairOutside = false;
  private note?: string;
  private error?: string;
  private checking = 0;
  private starting?: Promise<void>;
  private offer?: { id: string; choice: ReturningTeamChoice };
  private startOffer?: { id: string; connectionId: string };
  private writes: Promise<void> = Promise.resolve();
  private pasteKey?: FirstUseConnectionOption;
  private installCli?: string;
  private readyStripDismissed = false;

  constructor(private readonly deps: FirstUseControllerDeps) {
    this.record = parseFirstUseRecord(deps.state.get(FIRST_USE_RECORD_KEY));
  }

  /** The roster is in (or could not be loaded): recover an interrupted start, then hand over or offer a team. */
  async rosterLoaded(): Promise<void> {
    this.rosterReady = true;
    const recovered = recoverFirstUseStart(this.record, {
      agentExists: (agentId) => this.deps.listAgents().some((agent) => agent.id === agentId),
      admitted: (start) => !!start.receiverAgentId && !!start.requestId && this.deps.admitted(start.receiverAgentId, start.requestId),
    });
    if (recovered !== this.record) {
      this.deps.log?.(`[first-use] recovered an interrupted start: ${this.record.start?.phase} -> ${recovered.start?.phase ?? 'ended'}.`);
      await this.save(recovered);
      if (recovered.handover) this.deps.selectAgent(recovered.handover.agentId);
    }
    await this.rosterChanged();
  }

  /** Called on every roster change. A roster that appears without a start takes the unsent goal (never sends it). */
  async rosterChanged(): Promise<void> {
    if (!this.rosterReady || this.starting) return;
    const agents = this.deps.listAgents();
    if (agents.length > 0) {
      this.resetConnect();
      this.offer = undefined;
      this.error = undefined;
      const receiver = handoverReceiver(agents);
      const handover = this.record.handover;
      const stale = handover && !agents.some((agent) => agent.id === handover.agentId);
      if (receiver && this.record.text.trim() && (!handover || stale)) {
        await this.save({ ...this.record, handover: { agentId: receiver, revision: this.record.revision } });
        this.deps.selectAgent(receiver);
      }
    } else {
      if (this.record.handover) {
        const { handover: _gone, ...rest } = this.record;
        await this.save(rest);
      }
      await this.refreshReturningOffer();
      await this.loadOptions();
    }
    this.deps.changed();
  }

  view(): FirstUseView | undefined {
    if (!this.rosterReady) return undefined;
    const agents = this.deps.listAgents();
    const record = this.record;
    if (agents.length > 0) {
      const readyStrip = record.start?.phase === 'accepted' && record.start.readyStripEligible
        && agents.some(a => a.id === record.start?.receiverAgentId)
        && !this.readyStripDismissed && !this.deps.readyStripSeen?.() ? record.start.kind : undefined;
      const handover = record.handover;
      if (readyStrip) return { ...this.baseView(false), readyStrip };
      if (!handover || !record.text.trim() || handover.revision !== record.revision) return undefined;
      if (handover.kept) return { ...this.baseView(false), unsent: { agentId: handover.agentId, text: record.text, revision: record.revision } };
      const container = this.deps.handoverContainer();
      return container
        ? { ...this.baseView(false), handover: { agentId: handover.agentId, text: record.text, revision: record.revision, container } }
        : undefined;
    }
    const view = this.baseView(true);
    const connectionId = this.pendingChoice?.connectionId ?? this.connectionId();
    const note = this.deps.connectionAdvisory?.(connectionId) ?? this.note;
    view.connection = { label: this.deps.connectionLabel(connectionId) ?? connectionId, ...(note ? { note } : {}) };
    if (view.phase === 'connect') {
      view.connections = this.options;
      if (this.pasteKey) view.pasteKey = { id: this.pasteKey.id, label: this.pasteKey.label };
      view.installCli = this.installCli;
      if (this.pasteKey?.id === 'unode' || this.repair?.action.kind === 'unode-onboarding') view.unodeKeyLinks = true;
    }
    if (view.phase === 'connect' && this.repair) {
      view.repair = {
        title: this.repair.title,
        detail: this.repair.detail,
        ...(this.repair.steps ? { steps: this.repair.steps } : {}),
        actionLabel: this.repairOutside ? 'Check again' : this.repair.action.kind === 'unode-onboarding'
          ? 'Paste your Unode key' : this.repair.action.label,
      };
    }
    if (view.phase === 'start') view.startOfferId = this.startOfferId(connectionId);
    if (this.offer) {
      const { label, detail } = this.offer.choice;
      view.returning = { id: this.offer.id, label, detail };
    }
    return view;
  }

  private baseView(active: boolean): FirstUseView {
    return {
      active,
      text: this.record.text,
      revision: this.record.revision,
      phase: this.record.step ?? 'connect',
      ...(this.connectBusy ? { checking: true } : {}),
      ...(this.starting ? { starting: true } : {}),
      suggestions: FIRST_USE_SUGGESTIONS,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /** The goal as typed, from either Chat page. Ignored while a start runs: that start sends the revision it took. */
  async draft(text: string): Promise<void> {
    if (this.starting || startInProgress(this.record)) return;
    const next = text.slice(0, FIRST_USE_TEXT_LIMIT);
    if (next === this.record.text) return;
    this.error = undefined;
    await this.save({ ...this.record, text: next, revision: this.record.revision + 1 });
    this.deps.changed();
  }

  async action(action: FirstUseAction, offerId?: string, connectionId?: string, text?: string): Promise<void> {
    switch (action) {
      case 'dismiss-ready':
        if (!this.view()?.readyStrip) return;
        this.readyStripDismissed = true;
        this.deps.changed();
        await this.deps.markReadyStripSeen?.();
        return;
      case 'continue': return this.selectTask(text);
      case 'choose-program':
      case 'check-program': {
        const cli = this.installCli;
        if (cli !== 'claude-cli' && cli !== 'codex-cli') return;
        return this.connect(async () => this.connectionChoice(cli),
          action === 'choose-program' ? { kind: 'choose-cli', cli, label: 'Choose program…' } : undefined);
      }
      case 'paste-key': {
        const id = connectionId;
        const paste = this.deps.pasteKey;
        if (!this.connectBusy && paste && id && ['unode', 'roam', 'openrouter'].includes(id) && this.options.some(option => option.id === id)) {
          return this.connect(async () => {
            const choice = this.connectionChoice(id);
            this.selectConnection(choice);
            return await paste(id) ? choice : undefined;
          });
        }
        return;
      }
      case 'connect':
      case 'provider-website': {
        if (!this.idle() || this.record.step) return;
        const option = this.options.find(option => option.id === connectionId);
        if (!option) return;
        if (action === 'provider-website') {
          if (!option.website || this.signupOpening) return;
          this.resetConnect();
          this.selectConnection(this.connectionChoice(option.id));
          this.pasteKey = option;
          this.deps.changed();
          await (this.signupOpening = this.deps.openProviderPage(option.id, 'signup')).finally(() => {
            this.signupOpening = undefined;
          });
          return;
        }
        if (option.installCommand && option.status !== 'found') {
          this.resetConnect();
          this.selectConnection(this.connectionChoice(option.id));
          this.installCli = option.id;
          this.deps.changed();
          return;
        }
        return this.connect(async () => this.connectionChoice(option.id));
      }
      case 'more-connections': return this.pickConnection(() => this.deps.chooseConnection(this.connectionId()));
      case 'other-service': return this.pickConnection(this.deps.addGateway);
      case 'create-key-page':
      case 'add-funds-page':
        if (this.idle() && !this.record.step && (this.pasteKey?.id === 'unode' || this.repair?.action.kind === 'unode-onboarding')) {
          await this.deps.openProviderPage('unode', action === 'create-key-page' ? 'create-key' : 'add-funds');
        }
        return;
      case 'change-task':
        if (this.idle() && this.record.step === 'start') {
          await this.save({ ...this.record, step: 'task' });
          this.deps.changed();
        }
        return;
      case 'start-team': return this.start('team', offerId);
      case 'start-solo': return this.start('solo', offerId);
      case 'repair': return this.runRepair();
      case 'change-connection': return this.changeConnection();
      case 'custom-team': if (this.idle()) await this.deps.openCustomTeam(); return;
      case 'load-team': return this.loadReturningTeam(offerId);
      case 'other-teams': if (this.idle()) await this.deps.openOtherSavedTeams(); return;
      case 'move-unsent': return this.moveUnsent();
    }
  }

  /** A chat page reports what it did with a hand-over: put into the message box, or kept because of a newer draft. */
  async handoverResult(revision: number, applied: boolean): Promise<void> {
    const handover = this.record.handover;
    if (!handover || handover.revision !== revision || this.record.revision !== revision) return;
    if (applied) {
      this.error = undefined;
      await this.save(retireAcceptedText(this.record, revision));
    } else if (!handover.kept) {
      await this.save({ ...this.record, handover: { ...handover, kept: true } });
    }
    this.deps.changed();
  }

  private idle(): boolean {
    return this.rosterReady && !this.starting && this.deps.listAgents().length === 0;
  }

  private connectionId(): string {
    return this.record.connectionId ?? this.deps.defaultConnectionId();
  }

  private connectionChoice(connectionId = this.connectionId()): FirstUseConnectionChoice {
    return { connectionId, ...(this.record.model && this.record.connectionId === connectionId ? { model: this.record.model } : {}) };
  }

  private async refreshReturningOffer(): Promise<void> {
    const choice = await this.deps.returningOffer().catch(() => undefined);
    const previous = this.offer;
    if (!choice) {
      this.offer = undefined;
      return;
    }
    const sameTeam = previous?.choice.sourceVersion === choice.sourceVersion
      && previous?.choice.ref.scope === choice.ref.scope && previous.choice.ref.slug === choice.ref.slug;
    this.offer = { id: sameTeam ? previous.id : this.deps.newId(), choice };
  }

  private async loadReturningTeam(id: string | undefined): Promise<void> {
    if (!this.idle()) return;
    const offer = this.offer;
    if (!offer || id !== offer.id || await this.deps.loadReturningTeam(offer.choice) === 'changed') {
      await this.refreshReturningOffer();
      if (this.idle()) this.error = 'That saved team changed. Choose it again.';
      this.deps.changed();
    }
  }

  private selectConnection(choice: FirstUseConnectionChoice): void {
    if (this.pendingChoice?.connectionId !== choice.connectionId) {
      this.pasteKey = undefined;
      this.installCli = undefined;
      this.repair = undefined;
      this.repairOutside = false;
      this.note = undefined;
    }
    this.pendingChoice = choice;
  }

  async refreshConnectionOptions(): Promise<void> {
    if (!this.idle() || this.record.step) return;
    await this.loadOptions();
    this.deps.changed();
  }

  async showConnect(): Promise<void> {
    if (this.record.step) await this.changeConnection();
    else await this.refreshConnectionOptions();
  }

  private async loadOptions(): Promise<void> {
    const preferred = this.record.connectionId ?? (this.deps.defaultExplicit() ? this.deps.defaultConnectionId() : undefined);
    this.options = await this.deps.connectionOptions(preferred).catch(() => []);
  }

  private resetConnect(): void {
    ++this.checking;
    this.connectBusy = false;
    this.pendingChoice = undefined;
    this.repair = undefined;
    this.repairOutside = false;
    this.note = undefined;
    this.installCli = undefined;
    this.pasteKey = undefined;
  }

  private async changeConnection(): Promise<void> {
    if (!this.idle()) return;
    this.resetConnect();
    this.error = undefined;
    await this.save({ ...this.record, step: undefined });
    await this.loadOptions();
    this.deps.changed();
  }

  private async selectTask(text = this.record.text): Promise<void> {
    if (!this.idle() || this.record.step !== 'task') return;
    const goal = text.slice(0, FIRST_USE_TEXT_LIMIT);
    if (!goal.trim()) return;
    const revision = goal === this.record.text ? this.record.revision : this.record.revision + 1;
    this.error = undefined;
    await this.save({ ...this.record, text: goal, revision, step: 'start' });
    this.deps.changed();
  }

  private pickConnection(pick: () => Promise<string | undefined>): Promise<void> {
    return this.connect(async () => {
      const picked = await pick();
      return picked ? this.connectionChoice(picked) : undefined;
    });
  }

  private checkChoice(choice: FirstUseConnectionChoice, localOnly = false): Promise<FirstUseReadiness> {
    return this.deps.readiness({ ...choice, implicitDefault: false, localOnly });
  }

  private async connect(
    pick: () => Promise<FirstUseConnectionChoice | undefined>,
    repairAction?: FirstUseRepairAction,
    checkAgain = false,
  ): Promise<void> {
    if (!this.idle() || this.record.step) return;
    const seq = ++this.checking;
    const current = () => seq === this.checking && this.idle() && !this.record.step;
    this.connectBusy = true;
    this.error = undefined;
    this.deps.changed();
    try {
      let choice = await pick();
      if (!choice || !current()) return;
      this.selectConnection(choice);
      if (!repairAction) this.repair = undefined;
      this.repairOutside = false;
      this.deps.changed();
      if (!checkAgain && repairAction && (repairAction.kind === 'cli-login' || repairAction.kind === 'choose-cli' || repairAction.kind === 'open-providers')) {
        const outcome = await this.deps.runRepair(repairAction);
        if (!current() || outcome === 'cancelled') return;
        if (outcome === 'outside') {
          this.repairOutside = true;
          return;
        }
      }
      if (!current()) return;
      let result = await this.checkChoice(choice);
      if (!current()) return;
      if (!result.ready && !checkAgain) {
        const action = result.repair.action;
        if (action.kind === 'choose-model' || action.kind === 'set-api-key' || action.kind === 'unode-onboarding') {
          this.repair = result.repair;
          if (action.kind === 'choose-model') {
            const model = await this.deps.chooseModel(choice.connectionId);
            if (!model || !current()) return;
            choice = { ...choice, model };
          } else {
            const outcome = await this.deps.runRepair(action);
            if (!current() || outcome !== 'done') return;
          }
          result = await this.checkChoice(choice);
          if (!current()) return;
        }
      }
      if (result.ready) {
        this.note = result.note;
        this.repair = undefined;
        this.pendingChoice = undefined;
        this.installCli = undefined;
        this.pasteKey = undefined;
        await this.save({ ...this.record, ...choice, model: choice.model, step: 'task' });
      } else if (!result.ready) {
        this.repair = result.repair;
        if (result.repair.action.kind !== 'choose-cli') this.installCli = undefined;
      }
    } catch (error) {
      if (current()) this.error = `UnodeAi could not check this connection: ${describe(error)}`;
    } finally {
      if (seq === this.checking) {
        this.connectBusy = false;
        this.deps.changed();
      }
    }
  }

  private runRepair(): Promise<void> {
    const action = this.repair?.action;
    const choice = this.pendingChoice;
    if (!action || !choice || this.connectBusy) return Promise.resolve();
    return this.connect(async () => action.kind === 'use-connection' ? this.connectionChoice(action.connectionId) : choice,
      action, this.repairOutside);
  }

  /**
   * A start button. The one action that creates the agents and sends the goal. A second click while a start runs, or a
   * click for an offer that has expired, cannot start the task.
   */
  private async start(kind: FirstUseStartKind, offerId: string | undefined): Promise<void> {
    if (!this.idle() || this.record.step !== 'start' || !this.record.text.trim()) {
      this.deps.changed();
      return;
    }
    const choice = this.connectionChoice();
    if (offerId !== this.startOfferId(choice.connectionId)) {
      this.deps.changed();
      return;
    }
    this.starting = this.runStart(kind, choice).finally(async () => {
      this.starting = undefined;
      if (this.deps.listAgents().length > 0 && this.record.text.trim() && !this.record.handover) {
        await this.rosterChanged();
      } else {
        this.deps.changed();
      }
    });
    this.deps.changed();
    return this.starting;
  }

  private startOfferId(connectionId: string): string {
    if (this.startOffer?.connectionId !== connectionId) this.startOffer = { id: this.deps.newId(), connectionId };
    return this.startOffer.id;
  }

  private async runStart(kind: FirstUseStartKind, choice: FirstUseConnectionChoice): Promise<void> {
    if (this.deps.folderless) {
      this.error = 'Open a project folder first. The window reloads, so copy your task before you open it.';
      return;
    }
    try {
      const result = await this.checkChoice(choice, true);
      if (!result.ready) {
        this.pendingChoice = choice;
        this.repair = result.repair;
        await this.save({ ...this.record, step: undefined });
        await this.loadOptions();
        return;
      }
    } catch (error) {
      this.error = `UnodeAi could not check this connection: ${describe(error)}`;
      return;
    }
    if (this.deps.listAgents().length > 0) return;
    const startId = this.deps.newId();
    const start: FirstUseStart = {
      startId, kind, phase: 'creating', connectionId: choice.connectionId, textRevision: this.record.revision,
      startedAt: this.deps.now().toISOString(), ...(choice.model ? { model: choice.model } : {}),
    };
    this.error = undefined;
    const before = this.record;
    // Written before anything is created, so a reload mid-creation finds the start and never repeats it silently. A
    // start that could not be written durably creates and sends nothing.
    try {
      await this.persist({ ...this.record, start });
    } catch (error) {
      this.record = before;
      this.error = `The task was not started: UnodeAi could not save its start (${describe(error)}). Your goal is kept here.`;
      this.deps.log?.(`[first-use] start ${startId} was not saved, so nothing was created: ${describe(error)}`);
      return;
    }
    this.deps.changed();
    let receiver: string | undefined;
    let failure: string | undefined;
    try {
      receiver = kind === 'team' ? await this.deps.createTeam(choice) : await this.deps.createSolo(choice);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (!receiver) {
      const { start: _ended, ...rest } = this.record;
      await this.save(rest);
      this.error = failure ?? 'No agents were created. Your goal is kept here.';
      this.deps.log?.(`[first-use] start ${startId} created nothing: ${this.error}`);
      return;
    }
    const sending: FirstUseStart = {
      ...start, phase: 'sending', receiverAgentId: receiver, requestId: firstUseRequestId(startId), readyStripEligible: true,
    };
    let admitted: true | string;
    try {
      // Save the identity and strip eligibility together so recovery can show the strip if admission succeeds.
      await this.persist({ ...this.record, start: sending });
      admitted = this.deps.admit(receiver, this.record.text, sending.requestId!);
    } catch (error) {
      admitted = `Your goal was not sent: UnodeAi could not save its start (${describe(error)}). It is in the message box; send it when you want.`;
    }
    if (admitted !== true) {
      // The agents exist; the goal goes into the receiver's message box, where the person's Send starts it.
      const { start: _ended, ...rest } = this.record;
      await this.save({ ...rest, step: undefined, handover: { agentId: receiver, revision: this.record.revision } });
      this.deps.selectAgent(receiver);
      this.error = admitted;
      this.deps.log?.(`[first-use] start ${startId}: the task was not admitted: ${admitted}`);
      return;
    }
    await this.save({ ...retireAcceptedText(this.record, start.textRevision), start: { ...sending, phase: 'accepted' } });
    this.deps.log?.(`[first-use] start ${startId}: ${kind} created on ${choice.connectionId}; the task was admitted to ${receiver}.`);
  }

  private async moveUnsent(): Promise<void> {
    const handover = this.record.handover;
    if (!handover?.kept || !this.record.text.trim()) return;
    if (!this.deps.listAgents().some((agent) => agent.id === handover.agentId)) return;
    this.deps.insertIntoComposer(handover.agentId, this.record.text);
    await this.save(retireAcceptedText(this.record, this.record.revision));
    this.deps.changed();
  }

  /**
   * Write the record durably, in order. The caller gets the failure; the queue stays usable for later writes. The
   * record held in memory is already `next`.
   */
  private persist(next: FirstUseRecord): Promise<void> {
    this.setRecord(next);
    const write = this.writes.then(() => this.deps.state.update(FIRST_USE_RECORD_KEY, next));
    this.writes = write.then(() => undefined, () => undefined);
    return Promise.resolve(write);
  }

  /** A write whose failure is shown and logged, and stops nothing else: the goal stays held in memory. */
  private async save(next: FirstUseRecord): Promise<void> {
    if (this.deps.folderless) {
      this.setRecord(next);
      return;
    }
    try {
      await this.persist(next);
    } catch (error) {
      this.error = `UnodeAi could not save your goal (${describe(error)}). It stays here until the window closes.`;
      this.deps.log?.(`[first-use] the record could not be saved: ${describe(error)}`);
    }
  }

  private setRecord(next: FirstUseRecord): void {
    const previous = this.record;
    if (previous.step !== next.step || previous.revision !== next.revision
      || previous.connectionId !== next.connectionId || previous.model !== next.model) this.startOffer = undefined;
    this.record = next;
  }

  /** Test seam and diagnostics: the record as held now. */
  snapshot(): FirstUseRecord {
    return structuredClone(this.record);
  }

  /** Put text in the goal box when it is empty (Run Demo Task with no agent). Never sends. */
  async offerGoal(text: string): Promise<void> {
    if (this.record.text.trim() || this.starting) return;
    await this.draft(text);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

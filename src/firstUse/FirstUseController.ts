import {
  FIRST_USE_MODEL_PREFERENCES_LIMIT, FIRST_USE_RECORD_KEY, FIRST_USE_ROLES, FIRST_USE_TEXT_LIMIT,
  type FirstUseConnectReturn, type FirstUseRecord, type FirstUseStart, type FirstUseStartKind, type FirstUseStep,
  firstUseRequestId, handoverReceiver, parseFirstUseRecord, parseFirstUseRole, recoverFirstUseStart, retireAcceptedText, startInProgress,
} from './firstUseRecord';
import { parseTeamConnectionPlan, teamRoleModel, type TeamConnectionForm, type TeamConnectionPlan, type TeamRoleConnectionChoice } from '../roles/TeamConnectionPlan';
import type { FirstUseCli, FirstUseReadiness, FirstUseReadinessInput, FirstUseRepair, FirstUseRepairAction } from './firstUseReadiness';
import type { ReturningTeamChoice } from './returningTeam';
import type { ProjectOverviewSession, ProjectOverviewView } from './projectOverview';

export const FIRST_USE_SUGGESTIONS: readonly string[] = Object.freeze([
  'Explain how this project is organised and where I should start.',
  'Find one bug in this project, fix it, and show me how you checked the fix.',
  'Total the numbers in a spreadsheet in this project and make a PowerPoint slide with an editable chart. Ask me which file to use if it is not clear.',
]);

const OPTIONS_CHECK_MS = 10_000;
// A CLI readiness check can run two consecutive 15-second probes.
const READINESS_CHECK_MS = 35_000;
const CHECK_CONNECTIONS_FAILED = 'We couldn’t check your connections. Your task is saved.';
const CONNECTION_CHECK_FAILED = 'We couldn’t connect. Try again.';

function boundConnectionCheck<T>(check: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The connection check timed out.')), limitMs);
  });
  return Promise.race([check, deadline]).finally(() => clearTimeout(timer));
}

export type FirstUsePhase = FirstUseStep;
export type FirstUseProviderPage = 'signup' | 'create-key' | 'add-funds';

export interface FirstUseConnectionOption {
  id: string;
  label: string;
  status?: 'found' | 'saved' | 'environment';
  preferred?: boolean;
  usable?: boolean;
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
  savedOwnTask?: boolean;
  connectionReady?: string;
  hasUsableConnection?: boolean;
  revision: number;
  phase: FirstUsePhase;
  startOfferId?: string;
  connectReturn?: FirstUseConnectReturn;
  taskKind?: FirstUseRecord['taskKind'];
  plan?: TeamConnectionPlan;
  defaultMissing?: boolean;
  roles?: readonly FirstUseRole[];
  canMixConnections?: boolean;
  teamBlocked?: string;
  soloBlocked?: string;
  roleEditor?: {
    roleIndex: number;
    connectionId: string;
    model: string;
    connections: { id: string; label: string; model: string }[];
  };
  checking?: boolean;
  roleBrowsing?: boolean;
  starting?: boolean;
  connections?: readonly FirstUseConnectionOption[];
  keyPageConnectionId?: string;
  pasteKey?: { id: string; label: string };
  openingWebsite?: boolean;
  installCli?: string;
  readyStrip?: FirstUseStartKind;
  workspace?: 'folder' | 'trust';
  overview?: ProjectOverviewView;
  connection?: { label: string; note?: string };
  repair?: { title: string; detail: string; steps?: string[]; actionLabel: string; kind?: FirstUseRepairAction['kind'];
    cli?: FirstUseCli; cliIssue?: 'missing' | 'version' | 'failed'; outside?: boolean; missingKey?: true };
  keySaveFailed?: { id: string; retryRepair?: boolean };
  canRetryConnection?: boolean;
  connectionCheckFailed?: boolean;
  error?: string;
  returning?: FirstUseReturningOffer;
  suggestions: readonly string[];
  /** An unsent goal for an agent's message box. Only the page of `container` applies it. */
  handover?: { agentId: string; text: string; revision: number; container: 'sidebar' | 'workbench' };
  /** A goal the page did not put into a message box because that agent already had a draft. */
  unsent?: { agentId: string; text: string; revision: number };
}

export type FirstUseAction =
  | 'continue' | 'choose-project' | 'choose-bug' | 'choose-spreadsheet'
  | 'overview-show' | 'overview-choose'
  | 'start-team' | 'start-solo' | 'custom-team' | 'repair' | 'change-connection' | 'load-team'
  | 'other-teams' | 'move-unsent' | 'connect' | 'other-service' | 'change-task' | 'back'
  | 'provider-website' | 'create-key-page' | 'add-funds-page' | 'paste-key' | 'choose-program' | 'check-program'
  | 'dismiss-ready' | 'restore-own-task' | 'retry-connection' | 'cli-instructions'
  | 'mix-connections' | 'edit-role' | 'role-connect' | 'role-repair' | 'role-browse' | 'role-apply' | 'role-cancel';

/** Actions that choose a task or move to another first-use page. */
const FIRST_USE_PAGE_MOVES: ReadonlySet<FirstUseAction> = new Set<FirstUseAction>([
  'continue', 'choose-project', 'choose-bug', 'choose-spreadsheet', 'change-task', 'back', 'change-connection',
]);

/**
 * Page moves and other actions that only read local state, start no program and send nothing. The page answers them at
 * once while the organization policy is still being read. Every other action waits for that read, and is dropped when
 * the person moved to another page in the meantime: it belongs to the page it was pressed on.
 */
const FIRST_USE_LOCAL_ACTIONS: ReadonlySet<FirstUseAction> = new Set<FirstUseAction>([
  ...FIRST_USE_PAGE_MOVES, 'overview-show', 'overview-choose', 'restore-own-task', 'dismiss-ready',
]);

/** `policyRead` starts the read once and settles when it is done. Resolves to false when the action must not run. */
export function firstUseActionGate(policyRead: () => Promise<void>): (action: FirstUseAction) => Promise<boolean> {
  let moves = 0;
  return async action => {
    if (FIRST_USE_PAGE_MOVES.has(action)) moves++;
    if (FIRST_USE_LOCAL_ACTIONS.has(action)) return true;
    const pressedAt = moves;
    await policyRead();
    return pressedAt === moves;
  };
}

export interface FirstUseConnectionChoice {
  connectionId: string;
  model?: string;
}

interface FirstUseRole extends FirstUseConnectionChoice {
  roleIndex: number;
  roleKey: string;
  label: string;
  connectionLabel?: string;
  usesDefault?: boolean;
  problem?: string;
  problemSummary?: string;
  repair?: 'connection' | 'model' | 'trust';
  unchecked?: boolean;
  issue?: 'connection' | 'model' | 'coordinator' | 'trust';
}

interface StartOffer {
  id: string;
  signature: string;
}

export interface FirstUseControllerDeps {
  overview?: ProjectOverviewSession;
  /** Workspace-scoped state (the bound-root namespace). */
  state: { get<T>(key: string): T | undefined; update(key: string, value: unknown): PromiseLike<void> };
  /** Without a project store, setup can proceed in memory until the task is ready to start. */
  folderless?: boolean;
  isCurrent: () => boolean;
  listAgents: () => ReadonlyArray<{ id: string; role: string }>;
  /** The current default connection, resolved at display time. */
  defaultConnectionId: () => string;
  /** True when the person set `unode.defaultProvider` themselves. */
  defaultExplicit: () => boolean;
  connectionOptions: (preferred?: string) => Promise<FirstUseConnectionOption[]>;
  openProviderPage: (connectionId: string, page: FirstUseProviderPage) => Promise<boolean | void>;
  hasKeyPage?: (connectionId: string) => boolean;
  openCliInstructions?: (cli: FirstUseCli) => Promise<unknown>;
  pasteKey?: (connectionId: string) => Promise<boolean>;
  readyStripSeen?: () => boolean;
  markReadyStripSeen?: () => PromiseLike<void>;
  connectionLabel: (connectionId: string) => string | undefined;
  connectionAdvisory?: (connectionId: string) => string | undefined;
  teamForm: (plan: TeamConnectionPlan) => TeamConnectionForm;
  connectionFacts: (connectionId: string) => {
    revision: string; cli?: boolean; coordinator: boolean; needsTrust?: boolean; catalogModels?: readonly string[];
  } | undefined;
  readiness: (input: FirstUseReadinessInput) => Promise<FirstUseReadiness>;
  /** The existing connection picker; undefined when cancelled. Never changes the global default. */
  chooseConnection: (currentConnectionId: string) => Promise<string | undefined>;
  /** The existing model picker of a custom gateway; undefined when cancelled. */
  chooseModel: (connectionId: string) => Promise<string | undefined>;
  browseRoleModel?: (connectionId: string) => Promise<string | undefined>;
  /**
   * Outside repairs need a separate recheck. A cancelled prompt leaves Connect open.
   */
  runRepair: (action: FirstUseRepairAction) => Promise<'done' | 'outside' | 'cancelled'>;
  /** Create the planned starter team and return the PM's id if created. */
  createTeam: (plan: TeamConnectionPlan, isCurrent: () => boolean, includeSolo: boolean) => Promise<string | undefined>;
  /** Create Solo on exactly this connection; returns its id, or undefined when nothing was created. */
  createSolo: (connection: FirstUseConnectionChoice, isCurrent: () => boolean) => Promise<string | undefined>;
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
  private optionsChecking = 0;
  private starting?: Promise<void>;
  private offer?: { id: string; choice: ReturningTeamChoice };
  private startOffer?: StartOffer;
  private writes: Promise<void> = Promise.resolve();
  private pasteKey?: FirstUseConnectionOption;
  private keySaveFailed?: FirstUseView['keySaveFailed'];
  private connectionReady?: string;
  private installCli?: string;
  private readyStripDismissed = false;
  private startChecking = false;
  private startRepairs = new Map<string, FirstUseRepair>();
  private retired = false;

  constructor(private readonly deps: FirstUseControllerDeps) {
    this.record = parseFirstUseRecord(deps.state.get(FIRST_USE_RECORD_KEY));
  }

  /** Stop pending checks and drain writes before Workspace Reset clears the stored record. */
  async retire(): Promise<void> {
    this.retired = true;
    this.resetConnect();
    await this.writes;
  }

  private isCurrent(): boolean {
    return !this.retired && this.deps.isCurrent();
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
      if (recovered.handover && this.isCurrent()) this.deps.selectAgent(recovered.handover.agentId);
    }
    await this.rosterChanged();
  }

  /** Called on every roster change. A roster that appears without a start takes the unsent goal (never sends it). */
  async rosterChanged(): Promise<void> {
    if (!this.rosterReady || this.starting || !this.isCurrent()) return;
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
    if (!this.rosterReady || !this.isCurrent()) return undefined;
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
    view.overview = this.deps.overview?.view(record.taskKind === 'project' ? record.revision : undefined);
    const connectionId = this.pendingChoice?.connectionId ?? this.connectChoice()?.connectionId ?? this.connectionId();
    const note = this.deps.connectionAdvisory?.(connectionId) ?? this.note;
    view.connection = { label: this.deps.connectionLabel(connectionId) ?? connectionId, ...(note ? { note } : {}) };
    if (view.phase === 'task') {
      view.hasUsableConnection = this.options.some(option => option.usable || option.status === 'saved' || option.status === 'environment');
      if (this.error === CHECK_CONNECTIONS_FAILED) view.canRetryConnection = true;
    }
    if (view.phase === 'connect') {
      view.connections = this.options;
      if (this.pasteKey) view.pasteKey = { id: this.pasteKey.id, label: this.pasteKey.label };
      if (this.signupOpening && this.pasteKey) view.openingWebsite = true;
      view.installCli = this.installCli;
      view.keySaveFailed = this.keySaveFailed;
      if (this.error && (this.pendingChoice || this.error === CHECK_CONNECTIONS_FAILED)) view.canRetryConnection = true;
      if (this.error === CONNECTION_CHECK_FAILED) view.connectionCheckFailed = true;
      view.keyPageConnectionId = this.keyPageConnectionId();
    }
    if (view.phase === 'connect' && this.repair) {
      view.repair = {
        title: this.repair.title,
        detail: this.repair.detail,
        ...(this.repair.steps ? { steps: this.repair.steps } : {}),
        actionLabel: this.repairOutside ? 'Check again' : this.repair.action.kind === 'unode-onboarding'
          ? 'Paste your Unode key' : this.repair.action.label,
        kind: this.repair.action.kind,
        outside: this.repairOutside,
        ...('cli' in this.repair.action ? { cli: this.repair.action.cli } : {}),
        ...(this.repair.action.kind === 'open-providers' && this.repair.action.missingKey ? { missingKey: true } : {}),
        cliIssue: this.repair.cliIssue,
      };
    }
    if (view.phase === 'start') {
      const { plan, form, roles, signature } = this.projectPlan();
      const workspace = this.deps.folderless ? 'Open a folder for this task.' : undefined;
      view.plan = plan;
      view.defaultMissing = !form.connections.some(option => option.id === plan.connectionId);
      view.roles = roles.map(row => this.describeRole(row, plan));
      view.teamBlocked = workspace ?? view.roles.slice(0, -1).find(row => row.problem)?.problem;
      view.soloBlocked = workspace ?? view.roles.at(-1)?.problem;
      view.startOfferId = this.startOfferId(signature);
      if (this.mixChoices(plan, form, roles)) view.canMixConnections = true;
      const target = record.connectReturn;
      if (target?.kind === 'role') {
        view.teamBlocked = view.soloBlocked = 'Apply or cancel the role edit first.';
        const row = roles[target.roleIndex];
        if (row) {
          const choice = target.choice ?? plan.roleConnections?.find(item => item.roleIndex === row.roleIndex);
          const connections = form.connections.filter(option => option.id === row.connectionId || option.id === plan.connectionId
            || option.id === choice?.connectionId || this.options.some(available => available.id === option.id
              && (available.usable || available.status === 'saved' || available.status === 'environment')));
          view.roleEditor = { roleIndex: row.roleIndex, connectionId: choice?.connectionId ?? '',
            model: choice ? choice.model ?? this.editorModel(row.roleIndex, choice.connectionId, plan, form) : row.model ?? '',
            connections: [{ id: '', label: 'Use default', model: this.editorModel(row.roleIndex, '', plan, form) },
              ...connections.map(option => ({ id: option.id, label: this.deps.connectionLabel(option.id) ?? option.label,
                model: this.editorModel(row.roleIndex, option.id, plan, form) }))] };
        }
      }
    }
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
      ...(active && this.record.ownTask ? { savedOwnTask: true } : {}),
      ...(active && this.connectionReady ? { connectionReady: this.connectionReady } : {}),
      revision: this.record.revision,
      phase: this.step(),
      taskKind: this.record.taskKind,
      connectReturn: this.record.connectReturn,
      ...(this.startChecking || (this.connectBusy && this.step() !== 'start') ? { checking: true } : {}),
      ...(this.connectBusy && this.step() === 'start' ? { roleBrowsing: true } : {}),
      ...(this.starting ? { starting: true } : {}),
      suggestions: FIRST_USE_SUGGESTIONS,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  /** The goal as typed, from either Chat page. Ignored while a start runs: that start sends the revision it took. */
  async draft(text: string): Promise<void> {
    if (!this.isCurrent() || this.starting || startInProgress(this.record)) return;
    const next = text.slice(0, FIRST_USE_TEXT_LIMIT);
    if (next === this.record.text && this.record.taskKind === 'own') return;
    if (!next && this.record.taskKind && this.record.taskKind !== 'own') return;
    this.error = undefined;
    await this.save({ ...this.record, text: next, taskKind: 'own', revision: this.record.revision + 1,
      ownTask: next.trim() ? undefined : this.record.ownTask,
      connectReturn: this.step() === 'task' ? undefined : this.record.connectReturn });
    this.deps.changed();
  }

  async action(action: FirstUseAction, offerId?: string, connectionId?: string, text?: string, roleIndex?: number, model?: string): Promise<void> {
    if (!this.isCurrent()) return;
    switch (action) {
      case 'dismiss-ready':
        if (!this.view()?.readyStrip) return;
        this.readyStripDismissed = true;
        this.deps.changed();
        await this.deps.markReadyStripSeen?.();
        return;
      case 'continue': return text === '' && this.record.taskKind && this.record.taskKind !== 'own'
        ? this.selectTask(this.record.text, this.record.taskKind)
        : this.selectTask(text);
      case 'choose-project': return this.selectTask(FIRST_USE_SUGGESTIONS[0], 'project', true);
      case 'overview-show':
      case 'overview-choose':
        if (this.idle() && this.record.taskKind === 'project') return this.showOverview(action === 'overview-choose');
        return;
      case 'choose-bug': return this.selectTask(FIRST_USE_SUGGESTIONS[1], 'bug');
      case 'choose-spreadsheet': return this.selectTask(FIRST_USE_SUGGESTIONS[2], 'spreadsheet');
      case 'restore-own-task':
        if (this.record.ownTask && this.idle() && this.step() === 'task' && !this.connectBusy) {
          await this.draft(this.record.ownTask);
        }
        return;
      case 'retry-connection':
        if (!this.idle() || this.connectBusy || !this.error) return;
        if (this.step() === 'task' && this.error === CHECK_CONNECTIONS_FAILED) {
          return this.selectTask(this.record.text, this.record.taskKind);
        }
        if (this.pendingChoice) {
          const choice = this.pendingChoice;
          return this.connect(async () => choice, undefined, true);
        }
        if (this.step() === 'connect' && this.error === CHECK_CONNECTIONS_FAILED) {
          this.error = undefined;
          return this.refreshConnectionOptions();
        }
        return;
      case 'cli-instructions': {
        const action = this.repair?.action;
        const cli = action && 'cli' in action ? action.cli : this.installCli;
        if (this.idle() && !this.connectBusy && this.step() === 'connect' && (cli === 'claude-cli' || cli === 'codex-cli')) {
          await this.deps.openCliInstructions?.(cli);
        }
        return;
      }
      case 'choose-program':
      case 'check-program': {
        const repair = this.repair?.action;
        const cli = this.installCli ?? (repair && 'cli' in repair ? repair.cli : undefined);
        if (cli !== 'claude-cli' && cli !== 'codex-cli') return;
        return this.connect(async () => this.connectionChoice(cli),
          action === 'choose-program' ? { kind: 'choose-cli', cli, label: 'Choose program…' } : undefined);
      }
      case 'paste-key': {
        const id = connectionId;
        const paste = this.deps.pasteKey;
        const option = this.options.find(option => option.id === id);
        if (this.step() === 'connect' && !this.connectBusy && paste && id && option && ['unode', 'roam', 'openrouter'].includes(id)) {
          if (id === 'openrouter' && !option.status && this.deps.hasKeyPage?.(id)) {
            return this.connect(async () => this.connectionChoice(id));
          }
          return this.connect(async () => {
            const choice = this.connectionChoice(id);
            this.selectConnection(choice);
            try {
              return await paste(id) ? choice : undefined;
            } catch {
              if (this.idle() && this.step() === 'connect' && this.pendingChoice === choice) this.keySaveFailed = { id };
              return undefined;
            }
          });
        }
        return;
      }
      case 'connect':
      case 'provider-website': {
        if (action === 'connect' && connectionId === undefined) return this.showConnect();
        if (!this.idle() || this.step() !== 'connect') return;
        const option = this.options.find(option => option.id === connectionId);
        if (!option) return;
        if (action === 'provider-website') {
          if (!option.website || this.signupOpening) return;
          this.resetConnect();
          this.error = undefined;
          this.selectConnection(this.connectionChoice(option.id));
          const pending = this.pendingChoice;
          this.pasteKey = option;
          this.signupOpening = this.deps.openProviderPage(option.id, 'signup').catch(() => false).then(opened => {
            if (this.idle() && this.step() === 'connect' && this.pendingChoice === pending) {
              if (opened === false) this.error = 'We couldn’t open the provider’s website. Try again.';
            }
          }).finally(() => {
            this.signupOpening = undefined;
            this.deps.changed();
          });
          this.deps.changed();
          await this.signupOpening;
          return;
        }
        if (option.installCommand && option.status !== 'found' && !option.usable) {
          this.resetConnect();
          this.error = undefined;
          this.selectConnection(this.connectionChoice(option.id));
          this.installCli = option.id;
          this.deps.changed();
          return;
        }
        return this.connect(async () => this.connectionChoice(option.id), undefined, false, option.usable && !!option.installCommand);
      }
      case 'other-service': return this.connect(async () => {
        const selected = this.pendingChoice ?? this.connectChoice() ?? this.connectionChoice();
        const picked = await this.deps.chooseConnection(selected.connectionId);
        return picked ? this.connectionChoice(picked) : undefined;
      });
      case 'create-key-page':
      case 'add-funds-page': {
        const id = this.keyPageConnectionId();
        if (this.idle() && this.step() === 'connect' && id && id === connectionId && (action === 'create-key-page' || id === 'unode')) {
          await this.deps.openProviderPage(id, action === 'create-key-page' ? 'create-key' : 'add-funds');
        }
        return;
      }
      case 'change-task':
      case 'back':
        if (this.idle() && !this.connectBusy && (action === 'back' ? this.step() === 'connect' : this.step() !== 'task')) {
          const target = this.record.connectReturn;
          const step = action === 'back' && target && target.kind !== 'task' ? 'start' : 'task';
          this.resetConnect();
          this.error = undefined;
          const keepTarget = step === 'start' ? target?.kind === 'role' : target?.kind === 'task';
          await this.save({ ...this.record, step, connectReturn: keepTarget ? target : undefined });
          this.deps.changed();
        }
        return;
      case 'start-team': return this.start('team', offerId);
      case 'start-solo': return this.start('solo', offerId);
      case 'repair': return this.runRepair();
      case 'change-connection': return this.changeConnection();
      case 'mix-connections': {
        if (!this.idle() || this.step() !== 'start') return;
        const { plan, form, roles } = this.projectPlan();
        const roleConnections = this.mixChoices(plan, form, roles);
        if (!roleConnections) return;
        await this.save({ ...this.record, plan: { ...plan, roleConnections } });
        this.deps.changed();
        return;
      }
      case 'edit-role': return this.editRole(roleIndex);
      case 'role-connect': if (roleIndex !== undefined && this.openRole(roleIndex)) {
        await this.connectForRole(roleIndex, connectionId ? { connectionId, model } : undefined);
      } return;
      case 'role-repair': return this.repairRole(roleIndex);
      case 'role-browse': return this.browseRole(roleIndex, connectionId, model);
      case 'role-apply': {
        if (roleIndex === undefined || !this.openRole(roleIndex)) return;
        const roleKey = FIRST_USE_ROLES[roleIndex];
        if (connectionId && (!model?.trim() || !this.projectPlan().form.connections.some(option => option.id === connectionId))) return;
        return this.applyRole(roleIndex, connectionId ? { roleIndex, roleKey, connectionId, model } : undefined);
      }
      case 'role-cancel': if (this.openRole(roleIndex)) await this.cancelRole(); return;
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
    return this.isCurrent() && this.rosterReady && !this.starting && this.deps.listAgents().length === 0;
  }

  private step(): FirstUsePhase {
    const step = this.record.step ?? 'task';
    return step === 'start' && !this.record.text.trim() ? 'task' : step;
  }

  private connectionId(): string {
    return this.record.plan?.connectionId ?? this.record.connectionId ?? this.deps.defaultConnectionId();
  }

  private connectionChoice(connectionId = this.connectionId()): FirstUseConnectionChoice {
    const saved = this.connectChoice() ?? this.record.plan ?? this.record;
    return { connectionId, ...(saved?.model && saved.connectionId === connectionId ? { model: saved.model } : {}) };
  }

  private connectChoice(): FirstUseConnectionChoice | undefined {
    const target = this.record.connectReturn;
    if (this.step() === 'connect' && target?.kind === 'role') {
      return target.choice ?? this.record.plan?.roleConnections?.find(row => row.roleIndex === target.roleIndex);
    }
  }

  private withDefault(choice: FirstUseConnectionChoice): FirstUseRecord {
    return { ...this.record, connectionId: choice.connectionId, model: choice.model,
      plan: { ...choice, roleConnections: this.record.plan?.roleConnections ?? [] } };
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

  private keyPageConnectionId(): string | undefined {
    if (this.pasteKey?.id === 'unode' || this.repair?.action.kind === 'unode-onboarding') return 'unode';
    const id = this.pasteKey?.id ?? (this.repair?.action.kind === 'set-api-key' ? this.pendingChoice?.connectionId : undefined);
    if (id && this.deps.hasKeyPage?.(id)) return id;
  }

  private selectConnection(choice: FirstUseConnectionChoice): void {
    if (this.pendingChoice?.connectionId !== choice.connectionId) {
      this.pasteKey = undefined;
      this.keySaveFailed = undefined;
      this.installCli = undefined;
      this.repair = undefined;
      this.repairOutside = false;
      this.note = undefined;
    }
    this.pendingChoice = choice;
  }

  async refreshConnectionOptions(): Promise<void> {
    if (!this.idle()) return;
    await this.loadOptions();
    for (const option of this.options) {
      const action = this.startRepairs.get(option.id)?.action.kind;
      if ((option.usable || option.status === 'environment' || option.status === 'saved')
        && action && action !== 'choose-model') this.startRepairs.delete(option.id);
    }
    this.deps.changed();
  }

  async showConnect(): Promise<void> {
    if (this.step() !== 'connect') await this.changeConnection();
    else await this.refreshConnectionOptions();
  }

  private async loadOptions(): Promise<void> {
    const preferred = this.connectChoice()?.connectionId ?? this.record.plan?.connectionId ?? this.record.connectionId
      ?? (this.deps.defaultExplicit() ? this.deps.defaultConnectionId() : undefined);
    const seq = this.checking;
    const current = () => seq === this.checking && this.isCurrent();
    this.optionsChecking++;
    if (this.options.length && this.step() === 'start') this.deps.changed();
    try {
      const options = await boundConnectionCheck(this.deps.connectionOptions(preferred), OPTIONS_CHECK_MS);
      if (current()) this.options = options;
    } catch {
      if (current() && this.step() === 'connect' && !this.pendingChoice) this.error = CHECK_CONNECTIONS_FAILED;
    } finally {
      this.optionsChecking--;
    }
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
    this.keySaveFailed = undefined;
    this.connectionReady = undefined;
  }

  private async changeConnection(target?: FirstUseConnectReturn): Promise<void> {
    if (!this.idle() || this.connectBusy) return;
    const connectReturn = target ?? (this.step() === 'start' ? { kind: 'default' }
      : this.record.connectReturn?.kind === 'task' ? this.record.connectReturn : { kind: 'task' });
    this.resetConnect();
    this.error = undefined;
    await this.save({ ...this.record, step: 'connect', connectReturn });
    await this.loadOptions();
    this.deps.changed();
  }

  async connectForRole(roleIndex: number, draft?: FirstUseConnectionChoice): Promise<void> {
    const roleKey = FIRST_USE_ROLES[roleIndex];
    const target = this.record.connectReturn;
    if (this.step() === 'start' && roleKey) await this.changeConnection(
      target?.kind === 'role' && target.roleIndex === roleIndex ? { ...target, ...(draft ? { choice: draft } : {}) }
        : { kind: 'role', roleIndex, roleKey });
  }

  private openRole(roleIndex?: number): boolean {
    const target = this.record.connectReturn;
    return this.idle() && !this.connectBusy && this.step() === 'start'
      && target?.kind === 'role' && target.roleIndex === roleIndex;
  }

  private async editRole(roleIndex?: number): Promise<void> {
    if (roleIndex === undefined || !this.idle() || this.connectBusy || this.step() !== 'start') return;
    const roleKey = FIRST_USE_ROLES[roleIndex];
    if (!roleKey) return;
    await this.save({ ...this.record, connectReturn: { kind: 'role', roleIndex, roleKey } });
    this.deps.changed();
  }

  private async repairRole(roleIndex?: number): Promise<void> {
    if (roleIndex === undefined || !this.idle() || this.connectBusy || this.step() !== 'start') return;
    const { plan, roles } = this.projectPlan();
    const row = roles[roleIndex];
    if (!row) return;
    if (row.issue === 'model') {
      await this.editRole(roleIndex);
      await this.browseRole(roleIndex, row.connectionId);
      return;
    }
    const target: FirstUseConnectReturn = row.issue !== 'coordinator'
      && this.describeRole(row, plan).usesDefault ? { kind: 'default' }
      : { kind: 'role', roleIndex, roleKey: row.roleKey };
    await this.changeConnection(target);
    if (!this.idle() || this.step() !== 'connect' || this.record.connectReturn !== target || row.issue === 'connection') return;
    const choice = { connectionId: row.connectionId, model: row.model };
    const repair = this.startRepairs.get(row.connectionId);
    if (repair) {
      this.selectConnection(choice);
      this.repair = repair;
      this.deps.changed();
    } else {
      await this.connect(async () => choice, undefined, true);
    }
  }

  private async browseRole(roleIndex?: number, connectionId?: string, model?: string): Promise<void> {
    if (!this.openRole(roleIndex)) return;
    const target = this.record.connectReturn;
    const { plan, form } = this.projectPlan();
    const id = connectionId || plan.connectionId;
    if (target?.kind !== 'role' || !form.connections.some(option => option.id === id)) return;
    this.connectBusy = true;
    this.deps.changed();
    try {
      const picked = await (this.deps.browseRoleModel ?? this.deps.chooseModel)(id);
      if (this.idle() && this.step() === 'start' && this.record.connectReturn === target) {
        const choice = picked || connectionId ? { connectionId: id, model: picked ?? model } : undefined;
        await this.save({ ...this.record, connectReturn: { ...target, choice } });
      }
    } catch {
      if (this.isCurrent()) this.error = 'We couldn’t open the model choices. You can enter a model.';
    } finally {
      this.connectBusy = false;
      this.deps.changed();
    }
  }

  private editorModel(roleIndex: number, connectionId: string, plan: TeamConnectionPlan, form: TeamConnectionForm): string {
    const id = connectionId || plan.connectionId;
    if (connectionId) {
      const remembered = this.record.modelPreferences?.slice().reverse().find(item => item.roleIndex === roleIndex && item.connectionId === id);
      const catalog = this.deps.connectionFacts(id)?.catalogModels;
      if (remembered?.model && (!remembered.wasCatalogModel || catalog?.includes(remembered.model))) return remembered.model;
    }
    return teamRoleModel(connectionId ? { roleIndex, roleKey: FIRST_USE_ROLES[roleIndex], connectionId } : undefined,
      plan.connectionId, plan.model, form.connections.find(option => option.id === id)?.models[roleIndex] ?? '');
  }

  private mixChoices(plan: TeamConnectionPlan, form: TeamConnectionForm, roles: readonly FirstUseRole[]): TeamRoleConnectionChoice[] | undefined {
    if (this.starting || this.connectBusy || this.optionsChecking || this.record.connectReturn?.kind === 'role') return;
    const choices = [...(plan.roleConnections ?? [])];
    const open = roles.filter(row => row.roleKey !== 'solo' && !choices.some(choice => choice.roleIndex === row.roleIndex));
    if (!open.length) return;
    const ready = this.options.flatMap(option => {
      if (!option.usable && option.status !== 'saved' && option.status !== 'environment') return [];
      const connection = form.connections.find(item => item.id === option.id);
      if (!connection || (!connection.models.some(Boolean) && !(option.id === plan.connectionId && plan.model))) return [];
      const facts = this.deps.connectionFacts(option.id);
      return facts && !facts.needsTrust && (!facts.cli || option.usable) && !this.startRepairs.has(option.id)
        ? [{ connection, coordinator: facts.coordinator }] : [];
    });
    if (ready.length < 2) return;
    let cursor = Math.max(0, ready.findIndex(({ connection }) => connection.id === plan.connectionId));
    let generalist: FirstUseConnectionChoice | undefined = roles.find(row => row.roleKey === 'generalist');
    let fallback: TeamRoleConnectionChoice | undefined;
    let changed = false;
    for (const row of open) {
      const rotated = [...ready.slice(cursor), ...ready.slice(0, cursor)];
      const candidates = rotated.flatMap(({ connection, coordinator }) => {
        if (row.roleKey === 'pm' && !coordinator) return [];
        const choice = { roleIndex: row.roleIndex, roleKey: row.roleKey, connectionId: connection.id };
        const model = teamRoleModel(choice, plan.connectionId, plan.model, connection.models[row.roleIndex]);
        return model ? [{ ...choice, model }] : [];
      });
      fallback ??= candidates.find(choice => choice.connectionId !== row.connectionId);
      const pick = (row.roleKey === 'reviewer' && generalist
        ? candidates.find(choice => choice.connectionId !== generalist?.connectionId && choice.model !== generalist?.model)
        : undefined) ?? candidates[0];
      if (!pick) continue;
      choices.push(pick);
      changed ||= pick.connectionId !== row.connectionId;
      if (row.roleKey === 'generalist') generalist = pick;
      cursor = (ready.findIndex(({ connection }) => connection.id === pick.connectionId) + 1) % ready.length;
    }
    if (!changed && !fallback) return;
    if (!changed && fallback) {
      const roleIndex = fallback.roleIndex;
      choices[choices.findIndex(choice => choice.roleIndex === roleIndex)] = fallback;
    }
    return choices.sort((a, b) => a.roleIndex - b.roleIndex);
  }

  private describeRole(row: FirstUseRole, plan: TeamConnectionPlan): FirstUseRole {
    const option = this.options.find(item => item.id === row.connectionId);
    const failure = this.startRepairs.get(row.connectionId)?.action.kind;
    const connectionLabel = this.deps.connectionLabel(row.connectionId);
    const usesDefault = !plan.roleConnections?.some(item => item.roleIndex === row.roleIndex);
    const detail = { ...row, connectionLabel, usesDefault };
    if (row.issue === 'trust') return { ...detail, repair: 'trust', problem: `Trust this folder to start ${connectionLabel}.` };
    if (row.issue === 'model') return { ...detail, repair: 'model',
      problem: `Choose an available model for ${row.label}.`, problemSummary: 'Choose an available model.' };
    if (row.issue === 'coordinator') return { ...detail, repair: 'connection',
      problem: 'Choose a connection that lets the Project Manager assign work.', problemSummary: 'Needs a connection.' };
    if (row.issue === 'connection' && usesDefault) {
      return { ...detail, repair: 'connection', problem: 'Choose a default connection to continue.', problemSummary: 'Needs a connection.' };
    }
    const needsKey = failure === 'set-api-key' || failure === 'unode-onboarding'
      || (option && !option.installCommand && !option.status && !option.usable);
    const cliMissing = option?.installCommand && option.status !== 'found' && !option.usable;
    if (row.issue || failure || needsKey || cliMissing) {
      const requirement = needsKey ? 'an API key' : 'a connection';
      return { ...detail, repair: 'connection', problemSummary: `Needs ${requirement}.`, problem: row.roleKey === 'solo' && usesDefault
        ? 'Solo uses the default connection. Fix it to start with one agent.'
        : `${row.label} needs ${requirement}.` };
    }
    return { ...detail, unchecked: !!option?.installCommand && !option.usable };
  }

  async applyRole(roleIndex: number, choice?: TeamRoleConnectionChoice): Promise<void> {
    if (!this.idle() || this.step() !== 'start' || !FIRST_USE_ROLES[roleIndex]) return;
    const row = choice && parseFirstUseRole(choice);
    if (choice && row?.roleIndex !== roleIndex) return;
    const plan = this.projectPlan().plan;
    const roleConnections = (plan.roleConnections ?? []).filter(item => item.roleIndex !== roleIndex);
    if (row) roleConnections.push(row);
    const preferences = this.record.modelPreferences ?? [];
    const modelPreferences = row?.model ? [...preferences.filter(item => item.roleIndex !== roleIndex || item.connectionId !== row.connectionId),
      { ...row, ...(this.deps.connectionFacts(row.connectionId)?.catalogModels?.includes(row.model) ? { wasCatalogModel: true as const } : {}) }]
      .slice(-FIRST_USE_MODEL_PREFERENCES_LIMIT) : preferences;
    await this.save({ ...this.record, plan: { ...plan, roleConnections: roleConnections.sort((a, b) => a.roleIndex - b.roleIndex) },
      modelPreferences, connectReturn: undefined });
    this.error = undefined;
    this.deps.changed();
  }

  async cancelRole(): Promise<void> {
    if (!this.idle() || this.step() !== 'start' || this.record.connectReturn?.kind !== 'role') return;
    await this.save({ ...this.record, connectReturn: undefined });
    this.deps.changed();
  }

  private async showOverview(chooseAgain: boolean): Promise<void> {
    const revision = this.record.revision;
    const current = () => this.idle() && this.record.revision === revision && this.record.taskKind === 'project';
    await this.deps.overview?.show(revision, current, chooseAgain);
  }

  private async selectTask(text = this.record.text, taskKind: NonNullable<FirstUseRecord['taskKind']> = 'own', showOverview = false): Promise<void> {
    if (!this.idle() || this.step() !== 'task' || this.connectBusy) return;
    const goal = text.slice(0, FIRST_USE_TEXT_LIMIT);
    if (!goal.trim()) return;
    const revision = goal === this.record.text ? this.record.revision : this.record.revision + 1;
    this.error = undefined;
    this.connectionReady = undefined;
    const seq = ++this.checking;
    this.connectBusy = true;
    const current = () => seq === this.checking && this.idle() && this.step() === 'task' && this.record.revision === revision;
    try {
      const ownTask = taskKind === 'own' ? undefined : this.record.taskKind === 'own' && this.record.text.trim()
        ? this.record.text : this.record.ownTask;
      await this.save({ ...this.record, text: goal, revision, taskKind, ownTask, connectReturn: { kind: 'task', resume: true } });
      if (showOverview && current()) void this.showOverview(false);
      this.deps.changed();
      const chosen = this.record.plan?.connectionId ?? this.record.connectionId
        ?? (this.deps.defaultExplicit() ? this.deps.defaultConnectionId() : undefined);
      const options = await boundConnectionCheck(this.deps.connectionOptions(chosen), OPTIONS_CHECK_MS);
      if (!current()) return;
      this.options = options;
      const keyed = options.filter(option => option.status === 'saved' || option.status === 'environment');
      const ids = chosen ? [chosen] : [...new Set(['unode', 'roam', 'openrouter', ...keyed.map(option => option.id)])]
        .filter(id => keyed.some(option => option.id === id));
      for (const id of ids) {
        const choice = this.connectionChoice(id);
        const facts = this.deps.connectionFacts(id);
        const overrides = this.record.plan?.roleConnections;
        const check = chosen && (facts?.cli || overrides?.some(row => row.roleKey === 'solo')
          || overrides?.length === FIRST_USE_ROLES.length - 1)
          ? { ready: true as const } : await this.checkChoice(choice, true);
        if (!current()) return;
        if (check.ready) {
          await this.save({ ...this.withDefault(choice), step: 'start', connectReturn: undefined });
          return;
        }
        if (chosen) {
          this.selectConnection(choice);
          this.repair = check.repair;
        }
      }
      await this.save({ ...this.record, step: 'connect', connectReturn: { kind: 'task', resume: true } });
    } catch {
      if (current()) this.error = CHECK_CONNECTIONS_FAILED;
    } finally {
      if (seq === this.checking) {
        this.connectBusy = false;
        this.deps.changed();
      }
    }
  }

  private checkChoice(choice: FirstUseConnectionChoice, localOnly = false, start = false): Promise<FirstUseReadiness> {
    return boundConnectionCheck(
      this.deps.readiness({ ...choice, implicitDefault: false, localOnly, cliCheck: start ? 'start' : 'connect' }),
      READINESS_CHECK_MS,
    );
  }

  private async connect(
    pick: () => Promise<FirstUseConnectionChoice | undefined>,
    repairAction?: FirstUseRepairAction,
    checkAgain = false,
    reuseCliCheck = false,
  ): Promise<void> {
    if (!this.idle() || this.step() !== 'connect') return;
    const seq = ++this.checking;
    const current = () => seq === this.checking && this.idle() && this.step() === 'connect';
    this.connectBusy = true;
    this.error = undefined;
    this.keySaveFailed = undefined;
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
      let result = await this.checkChoice(choice, reuseCliCheck);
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
            try {
              const outcome = await this.deps.runRepair(action);
              if (!current() || outcome !== 'done') return;
            } catch {
              if (current()) this.keySaveFailed = { id: choice.connectionId, retryRepair: true };
              return;
            }
          }
          result = await this.checkChoice(choice);
          if (!current()) return;
        }
      }
      if (result.ready) {
        this.startRepairs.delete(choice.connectionId);
        this.connectionReady = this.deps.connectionLabel(choice.connectionId) ?? choice.connectionId;
        this.note = result.note;
        this.repair = undefined;
        this.pendingChoice = undefined;
        this.installCli = undefined;
        this.pasteKey = undefined;
        const target = this.record.connectReturn;
        if (target?.kind === 'role') {
          await this.save({ ...this.record, step: 'start', connectReturn: { ...target, choice } });
        } else {
          const step = target?.kind === 'default' || target?.resume ? 'start' : 'task';
          await this.save({ ...this.withDefault(choice), step, connectReturn: undefined });
        }
        await this.loadOptions();
      } else if (!result.ready) {
        this.repair = result.repair;
        if (result.repair.action.kind !== 'choose-cli') this.installCli = undefined;
      }
    } catch (error) {
      if (current()) this.error = this.pendingChoice
        ? CONNECTION_CHECK_FAILED
        : 'We couldn’t check your connection. Your task is saved.';
      this.deps.log?.(`[first-use] connection check failed: ${describe(error)}`);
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

  private projectPlan() {
    const plan: TeamConnectionPlan = { ...this.connectionChoice(), roleConnections: this.record.plan?.roleConnections ?? [] };
    const form = this.deps.teamForm(plan);
    const factsByConnection = new Map<string, ReturnType<FirstUseControllerDeps['connectionFacts']>>();
    const rows = form.roles.map(({ roleKey, label }, roleIndex): FirstUseRole => {
      const choice = plan.roleConnections?.find(row => row.roleIndex === roleIndex);
      const connectionId = choice?.connectionId ?? plan.connectionId;
      const connection = form.connections.find(option => option.id === connectionId);
      if (!factsByConnection.has(connectionId)) {
        factsByConnection.set(connectionId, this.deps.connectionFacts(connectionId));
      }
      const facts = factsByConnection.get(connectionId);
      const model = teamRoleModel(choice, plan.connectionId, plan.model, connection?.models[roleIndex] ?? '');
      const issue = !connection || !facts ? 'connection' : !model ? 'model' : facts.needsTrust ? 'trust'
        : roleKey === 'pm' && !facts.coordinator ? 'coordinator' : undefined;
      return { roleIndex, roleKey, label, connectionId, model, issue };
    });
    const signature = JSON.stringify([this.record.revision, plan, rows,
      rows.map(row => factsByConnection.get(row.connectionId)?.revision)]);
    return { plan, form, roles: rows, signature };
  }

  /**
   * A start button. The one action that creates the agents and sends the goal. A second click while a start runs, or a
   * click for an offer that has expired, cannot start the task.
   */
  private async start(kind: FirstUseStartKind, offerId: string | undefined): Promise<void> {
    if (!this.idle() || this.connectBusy || this.record.step !== 'start' || !this.record.text.trim()
      || this.record.connectReturn?.kind === 'role') {
      this.deps.changed();
      return;
    }
    const offer = this.projectPlan();
    if (offerId !== this.startOfferId(offer.signature)) {
      this.error = 'Your choices changed. Review the plan and start again.';
      this.deps.changed();
      return;
    }
    this.startOffer = undefined;
    this.starting = this.runStart(kind, offer).finally(async () => {
      this.starting = undefined;
      this.startOffer = undefined;
      if (this.deps.listAgents().length > 0 && this.record.text.trim() && !this.record.handover) {
        await this.rosterChanged();
      } else {
        this.deps.changed();
      }
    });
    this.deps.changed();
    return this.starting;
  }

  private startOfferId(signature: string): string {
    if (this.startOffer?.signature !== signature) this.startOffer = { id: this.deps.newId(), signature };
    return this.startOffer.id;
  }

  private async runStart(kind: FirstUseStartKind, offer: ReturnType<FirstUseController['projectPlan']>): Promise<void> {
    if (this.deps.folderless) {
      this.error = 'Open a project folder first. The window reloads, so copy your task before you open it.';
      return;
    }
    const current = () => this.isCurrent() && this.deps.listAgents().length === 0 && this.projectPlan().signature === offer.signature;
    const changed = () => { this.error = 'Your choices changed. Review the plan and start again.'; };
    const { plan, form, roles } = offer;
    const solo = roles[roles.length - 1];
    const crew = roles.slice(0, -1);
    const active = kind === 'team' ? crew : [solo];
    const invalid = active.find(row => row.issue);
    if (invalid) {
      this.error = this.describeRole(invalid, plan).problem;
      return;
    }
    const soloChoice = { connectionId: solo.connectionId, model: solo.model };
    const distinct = new Map<string, FirstUseRole>();
    for (const row of active) if (!distinct.has(row.connectionId)) distinct.set(row.connectionId, row);
    const check = async (row: FirstUseRole) => {
      const explicitlyChosen = plan.roleConnections?.some(choice => choice.connectionId === row.connectionId)
        || !!(this.record.connectionId || this.record.plan || this.deps.defaultExplicit());
      const result = await this.checkChoice({ connectionId: row.connectionId, model: row.model }, true, explicitlyChosen);
      if (current()) {
        if (result.ready) this.startRepairs.delete(row.connectionId);
        else this.startRepairs.set(row.connectionId, result.repair);
      }
      return result.ready;
    };
    // The team starts with a Solo that still needs a key or a sign-in. Without a connection or model there is no Solo to create.
    const includeSolo = kind === 'team' && solo.issue !== 'connection' && solo.issue !== 'model';
    this.startChecking = true;
    this.error = undefined;
    try {
      for (const row of distinct.values()) {
        const ready = await check(row);
        if (!current()) { changed(); return; }
        if (!ready) return;
      }
      if (includeSolo && !solo.issue && !distinct.has(solo.connectionId)) await check(solo).catch(() => undefined);
    } catch {
      this.error = 'We couldn’t check your connections. Your task is saved.';
      return;
    } finally {
      this.startChecking = false;
    }
    if (!current()) { changed(); return; }
    let parsed: TeamConnectionPlan;
    try {
      if (kind === 'solo') {
        parsed = soloChoice;
      } else {
        const teamPlan = includeSolo ? plan
          : { ...plan, roleConnections: plan.roleConnections?.filter(row => row.roleIndex !== solo.roleIndex) };
        const teamForm = includeSolo ? form : { ...form, roles: form.roles.slice(0, -1) };
        parsed = parseTeamConnectionPlan(teamPlan, teamForm, true);
      }
    } catch {
      this.error = 'Review the connections and models, then start again.';
      return;
    }
    const startId = this.deps.newId();
    const start: FirstUseStart = {
      startId, kind, phase: 'creating', connectionId: parsed.connectionId, textRevision: this.record.revision,
      startedAt: this.deps.now().toISOString(), ...(parsed.model ? { model: parsed.model } : {}), plan: parsed,
    };
    this.error = undefined;
    const before = this.record;
    // Written before anything is created, so a reload mid-creation finds the start and never repeats it silently. A
    // start that could not be written durably creates and sends nothing.
    try {
      await this.persist({ ...this.record, start });
    } catch (error) {
      this.setRecord(before);
      this.error = 'We couldn’t save the start. Your task is still here.';
      this.deps.log?.(`[first-use] start ${startId} was not saved, so nothing was created: ${describe(error)}`);
      return;
    }
    this.deps.changed();
    let receiver: string | undefined;
    let failure: string | undefined;
    try {
      if (current()) receiver = kind === 'team' ? await this.deps.createTeam(parsed, current, includeSolo) : await this.deps.createSolo(soloChoice, current);
      else changed();
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (!this.isCurrent()) return;
    if (!receiver) {
      const { start: _ended, ...rest } = this.record;
      await this.save(rest);
      this.error ??= 'We couldn’t start your task. Your task is saved.';
      this.deps.log?.(`[first-use] start ${startId} returned no receiver: ${failure ?? this.error}`);
      return;
    }
    const sending: FirstUseStart = {
      ...start, phase: 'sending', receiverAgentId: receiver, requestId: firstUseRequestId(startId), readyStripEligible: true,
    };
    let admitted: true | string;
    try {
      // Save the identity and strip eligibility together so recovery can show the strip if admission succeeds.
      await this.persist({ ...this.record, start: sending });
      admitted = this.isCurrent() ? this.deps.admit(receiver, before.text, sending.requestId!) : 'Your workspace changed.';
    } catch (error) {
      admitted = 'Your task is saved as a draft.';
      this.deps.log?.(`[first-use] start ${startId} could not finish admission: ${describe(error)}`);
    }
    if (!this.isCurrent()) return;
    if (admitted !== true && this.deps.admitted(receiver, sending.requestId!)) admitted = true;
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
    this.deps.log?.(`[first-use] start ${startId}: ${kind} started on ${active[0].connectionId}; the task was admitted to ${receiver}.`);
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
    if (!this.isCurrent()) return;
    if (this.deps.folderless) {
      this.setRecord(next);
      return;
    }
    try {
      await this.persist(next);
    } catch (error) {
      this.error = 'We couldn’t save your task. It stays here until the window closes.';
      this.deps.log?.(`[first-use] the record could not be saved: ${describe(error)}`);
    }
  }

  private setRecord(next: FirstUseRecord): void {
    this.deps.overview?.view(next.taskKind === 'project' ? next.revision : undefined);
    const previous = this.record;
    if (previous.step !== next.step || previous.revision !== next.revision || previous.plan !== next.plan
      || previous.connectionId !== next.connectionId || previous.model !== next.model
      || (next.step === 'start' && previous.connectReturn !== next.connectReturn)) this.startOffer = undefined;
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

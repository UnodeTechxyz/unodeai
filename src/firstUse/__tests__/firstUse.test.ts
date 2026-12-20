import { describe, expect, it, vi } from 'vitest';
import { FirstUseController, type FirstUseControllerDeps } from '../FirstUseController';
import {
  FIRST_USE_RECORD_KEY, parseFirstUseRecord, recoverFirstUseStart, type FirstUseRecord,
} from '../firstUseRecord';
import {
  ClaudeCliCheckError, firstUseReadiness, hasInheritedCredential, parseClaudeAuthStatus, type FirstUseReadinessProbes,
} from '../firstUseReadiness';
import { classifyInstall, isReturningUser, revealDecision } from '../installCohort';
import { returningTeamChoice } from '../returningTeam';
import { CodexPreflightError } from '../../backend/CodexCliPreflight';
import { CliProbeTimeoutError } from '../../backend/CodexCliProbe';
import { BUILTIN_CONNECTION_REGISTRY, connectionProfile } from '../../routes/ConnectionRegistry';
import type { ConnectionProfile } from '../../routes/RouteContracts';
import type { TeamRoleConnectionChoice } from '../../roles/TeamConnectionPlan';
import { createReadinessService } from '../readinessService';
import { FIRST_USE_ROLES } from '../firstUseRecord';
import { FIRST_USE_SUGGESTIONS } from '../FirstUseController';

/*
 * v0.9.106 (first use, design §3.2–§3.8): the first goal's record, its connection check, the install cohort and the
 * returning team, and the controller that ties them together. The controller runs here with every VS Code effect stood
 * in; ActivatedFirstUse.flows.test.ts runs the same class through activate().
 */

function memento(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: <T>(key: string) => (values.has(key) ? structuredClone(values.get(key)) as T : undefined),
    update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, structuredClone(value)); },
  };
}

type Agent = { id: string; role: string };

type HistoryRow = { text: string; requestId?: string };

function harness(options: { state?: ReturnType<typeof memento>; agents?: Agent[]; ready?: boolean; history?: Map<string, HistoryRow[]> } = {}) {
  const state = options.state ?? memento();
  const agents: Agent[] = options.agents ?? [];
  const admittedGoals: Array<{ agentId: string; text: string; requestId: string }> = [];
  // The receiver's conversation as the Chat keeps it: an admitted start's message carries its request identity.
  const history = options.history ?? new Map<string, HistoryRow[]>();
  let created = 0;
  let release: (() => void) | undefined;
  const deps: FirstUseControllerDeps = {
    state,
    isCurrent: () => true,
    listAgents: () => agents,
    defaultConnectionId: () => 'unode',
    defaultExplicit: () => false,
    connectionLabel: (id) => connectionProfile(id, BUILTIN_CONNECTION_REGISTRY)?.presentation.displayName,
    teamForm: (plan) => ({
      initial: plan,
      roles: FIRST_USE_ROLES.map(roleKey => ({ roleKey, label: roleKey === 'solo' ? 'Solo' : roleKey })),
      connections: ['unode', 'roam', 'openai', 'claude-cli', 'custom:abc'].map(id => ({
        id, label: id, models: ['pm-model', 'developer-model', 'review-model', 'solo-model'],
      })),
    }),
    connectionFacts: (id) => ['unode', 'roam', 'openai', 'claude-cli', 'custom:abc'].includes(id)
      ? { revision: '1', coordinator: true, cli: id === 'claude-cli' } : undefined,
    readiness: vi.fn(async () => (options.ready === false
      ? { ready: false as const, repair: { title: 'Unode needs an API key', detail: 'd', action: { kind: 'set-api-key' as const, label: 'Set the API key', secretName: 'UNODE_API_KEY' } } }
      : { ready: true as const })),
    connectionOptions: async () => ['unode', 'openai', 'claude-cli'].map(id => ({ id, label: id })),
    openProviderPage: vi.fn(async () => {}),
    chooseConnection: vi.fn(async () => 'openai'),
    chooseModel: vi.fn(async () => undefined),
    runRepair: vi.fn(async () => 'done' as const),
    createTeam: vi.fn(async () => {
      created++;
      await new Promise<void>((resolve) => { release = resolve; });
      agents.push({ id: 'pm', role: 'pm' }, { id: 'generalist', role: 'custom' }, { id: 'reviewer', role: 'reviewer' }, { id: 'solo', role: 'solo' });
      return 'pm';
    }),
    createSolo: vi.fn(async () => { created++; agents.push({ id: 'solo', role: 'solo' }); return 'solo'; }),
    admit: vi.fn((agentId: string, text: string, requestId: string) => {
      admittedGoals.push({ agentId, text, requestId });
      history.set(agentId, [...(history.get(agentId) ?? []), { text: text.trim(), requestId }]);
      return true as const;
    }),
    admitted: (agentId, requestId) => (history.get(agentId) ?? []).some((message) => message.requestId === requestId),
    selectAgent: vi.fn(),
    insertIntoComposer: vi.fn(),
    openCustomTeam: vi.fn(async () => {}),
    returningOffer: vi.fn(async () => undefined),
    loadReturningTeam: vi.fn(async () => {}),
    openOtherSavedTeams: vi.fn(async () => {}),
    handoverContainer: () => 'sidebar',
    changed: vi.fn(),
    newId: (() => { let n = 0; return () => `start-${++n}`; })(),
    now: () => new Date(),
  };
  const controller = new FirstUseController(deps);
  return { controller, deps, state, agents, admittedGoals, history, created: () => created, release: () => release?.() };
}

const stored = (state: ReturnType<typeof memento>) => parseFirstUseRecord(state.get(FIRST_USE_RECORD_KEY));
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('the first goal record', () => {
  it('reads only well-formed parts of a stored record', () => {
    expect(parseFirstUseRecord(undefined)).toEqual({ text: '', revision: 0 });
    expect(parseFirstUseRecord({ text: 'goal', revision: 3, step: 'task', sidebarOffered: true }))
      .toEqual({ text: 'goal', revision: 3, step: 'task', taskKind: 'own' });
    expect(parseFirstUseRecord({ text: 'goal', revision: 3, step: 'connect', sidebarOffered: false }))
      .toEqual({ text: 'goal', revision: 3, step: 'connect', taskKind: 'own' });
    expect(parseFirstUseRecord({ text: 'goal', revision: 3, connectionId: 'openai', start: { startId: 'x' } }))
      .toEqual({ text: 'goal', revision: 3, connectionId: 'openai', taskKind: 'own' });
  });

  it('a reload never resends: admitted means accepted; a receiver without the request takes the goal into its box; no receiver keeps the draft', () => {
    const base: FirstUseRecord = { text: 'Ship it', revision: 4,
      start: { startId: 's', kind: 'team', phase: 'sending', connectionId: 'unode', textRevision: 4, startedAt: '2026-11-17T00:00:00.000Z', receiverAgentId: 'pm' } };
    const accepted = recoverFirstUseStart(base, { agentExists: () => true, admitted: () => true });
    expect(accepted.start?.phase).toBe('accepted');
    expect(accepted.text).toBe('');
    const acceptedNew = recoverFirstUseStart({ ...base, step: 'start' }, { agentExists: () => true, admitted: () => true });
    expect(acceptedNew).toMatchObject({ text: '', start: { phase: 'accepted' } });
    expect(acceptedNew.step).toBeUndefined();
    const resume = recoverFirstUseStart(base, { agentExists: () => true, admitted: () => false });
    expect(resume.start).toBeUndefined();
    expect(resume.handover).toEqual({ agentId: 'pm', revision: 4 });
    expect(resume.text).toBe('Ship it');
    const draft = recoverFirstUseStart({ ...base, start: { ...base.start!, phase: 'creating' } }, { agentExists: () => false, admitted: () => false });
    expect(draft).toEqual({ text: 'Ship it', revision: 4 });
  });
});

describe('firstUseReadiness: the chosen connection, checked before any agent exists', () => {
  const probes = (overrides: Partial<FirstUseReadinessProbes> = {}): FirstUseReadinessProbes => ({
    profile: (id) => connectionProfile(id, BUILTIN_CONNECTION_REGISTRY),
    keySource: async () => undefined,
    codexPreflight: async () => {},
    claudeCheck: async () => ({ loggedIn: true, loginCommand: 'claude auth login' }),
    detectedClis: () => [],
    ...overrides,
  });

  it('an API-key connection without its key: the secure key input, or a detected CLI when nobody chose a connection', async () => {
    const explicit = await firstUseReadiness({ connectionId: 'openai', implicitDefault: false }, probes({ detectedClis: () => ['claude-cli'] }));
    expect(explicit).toMatchObject({ ready: false, repair: { action: { kind: 'set-api-key', secretName: 'OPENAI_API_KEY' } } });
    const implicit = await firstUseReadiness({ connectionId: 'unode', implicitDefault: true }, probes({ detectedClis: () => ['claude-cli'] }));
    expect(implicit).toMatchObject({ ready: false, repair: { action: { kind: 'use-connection', connectionId: 'claude-cli' } } });
    const configured = await firstUseReadiness({ connectionId: 'unode', implicitDefault: true }, probes({ keySource: async () => 'saved' }));
    expect(configured).toEqual({ ready: true, note: 'API key saved.' });
  });

  it('v0.9.115 A1a: Unode without its key offers the four guided steps, even when a CLI was found, if the person chose Unode', async () => {
    const explicit = await firstUseReadiness({ connectionId: 'unode', implicitDefault: false }, probes({ detectedClis: () => ['claude-cli'] }));
    expect(explicit).toMatchObject({ ready: false, repair: {
      title: 'Unode needs an API key',
      steps: ['Create a Unode account, or sign in.', 'Create a key.', 'Top up your account: API use needs account funds.', 'Paste the key here.'],
      action: { kind: 'unode-onboarding', label: 'Get a Unode key', secretName: 'UNODE_API_KEY' },
    } });
    // Nobody chose Unode and nothing else is set up: the same guided steps.
    const nothing = await firstUseReadiness({ connectionId: 'unode', implicitDefault: true }, probes({ configuredKeyConnections: async () => [] }));
    expect(nothing).toMatchObject({ ready: false, repair: { action: { kind: 'unode-onboarding' } } });
  });

  it('v0.9.115 A1a: a connection that already has a key comes before getting a Unode key, only when nobody chose Unode', async () => {
    const withOpenAi = probes({ configuredKeyConnections: async () => ['unode', 'openai'] });
    const implicit = await firstUseReadiness({ connectionId: 'unode', implicitDefault: true }, withOpenAi);
    expect(implicit).toMatchObject({ ready: false, repair: {
      title: 'Choose how UnodeAi reaches a model',
      action: { kind: 'use-connection', connectionId: 'openai' },
    } });
    expect((implicit as { repair: { action: { label: string } } }).repair.action.label).toMatch(/^Use /);
    // The person chose Unode: their choice stands.
    const explicit = await firstUseReadiness({ connectionId: 'unode', implicitDefault: false }, withOpenAi);
    expect(explicit).toMatchObject({ ready: false, repair: { action: { kind: 'unode-onboarding' } } });
    // A detected CLI still comes first when nobody chose.
    const cli = await firstUseReadiness({ connectionId: 'unode', implicitDefault: true },
      probes({ detectedClis: () => ['codex-cli'], configuredKeyConnections: async () => ['openai'] }));
    expect(cli).toMatchObject({ ready: false, repair: { action: { kind: 'use-connection', connectionId: 'codex-cli' } } });
    // An unavailable connection with a key is not offered.
    const unavailable = probes({
      configuredKeyConnections: async () => ['openai'],
      profile: (id) => {
        const profile = connectionProfile(id, BUILTIN_CONNECTION_REGISTRY);
        return id === 'openai' && profile ? { ...profile, availability: 'coming-soon' } as ConnectionProfile : profile;
      },
    });
    expect(await firstUseReadiness({ connectionId: 'unode', implicitDefault: true }, unavailable))
      .toMatchObject({ ready: false, repair: { action: { kind: 'unode-onboarding' } } });
  });

  it('a custom gateway needs its chosen model', async () => {
    const custom = { ...connectionProfile('openai', BUILTIN_CONNECTION_REGISTRY)!, id: 'custom:abc' } as ConnectionProfile;
    const p = probes({ profile: () => custom, keySource: async () => 'saved' });
    expect(await firstUseReadiness({ connectionId: 'custom:abc', implicitDefault: false }, p))
      .toMatchObject({ ready: false, repair: { action: { kind: 'choose-model' } } });
    expect(await firstUseReadiness({ connectionId: 'custom:abc', model: 'm-1', implicitDefault: false }, p)).toMatchObject({ ready: true });
  });

  it('repairs a named gateway whose key reference was removed before Start', async () => {
    const custom = { ...connectionProfile('openai', BUILTIN_CONNECTION_REGISTRY)!, id: 'custom:abc',
      apiKeySecretName: undefined } as ConnectionProfile;
    expect(await firstUseReadiness({ connectionId: custom.id, model: 'm-1', implicitDefault: false },
      probes({ profile: () => custom }))).toMatchObject({ ready: false, repair: { action: { kind: 'open-providers' } } });
  });

  it('identifies an environment-only API key in the readiness note', async () => {
    expect(await firstUseReadiness({ connectionId: 'unode', implicitDefault: false }, probes({ keySource: async () => 'environment' })))
      .toEqual({ ready: true, note: 'Using the key from your environment.' });
  });

  it('the Codex CLI: each preflight failure names its own repair; a login is typed into a terminal, never run', async () => {
    const failing = (kind: 'not-configured' | 'version' | 'login') => probes({ codexPreflight: async () => { throw new CodexPreflightError(kind, `${kind} message`); } });
    expect(await firstUseReadiness({ connectionId: 'codex-cli', implicitDefault: false }, failing('not-configured')))
      .toMatchObject({ ready: false, repair: { action: { kind: 'choose-cli', cli: 'codex-cli' } } });
    expect(await firstUseReadiness({ connectionId: 'codex-cli', implicitDefault: false }, failing('version')))
      .toMatchObject({ ready: false, repair: { detail: 'version message', action: { kind: 'choose-cli' } } });
    const login = await firstUseReadiness({ connectionId: 'codex-cli', implicitDefault: false }, failing('login'));
    expect(login).toMatchObject({ ready: false, repair: { action: { kind: 'cli-login', command: 'codex login' } } });
    expect(login.ready === false && login.repair.detail).toContain('does not sign you in');
    expect(login.ready === false && login.repair.steps?.length).toBe(3);
  });

  it('the Claude CLI: not found, signed out, or a sign-in confirmed only by the first task', async () => {
    expect(await firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false },
      probes({ claudeCheck: async () => { throw new ClaudeCliCheckError('not-found', 'no claude'); } })))
      .toMatchObject({ ready: false, repair: { action: { kind: 'choose-cli', cli: 'claude-cli' } } });
    expect(await firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false },
      probes({ claudeCheck: async () => ({ loggedIn: false, loginCommand: 'claude auth login' }) })))
      .toMatchObject({ ready: false, repair: { action: { kind: 'cli-login', command: 'claude auth login' } } });
    expect(await firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false },
      probes({ claudeCheck: async () => ({ loggedIn: undefined, loginCommand: 'claude auth login' }) })))
      .toEqual({ ready: true, note: 'Your Claude sign-in is confirmed when the first task starts.' });
  });

  // v0.9.106 retest 3, T2: a ready CLI check carries the version the CLI reported, for the setup guide to show.
  it('a ready CLI check carries the reported version, and none when the CLI reported none', async () => {
    const claude = (loggedIn: boolean | undefined, inheritedCredential?: true) => firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false },
      probes({ claudeCheck: async () => ({ loggedIn, loginCommand: 'claude auth login', version: '2.1.326', ...(inheritedCredential ? { inheritedCredential } : {}) }) }));
    expect(await claude(true)).toEqual({ ready: true, version: '2.1.326' });
    expect(await claude(undefined)).toEqual({ ready: true, version: '2.1.326', note: 'Your Claude sign-in is confirmed when the first task starts.' });
    expect(await claude(undefined, true)).toMatchObject({ ready: true, version: '2.1.326' });
    expect(await claude(false)).toMatchObject({ ready: false });
    expect(await firstUseReadiness({ connectionId: 'codex-cli', implicitDefault: false }, probes({ codexPreflight: async () => '0.169.0' })))
      .toEqual({ ready: true, version: '0.169.0' });
    expect(await firstUseReadiness({ connectionId: 'codex-cli', implicitDefault: false }, probes())).toEqual({ ready: true });
  });

  it('an inherited credential variable makes the Claude CLI ready, confirmed by the first task; presence only', async () => {
    expect(await firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false },
      probes({ claudeCheck: async () => ({ loggedIn: undefined, inheritedCredential: true, loginCommand: 'claude auth login' }) })))
      .toEqual({ ready: true, note: 'The Claude CLI uses the credential set in your environment; it is confirmed when the first task starts.' });
    const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
    expect(hasInheritedCredential({ anthropic_api_key: 'x' }, keys)).toBe(true);
    expect(hasInheritedCredential({ ANTHROPIC_API_KEY: '  ' }, keys)).toBe(false);
    expect(hasInheritedCredential({ OPENAI_API_KEY: 'x' }, keys)).toBe(false);
  });

  it('reads only the loggedIn answer of claude auth status', () => {
    expect(parseClaudeAuthStatus('{"loggedIn":true,"email":"x"}')).toBe(true);
    expect(parseClaudeAuthStatus('warning\n{"loggedIn":false}\n')).toBe(false);
    expect(parseClaudeAuthStatus('Usage: claude [options]')).toBeUndefined();
  });
});

describe('the install cohort and the one fresh-install reveal', () => {
  const none = { globalStateKeys: [], globalStorageNonEmpty: false, explicitUserSettings: false, storedSecret: false };
  it('any earlier installation evidence is an upgrade; an unreadable store is unknown', () => {
    expect(classifyInstall(none)).toBe('fresh');
    expect(classifyInstall({ ...none, globalStateKeys: ['unode.migration.namespace.v1'] })).toBe('upgrade');
    expect(classifyInstall({ ...none, storedSecret: true })).toBe('upgrade');
    expect(classifyInstall({ ...none, explicitUserSettings: true })).toBe('upgrade');
    expect(classifyInstall({ ...none, globalStorageNonEmpty: undefined })).toBe('unknown');
  });

  it('reveals only a fresh install with no agent and no returning evidence, once', () => {
    expect(revealDecision({ cohort: 'fresh', handled: false, rosterEmpty: true, returning: false })).toBe('reveal');
    expect(revealDecision({ cohort: 'fresh', handled: true, rosterEmpty: true, returning: false })).toBe('none');
    expect(revealDecision({ cohort: 'upgrade', handled: false, rosterEmpty: true, returning: true })).toBe('mark-handled');
    expect(revealDecision({ cohort: 'unknown', handled: false, rosterEmpty: true, returning: false })).toBe('mark-handled');
    expect(revealDecision({ cohort: 'fresh', handled: false, rosterEmpty: false, returning: false })).toBe('mark-handled');
    expect(revealDecision({ cohort: 'fresh', handled: false, rosterEmpty: true, returning: true })).toBe('mark-handled');
    const files = { savedTeams: false, automaticSnapshots: false, projectTeamFile: false };
    expect(isReturningUser('unknown', files)).toBe(false);
    expect(isReturningUser('fresh', { ...files, projectTeamFile: true })).toBe(true);
  });
});

describe('the returning team offered in one click', () => {
  const entry = (slug: string, savedAt: string, automatic = false) => ({ scope: 'global' as const, slug, label: slug.toUpperCase(), savedAt, memberCount: 3, ...(automatic ? { automatic } : {}) });
  it('prefers the team opened last, then says when it is only the most recently saved one', () => {
    const entries = [entry('old', '2026-11-01T00:00:00Z'), entry('new', '2026-11-10T00:00:00Z'), entry('snap', '2026-11-12T00:00:00Z', true)];
    expect(returningTeamChoice(entries, [{ scope: 'global', slug: 'old', at: '2026-11-11T00:00:00Z' }]))
      .toMatchObject({ ref: { scope: 'global', slug: 'old' }, teamLabel: 'OLD', label: 'Load your team: OLD', detail: 'The saved team you opened last.' });
    expect(returningTeamChoice(entries, [undefined])).toMatchObject({ ref: { slug: 'new' }, detail: 'Your most recently saved team.' });
    expect(returningTeamChoice([entries[2]], [])).toMatchObject({ ref: { slug: 'snap' }, label: 'Restore your previous team' });
    expect(returningTeamChoice([], [])).toBeUndefined();
  });
});

describe('FirstUseController', () => {
  it('reads each connection once per Start projection, including a missing connection', async () => {
    const { controller, deps } = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: {
      text: 'Ship it', revision: 1, step: 'start', plan: { connectionId: 'claude-cli', roleConnections: [
        { roleIndex: 1, roleKey: FIRST_USE_ROLES[1], connectionId: 'missing' }, { roleIndex: 2, roleKey: FIRST_USE_ROLES[2], connectionId: 'missing' },
      ] },
    } }) });
    const facts = vi.spyOn(deps, 'connectionFacts');
    await controller.rosterLoaded();
    facts.mockClear();

    const first = controller.view();
    expect(first?.roles?.map(role => role.issue)).toEqual([undefined, 'connection', 'connection', undefined]);
    expect(facts.mock.calls).toEqual([['claude-cli'], ['missing']]);

    facts.mockClear();
    facts.mockImplementation(id => id === 'claude-cli' ? { revision: '2', coordinator: true, cli: true } : undefined);
    expect(controller.view()?.startOfferId).not.toBe(first?.startOfferId);
    expect(facts.mock.calls).toEqual([['claude-cli'], ['missing']]);
  });

  async function ready(h: ReturnType<typeof harness>, text = 'Fix the login bug') {
    await h.controller.rosterLoaded();
    await h.controller.draft(text);
    await h.controller.showConnect();
    await h.controller.action('connect', undefined, 'unode');
    await h.controller.action('continue');
  }

  function mixing(ids: string[], roleConnections: TeamRoleConnectionChoice[] = []) {
    const h = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: {
      text: 'Review the project', revision: 1, step: 'start', plan: { connectionId: 'unode', roleConnections },
    } }) });
    vi.spyOn(h.deps, 'connectionOptions').mockResolvedValue([
      ...ids.map(id => ({ id, label: id, status: 'saved' as const })),
      { id: 'claude-cli', label: 'Claude Code', status: 'found', installCommand: 'fixture' },
    ]);
    return h;
  }

  it.each([
    [['unode'], []],
    [['unode', 'roam'], FIRST_USE_ROLES.slice(0, -1).map((roleKey, roleIndex) => ({ roleIndex, roleKey, connectionId: 'unode' }))],
    [['unode', 'roam'], FIRST_USE_ROLES.slice(1, -1).map((roleKey, index) => ({ roleIndex: index + 1, roleKey, connectionId: 'unode' }))],
  ] as const)('A4 mix is unavailable when no eligible row can take another ready connection (%#)', async (ids, rows) => {
    const h = mixing([...ids], [...rows]);
    const facts = h.deps.connectionFacts;
    h.deps.connectionFacts = id => id === 'roam' ? { revision: '1', coordinator: false } : facts(id);
    await h.controller.rosterLoaded();
    const before = h.controller.snapshot();
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
    await h.controller.action('mix-connections');
    expect(h.controller.snapshot()).toEqual(before);
  });

  it('A4 mix does not count a saved gateway that still needs a model as a second ready connection', async () => {
    const h = mixing(['roam', 'custom:abc']);
    const form = h.deps.teamForm;
    h.deps.teamForm = plan => {
      const result = form(plan);
      result.connections.find(connection => connection.id === 'custom:abc')!.models.fill('');
      return result;
    };
    await h.controller.rosterLoaded();
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
  });

  it.each([
    [['unode', 'roam'], ['unode', 'roam', 'unode', 'unode']],
    [['unode', 'roam', 'openai'], ['unode', 'roam', 'openai', 'unode']],
    [['openai', 'unode', 'roam'], ['unode', 'roam', 'openai', 'unode']],
  ])('A4 mix rotates ready connections from the default (%#)', async (ids, expected) => {
    const h = mixing(ids);
    await h.controller.rosterLoaded();
    expect(h.controller.view()?.canMixConnections).toBe(true);
    const optionsReads = vi.mocked(h.deps.connectionOptions).mock.calls.length;
    await h.controller.action('mix-connections');
    expect(h.controller.view()?.roles?.map(row => row.connectionId)).toEqual(expected);
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
    expect(stored(h.state).modelPreferences).toBeUndefined();
    expect(h.deps.connectionOptions).toHaveBeenCalledTimes(optionsReads);
    for (const operation of [h.deps.readiness, h.deps.chooseConnection, h.deps.chooseModel, h.deps.createTeam, h.deps.createSolo, h.deps.admit]) {
      expect(operation).not.toHaveBeenCalled();
    }
  });

  it('A4 mix preserves explicit rows and prefers a Reviewer with a different connection and model', async () => {
    const generalist = { roleIndex: 1, roleKey: FIRST_USE_ROLES[1], connectionId: 'roam', model: 'review-model' };
    const solo = { roleIndex: 3, roleKey: 'solo', connectionId: 'roam', model: 'solo-choice' };
    const h = mixing(['unode', 'openai', 'roam', 'custom:abc'], [generalist, solo]);
    const form = h.deps.teamForm;
    h.deps.teamForm = plan => {
      const result = form(plan);
      result.connections.find(connection => connection.id === 'custom:abc')!.models[2] = 'different-review-model';
      return result;
    };
    await h.controller.rosterLoaded();
    await h.controller.action('edit-role', undefined, undefined, undefined, 2);
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
    await h.controller.action('mix-connections');
    expect(stored(h.state).plan?.roleConnections).toEqual([generalist, solo]);
    await h.controller.action('role-cancel', undefined, undefined, undefined, 2);
    await h.controller.action('mix-connections');
    const view = h.controller.view();
    expect(view?.plan?.connectionId).toBe('unode');
    expect(view?.plan?.roleConnections).toEqual([
      { roleIndex: 0, roleKey: 'pm', connectionId: 'unode', model: 'pm-model' }, generalist,
      { roleIndex: 2, roleKey: 'reviewer', connectionId: 'custom:abc', model: 'different-review-model' }, solo,
    ]);
    await h.controller.action('edit-role', undefined, undefined, undefined, 2);
    await h.controller.action('role-apply', undefined, '', undefined, 2, 'review-model');
    expect(h.controller.view()?.roles?.[2]).toMatchObject({ connectionId: 'unode', model: 'review-model', usesDefault: true });
    expect(stored(h.state).modelPreferences).toBeUndefined();
  });

  it('A4 mix skips a non-delegating connection for the Project Manager', async () => {
    const h = mixing(['unode', 'roam']);
    const facts = h.deps.connectionFacts;
    h.deps.connectionFacts = id => id === 'unode' ? { revision: '1', coordinator: false } : facts(id);
    await h.controller.rosterLoaded();
    await h.controller.action('mix-connections');
    expect(h.controller.view()?.roles?.[0]).toMatchObject({ connectionId: 'roam', model: 'pm-model' });
    expect(h.controller.view()?.teamBlocked).toBeUndefined();
  });

  it('A4 mix gives a lone open row a different connection and stays unavailable while checking or starting', async () => {
    const h = mixing(['unode', 'roam'], [
      { roleIndex: 1, roleKey: FIRST_USE_ROLES[1], connectionId: 'unode' },
      { roleIndex: 2, roleKey: FIRST_USE_ROLES[2], connectionId: 'unode' },
    ]);
    await h.controller.rosterLoaded();
    expect(h.controller.view()?.canMixConnections).toBe(true);
    let finishCheck!: () => void;
    const options = await h.deps.connectionOptions();
    vi.mocked(h.deps.connectionOptions).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finishCheck = resolve; });
      return options;
    });
    const checking = h.controller.refreshConnectionOptions();
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
    await h.controller.action('mix-connections');
    expect(stored(h.state).plan?.roleConnections).toHaveLength(2);
    finishCheck();
    await checking;
    const start = h.controller.action('start-team', h.controller.view()?.startOfferId);
    expect(h.controller.view()?.canMixConnections).toBeUndefined();
    await h.controller.action('mix-connections');
    expect(stored(h.state).plan?.roleConnections).toHaveLength(2);
    await vi.waitFor(() => expect(h.deps.createTeam).toHaveBeenCalledOnce());
    h.release();
    await start;

    const open = mixing(['unode', 'roam'], stored(h.state).plan?.roleConnections);
    await open.controller.rosterLoaded();
    await open.controller.action('mix-connections');
    expect(open.controller.view()?.roles?.[0].connectionId).toBe('roam');
  });

  it.each([false, true])('A4 model memory restores an applied model unless it was removed (%s)', async obsolete => {
    const h = mixing(['unode', 'roam', 'openai']);
    const catalog = ['old-model', 'new-model'];
    const facts = h.deps.connectionFacts;
    h.deps.connectionFacts = id => id === 'roam' ? { revision: '1', coordinator: true, catalogModels: catalog } : facts(id);
    await h.controller.rosterLoaded();
    const apply = async (id: string, model: string) => {
      await h.controller.action('edit-role', undefined, undefined, undefined, 2);
      await h.controller.action('role-apply', undefined, id, undefined, 2, model);
    };
    await apply('roam', 'old-model');
    await apply('openai', 'manual-model');
    await apply('', 'review-model');
    const preferences = stored(h.state).modelPreferences;
    expect(preferences?.map(row => row.connectionId)).toEqual(['roam', 'openai']);
    if (obsolete) catalog.shift();

    const resumed = harness({ state: h.state });
    resumed.deps.connectionFacts = h.deps.connectionFacts;
    resumed.deps.connectionOptions = h.deps.connectionOptions;
    await resumed.controller.rosterLoaded();
    await resumed.controller.action('edit-role', undefined, undefined, undefined, 2);
    const options = resumed.controller.view()?.roleEditor?.connections;
    expect(options?.find(option => option.id === 'roam')?.model).toBe(obsolete ? 'review-model' : 'old-model');
    expect(options?.find(option => option.id === 'openai')?.model).toBe('manual-model');
    expect(options?.find(option => !option.id)?.model).toBe('review-model');
  });

  it('Legacy goals and interrupted starts survive reload', async () => {
    const attempt = { startId: 'old', kind: 'team', connectionId: 'roam', textRevision: 8, startedAt: '2026-12-19',
      receiverAgentId: 'pm', requestId: 'first-use:old' };
    for (const step of [undefined, 'task', 'start']) {
      const h = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: { text: '  Old task  ', revision: 8,
        connectionId: 'roam', model: 'my-model', step, start: { ...attempt, phase: 'creating' } } }) });
      await h.controller.rosterLoaded();
      expect(h.controller.view()).toMatchObject({ phase: step ?? 'task', text: '  Old task  ', taskKind: 'own' });
      expect(stored(h.state)).toMatchObject({ connectionId: 'roam', model: 'my-model', revision: 8 });
      expect(stored(h.state).start).toBeUndefined();
      expect(h.deps.admit).not.toHaveBeenCalled();
    }
    const h = harness({ agents: [{ id: 'pm', role: 'pm' }], state: memento({ [FIRST_USE_RECORD_KEY]: {
      text: 'Already admitted', revision: 8, start: { ...attempt, phase: 'accepted', readyStripEligible: true },
    } }) });
    await h.controller.rosterLoaded();
    expect(stored(h.state)).toMatchObject({ text: '', revision: 9, start: { phase: 'accepted' } });
    expect(h.controller.view()?.readyStrip).toBe('team');
    expect(h.deps.admit).not.toHaveBeenCalled();
  });

  it('Navigation never starts or resends', async () => {
    let h = harness();
    h.deps.connectionOptions = async () => [{ id: 'claude-cli', label: 'Claude', status: 'found' },
      { id: 'roam', label: 'Roam', status: 'environment' }, { id: 'unode', label: 'Unode', status: 'saved' }];
    await h.controller.rosterLoaded();
    await h.controller.action('choose-project');
    expect(h.controller.view()).toMatchObject({ phase: 'start', taskKind: 'project', plan: { connectionId: 'unode' } });
    const revision = h.controller.view()?.revision;
    await h.controller.applyRole(0, { roleIndex: 0, roleKey: 'pm', connectionId: 'unode', model: 'pm-choice' });
    await h.controller.connectForRole(2);
    h = harness({ state: h.state });
    await h.controller.rosterLoaded();
    expect(h.controller.view()).toMatchObject({ phase: 'connect', revision, connectReturn: { kind: 'role', roleIndex: 2, roleKey: 'reviewer' } });
    vi.mocked(h.deps.chooseConnection).mockResolvedValueOnce(undefined);
    await h.controller.action('other-service');
    expect(h.controller.view()?.phase).toBe('connect');
    await h.controller.action('connect', undefined, 'openai');
    expect(h.controller.view()).toMatchObject({ phase: 'start', revision, plan: { connectionId: 'unode' },
      connectReturn: { kind: 'role', roleIndex: 2, choice: { connectionId: 'openai' } } });
    expect(h.controller.view()?.roleEditor).toMatchObject({ roleIndex: 2, connectionId: 'openai' });
    h.deps.browseRoleModel = vi.fn(async () => 'review-choice');
    await h.controller.action('role-browse', undefined, 'openai', undefined, 2, '');
    expect(h.deps.browseRoleModel).toHaveBeenCalledExactlyOnceWith('openai');
    expect(h.controller.view()?.roleEditor).toMatchObject({ roleIndex: 2, model: 'review-choice' });
    await h.controller.action('role-apply', undefined, 'openai', undefined, 2, 'review-choice');
    await h.controller.action('change-connection');
    await h.controller.action('back');
    expect(h.controller.view()).toMatchObject({ phase: 'start', revision, text: FIRST_USE_SUGGESTIONS[0],
      plan: { roleConnections: [{ roleIndex: 0, model: 'pm-choice' }, { roleIndex: 2, model: 'review-choice' }] } });
    expect(h.deps.createTeam).not.toHaveBeenCalled();
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    expect(h.deps.admit).not.toHaveBeenCalled();
    await h.controller.action('change-task');
    await h.controller.action('continue', undefined, undefined, FIRST_USE_SUGGESTIONS[0]);
    expect(h.controller.view()?.taskKind).toBe('own');
    const form = h.deps.teamForm;
    h.deps.teamForm = (plan) => {
      const value = form(plan);
      value.connections.find(item => item.id === 'custom:abc')!.models[2] = '';
      return value;
    };
    await h.controller.applyRole(2, { roleIndex: 2, roleKey: 'reviewer', connectionId: 'custom:abc' });
    expect(h.controller.view()?.roles?.[2]).toMatchObject({ repair: 'model' });
    await h.controller.action('role-repair', undefined, undefined, undefined, 2);
    expect(h.deps.browseRoleModel).toHaveBeenLastCalledWith('custom:abc');
    expect(h.controller.view()?.roleEditor).toMatchObject({ roleIndex: 2, connectionId: 'custom:abc', model: 'review-choice' });
    expect(h.deps.admit).not.toHaveBeenCalled();
  }, 30_000);

  it('Stale and repeated Start admits once', async () => {
    const h = harness();
    await ready(h);
    let resolve!: (result: Awaited<ReturnType<FirstUseControllerDeps['readiness']>>) => void;
    vi.mocked(h.deps.readiness).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const first = h.controller.view()?.startOfferId;
    const starting = h.controller.action('start-solo', first);
    const originalFacts = h.deps.connectionFacts;
    h.deps.connectionFacts = (id) => ({ ...originalFacts(id)!, revision: '2' });
    resolve({ ready: true });
    await starting;
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    await h.controller.action('start-solo', first);
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    expect(h.controller.view()?.error).toBe('Your choices changed. Review the plan and start again.');
    const admit = h.deps.admit;
    h.deps.admit = vi.fn((...args: Parameters<typeof admit>) => {
      admit(...args);
      throw Error('Result was lost after admission');
    });
    const fresh = h.controller.view()?.startOfferId;
    await Promise.all([h.controller.action('start-solo', fresh), h.controller.action('start-team', fresh)]);
    expect(h.deps.createSolo).toHaveBeenCalledOnce();
    expect(h.deps.createTeam).not.toHaveBeenCalled();
    expect(h.deps.admit).toHaveBeenCalledOnce();
    expect(stored(h.state)).toMatchObject({ text: '', start: { phase: 'accepted' } });
    const reload = harness({ state: h.state, agents: h.agents, history: h.history });
    await reload.controller.rosterLoaded();
    expect(reload.deps.admit).not.toHaveBeenCalled();
  }, 30_000);

  it('Team starts with ready crew and repairable Solo', async () => {
    const rows = FIRST_USE_ROLES.slice(0, -1).map((roleKey, roleIndex) => ({ roleKey, roleIndex, connectionId: 'roam', model: `role-${roleIndex}` }));
    const make = (connectionId: string, roleConnections = rows) => {
      const h = harness({ state: memento({
        [FIRST_USE_RECORD_KEY]: { text: 'Do the task', revision: 1, step: 'start', plan: { connectionId, roleConnections } },
      }) });
      h.deps.connectionOptions = async () => [{ id: 'unode', label: 'Unode', status: 'saved' }, { id: 'roam', label: 'Roam', status: 'saved' }];
      return h;
    };
    const deleted = make('deleted');
    vi.mocked(deleted.deps.createTeam).mockResolvedValueOnce(undefined);
    await deleted.controller.rosterLoaded();
    expect(deleted.controller.view()).toMatchObject({ teamBlocked: undefined,
      soloBlocked: 'Choose a default connection to continue.' });
    expect(deleted.controller.view()?.roles?.at(-1)?.problemSummary).toBe('Needs a connection.');
    await deleted.controller.action('start-team', deleted.controller.view()?.startOfferId);
    expect(deleted.deps.createTeam).toHaveBeenCalledExactlyOnceWith({ connectionId: 'deleted', roleConnections: rows }, expect.any(Function), false);
    const badCrew = make('unode', [{ ...rows[0], connectionId: 'deleted' }, ...rows.slice(1)]);
    await badCrew.controller.rosterLoaded();
    expect(badCrew.controller.view()).toMatchObject({ teamBlocked: 'pm needs a connection.', soloBlocked: undefined });
    await badCrew.controller.action('start-team', badCrew.controller.view()?.startOfferId);
    expect(badCrew.deps.createTeam).not.toHaveBeenCalled();
    await badCrew.controller.action('start-solo', badCrew.controller.view()?.startOfferId);
    expect(badCrew.deps.createSolo).toHaveBeenCalledOnce();
    const team = make('unode');
    const noKey = { ready: false, repair: { title: 'Missing key', detail: '', action: {
      kind: 'set-api-key', label: 'Paste your key', secretName: 'test-key-slot',
    } } } as const;
    vi.mocked(team.deps.readiness).mockImplementation(async ({ connectionId }) => connectionId === 'unode' ? noKey : { ready: true });
    await team.controller.rosterLoaded();
    await team.controller.action('start-solo', team.controller.view()?.startOfferId);
    expect(team.deps.createSolo).not.toHaveBeenCalled();
    expect(team.controller.view()).toMatchObject({ phase: 'start', teamBlocked: undefined, soloBlocked: expect.stringContaining('Fix it') });
    expect(team.controller.view()?.roles?.at(-1)?.problemSummary).toBe('Needs an API key.');
    vi.mocked(team.deps.readiness).mockClear();
    vi.mocked(team.deps.createTeam).mockImplementationOnce(async () => {
      team.agents.push({ id: 'pm', role: 'pm' });
      return 'pm';
    });
    await team.controller.action('start-team', team.controller.view()?.startOfferId);
    expect(vi.mocked(team.deps.readiness).mock.calls.map(([input]) => input.connectionId)).toEqual(['roam', 'unode']);
    expect(team.deps.createTeam).toHaveBeenCalledExactlyOnceWith({ connectionId: 'unode', roleConnections: rows }, expect.any(Function), true);
    expect(team.deps.admit).toHaveBeenCalledOnce();
    expect(stored(team.state).start?.plan).toEqual({ connectionId: 'unode', roleConnections: rows });
  }, 30_000);

  it('checks and creates Solo on its own model when the default is gone', async () => {
    const solo = { roleIndex: 3, roleKey: 'solo', connectionId: 'roam', model: 'my-solo-model' };
    const plan = { connectionId: 'deleted', roleConnections: [solo] };
    const h = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: { text: 'Do the task', revision: 1, step: 'start', plan } }) });
    await h.controller.rosterLoaded();
    expect(h.controller.view()).toMatchObject({
      plan, teamBlocked: 'Choose a default connection to continue.', soloBlocked: undefined,
    });
    await h.controller.action('start-team', h.controller.view()?.startOfferId);
    expect(h.deps.createTeam).not.toHaveBeenCalled();
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    const choice = { connectionId: solo.connectionId, model: solo.model };
    expect(h.deps.readiness).toHaveBeenCalledExactlyOnceWith({
      ...choice, implicitDefault: false, localOnly: true, cliCheck: 'start',
    });
    expect(h.deps.createSolo).toHaveBeenCalledExactlyOnceWith(choice, expect.any(Function));
    expect(stored(h.state)).toMatchObject({ plan, start: { plan: choice } });
  });

  it('uses short model copy in the row and names the role in the Start reason', async () => {
    const h = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: {
      text: 'Do the task', revision: 1, step: 'start', plan: { connectionId: 'unode' },
    } }) });
    h.deps.connectionOptions = async () => [{ id: 'unode', label: 'Unode', status: 'saved' }];
    const teamForm = h.deps.teamForm;
    h.deps.teamForm = plan => {
      const form = teamForm(plan);
      return { ...form, connections: form.connections.map(option => option.id === 'unode'
        ? { ...option, models: [...option.models.slice(0, 3), ''] } : option) };
    };
    await h.controller.rosterLoaded();
    const view = h.controller.view();
    expect(view?.roles?.at(-1)?.problemSummary).toBe('Choose an available model.');
    expect(view?.teamBlocked).toBeUndefined();
    expect(view?.soloBlocked).toBe('Choose an available model for Solo.');
  });

  it('Start checks an explicitly chosen CLI once per program and session', async () => {
    let identity = 'program-a';
    const claudeCheck = vi.fn(async () => ({ loggedIn: false, loginCommand: 'claude auth login' }));
    const service = createReadinessService({
      probes: () => ({ profile: id => connectionProfile(id, BUILTIN_CONNECTION_REGISTRY), cliIdentity: () => identity,
        claudeCheck, codexPreflight: async () => {}, detectedClis: () => ['claude-cli'], keySource: async () => undefined }),
      storeKey: async () => false, storeFirstUseKey: async () => false, unodeOnboarding: async () => 'cancelled',
      chooseCli: async () => 'unchanged', openLoginTerminal: () => {}, openProviders: async () => {},
    });
    const h = harness();
    h.deps.defaultConnectionId = () => 'claude-cli';
    h.deps.connectionOptions = async () => [{ id: 'claude-cli', label: 'Claude', status: 'found' }];
    h.deps.readiness = service.check;
    await h.controller.rosterLoaded();
    await h.controller.action('continue', undefined, undefined, 'Use Claude');
    expect(h.controller.view()?.phase).toBe('connect');
    expect(claudeCheck).not.toHaveBeenCalled();
    await h.controller.action('change-task');
    h.deps.defaultExplicit = () => true;
    await h.controller.action('continue');
    expect(h.controller.view()?.phase).toBe('start');
    expect(claudeCheck).not.toHaveBeenCalled();
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    expect(claudeCheck).toHaveBeenCalledOnce();
    expect(h.controller.view()).toMatchObject({ phase: 'start', soloBlocked: expect.stringContaining('Fix it') });
    expect(h.controller.view()?.roles?.at(-1)?.problemSummary).toBe('Needs a connection.');
    await h.controller.action('role-repair', undefined, undefined, undefined, 3);
    expect(h.controller.view()).toMatchObject({ phase: 'connect', repair: { actionLabel: 'Open a terminal' } });
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    claudeCheck.mockResolvedValue({ loggedIn: true, loginCommand: 'claude auth login' });
    await h.controller.action('connect', undefined, 'claude-cli');
    const start = { connectionId: 'claude-cli', implicitDefault: false, localOnly: true, cliCheck: 'start' } as const;
    await expect(service.check(start)).resolves.toMatchObject({ ready: true });
    expect(claudeCheck).toHaveBeenCalledTimes(2);
    identity = 'program-b';
    await expect(service.check({ ...start, cliCheck: 'connect' })).resolves.toMatchObject({ ready: false });
    expect(claudeCheck).toHaveBeenCalledTimes(2);
    await expect(service.check(start)).resolves.toMatchObject({ ready: true });
    expect(claudeCheck).toHaveBeenCalledTimes(3);
  });

  it('Connect checks the selected connection and choosing a task creates and sends nothing', async () => {
    const h = harness();
    await ready(h);
    expect(h.controller.view()).toMatchObject({ active: true, phase: 'start', text: 'Fix the login bug', connection: { label: 'Unode' } });
    expect(h.created()).toBe(0);
    expect(h.admittedGoals).toEqual([]);
  });

  it('keeps the strip hidden when agents were created but admission failed', async () => {
    const h = harness();
    await ready(h);
    vi.mocked(h.deps.admit).mockReturnValue('Admission refused.');
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    expect(h.controller.view()?.readyStrip, 'a refused admission has no ready strip').toBeUndefined();
  });

  it('a missing connection shows one repair and no start buttons; the repair does not start the task', async () => {
    const h = harness({ ready: false });
    await ready(h);
    expect(h.controller.view()).toMatchObject({ phase: 'connect', repair: { actionLabel: 'Set the API key' } });
    (h.deps.readiness as ReturnType<typeof vi.fn>).mockResolvedValue({ ready: true });
    await h.controller.action('repair');
    expect(h.deps.runRepair).toHaveBeenCalledWith(expect.objectContaining({ kind: 'set-api-key' }));
    expect(h.controller.view()?.phase).toBe('task');
    expect(h.created()).toBe(0);
  });

  it('replaces signup and install cards with the chosen connection repair and keeps a cancelled task', async () => {
    const h = harness();
    h.deps.connectionOptions = async () => [
      { id: 'unode', label: 'Unode', website: true },
      { id: 'codex-cli', label: 'Codex', installCommand: 'install-codex' },
      { id: 'claude-cli', label: 'Claude', status: 'found' },
    ];
    const login = { kind: 'cli-login', cli: 'claude-cli', label: 'Open a terminal' } as const;
    vi.mocked(h.deps.readiness).mockResolvedValueOnce({ ready: false, repair: { title: 'Sign in', detail: '', action: login } });
    vi.mocked(h.deps.runRepair).mockResolvedValueOnce('cancelled');
    vi.mocked(h.deps.chooseConnection).mockResolvedValueOnce('custom:fixture');
    vi.mocked(h.deps.readiness).mockResolvedValueOnce({ ready: false, repair: {
      title: 'Choose a model', detail: '', action: { kind: 'choose-model', connectionId: 'custom:fixture', label: 'Choose a model' },
    } });
    await h.controller.rosterLoaded();
    await h.controller.draft('Keep this goal');
    await h.controller.showConnect();
    await h.controller.action('provider-website', undefined, 'unode');
    expect(h.controller.view()?.pasteKey?.id).toBe('unode');
    await h.controller.action('connect', undefined, 'claude-cli');
    expect(h.controller.view()?.pasteKey, 'the old signup card is cleared').toBeUndefined();
    expect(h.controller.view()?.repair?.actionLabel).toBe(login.label);
    await h.controller.action('repair');
    expect(h.controller.view()?.repair?.actionLabel).toBe(login.label);
    await h.controller.action('connect', undefined, 'codex-cli');
    expect(h.controller.view()?.installCli).toBe('codex-cli');
    await h.controller.action('other-service');
    expect(h.controller.view()?.installCli).toBeUndefined();
    expect(h.controller.view()).toMatchObject({ phase: 'connect', text: 'Keep this goal', repair: { title: 'Choose a model' } });
    vi.mocked(h.deps.readiness).mockRejectedValueOnce(new Error('fixture connection failure'));
    await h.controller.action('connect', undefined, 'unode');
    expect(h.controller.view()?.connectionCheckFailed).toBe(true);
    await h.controller.action('connect', undefined, 'codex-cli');
    expect(h.controller.view()?.installCli).toBe('codex-cli');
    expect(h.controller.view()?.connectionCheckFailed).toBeUndefined();
    await h.controller.action('connect', undefined, 'unode');
    expect(h.controller.view()).toMatchObject({ phase: 'task', text: 'Keep this goal' });
    expect(h.admittedGoals).toEqual([]);
  });

  it('renews a Start offer when a task is edited or returns to the same phase', async () => {
    const h = harness();
    await ready(h);
    const first = h.controller.view()!;
    await h.controller.action('change-task');
    expect(h.controller.view()?.startOfferId).toBeUndefined();
    await h.controller.action('continue');
    const second = h.controller.view()!;
    expect(second.revision).toBe(first.revision);
    expect(second.startOfferId).not.toBe(first.startOfferId);
    await h.controller.draft('A different goal');
    const third = h.controller.view()!;
    expect(third.startOfferId).not.toBe(second.startOfferId);
    await h.controller.action('start-solo', second.startOfferId);
    expect(h.created()).toBe(0);
    await h.controller.action('start-solo', third.startOfferId);
    expect(h.admittedGoals.map(goal => goal.text)).toEqual(['A different goal']);
  });

  it('a repeated click is the same start: one team created, one task admitted, then the accepted text is retired', async () => {
    const h = harness();
    await ready(h);
    await h.controller.action('start-team', 'expired-offer');
    expect(h.deps.createTeam).not.toHaveBeenCalled();
    vi.mocked(h.deps.readiness).mockClear();
    const first = h.controller.action('start-team', h.controller.view()?.startOfferId);
    const second = h.controller.action('start-team', h.controller.view()?.startOfferId);
    const solo = h.controller.action('start-solo', h.controller.view()?.startOfferId);
    await flush();
    expect(h.deps.readiness, 'one readiness check starts across repeated clicks').toHaveBeenCalledTimes(1);
    expect(h.deps.createTeam, 'one creation starts across repeated clicks').toHaveBeenCalledTimes(1);
    expect(stored(h.state).start?.phase).toBe('creating');
    expect(h.controller.view()?.starting).toBe(true);
    h.release();
    await Promise.all([first, second, solo]);
    expect(h.created()).toBe(1);
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    const record = stored(h.state);
    expect(h.admittedGoals).toEqual([{ agentId: 'pm', text: 'Fix the login bug', requestId: `first-use:${record.start?.startId}` }]);
    expect(record.start).toMatchObject({ phase: 'accepted', receiverAgentId: 'pm', requestId: h.admittedGoals[0].requestId, connectionId: 'unode' });
    expect(record.text).toBe('');
  }, 30_000);

  it('the chosen connection goes to creation explicitly and is never written as the default', async () => {
    const h = harness();
    await ready(h);
    await h.controller.action('change-connection');
    await h.controller.action('other-service');
    await h.controller.action('continue');
    expect(h.controller.view()?.connection?.label).toBe('OpenAI');
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    expect(h.deps.createSolo).toHaveBeenCalledWith({ connectionId: 'openai', model: 'solo-model' }, expect.any(Function));
    expect(stored(h.state).start?.connectionId).toBe('openai');
  });

  it('a cancelled model choice keeps the goal and starts nothing', async () => {
    const h = harness();
    (h.deps.readiness as ReturnType<typeof vi.fn>).mockResolvedValue({ ready: false, repair: { title: 't', detail: 'd', action: { kind: 'choose-model', label: 'Choose a model' } } });
    await ready(h);
    expect(h.deps.chooseModel).toHaveBeenCalled();
    expect(h.controller.view()).toMatchObject({ phase: 'connect', text: 'Fix the login bug' });
    expect(h.created()).toBe(0);
  });

  it('does not advance on a stale connect result after the newer choice was cancelled', async () => {
    const h = harness({ state: memento({ [FIRST_USE_RECORD_KEY]: { text: 'Keep this goal', revision: 4, connectionId: 'openai' } }) });
    await h.controller.rosterLoaded();
    const readiness = vi.mocked(h.deps.readiness);
    expect(readiness).not.toHaveBeenCalled();
    expect(h.controller.view()).toMatchObject({ phase: 'task', text: 'Keep this goal' });
    await h.controller.showConnect();
    let resolve!: (result: Awaited<ReturnType<FirstUseControllerDeps['readiness']>>) => void;
    readiness.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const oldCheck = h.controller.action('connect', undefined, 'claude-cli');
    await flush();
    expect(h.controller.view()).toMatchObject({ phase: 'connect', checking: true });
    vi.mocked(h.deps.chooseConnection).mockResolvedValueOnce(undefined);
    await h.controller.action('other-service');
    resolve({ ready: true });
    await oldCheck;
    expect(h.controller.view()?.phase, 'stale readiness cannot leave Connect').toBe('connect');
    expect(stored(h.state)).toMatchObject({ text: 'Keep this goal', revision: 4, connectionId: 'openai' });
  });

  it('keeps the exact goal when the key disappears before Start and throughout reconnect', async () => {
    const h = harness();
    await h.controller.rosterLoaded();
    await h.controller.showConnect();
    await h.controller.action('connect', undefined, 'unode');
    await h.controller.draft('An earlier draft');
    await h.controller.action('continue', undefined, undefined, '  Keep these spaces.  ');
    expect(stored(h.state)).toMatchObject({ text: '  Keep these spaces.  ', revision: 2, step: 'start' });
    vi.mocked(h.deps.readiness).mockResolvedValueOnce({ ready: false, repair: {
      title: 'Missing key', detail: 'Paste the key', action: { kind: 'set-api-key', label: 'Paste', secretName: 'UNODE_API_KEY' },
    } });
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    expect(h.deps.readiness).toHaveBeenLastCalledWith(expect.objectContaining({ localOnly: true }));
    expect(h.controller.view(), 'Start repair keeps the goal').toMatchObject({ phase: 'start', text: '  Keep these spaces.  ' });
    await h.controller.action('role-repair', undefined, undefined, undefined, 3);
    expect(h.controller.view(), 'The connection repair keeps the goal').toMatchObject({ phase: 'connect', text: '  Keep these spaces.  ' });
    expect(h.deps.createSolo).not.toHaveBeenCalled();
    expect(h.admittedGoals).toEqual([]);
    await h.controller.action('repair');
    expect(h.controller.view()).toMatchObject({ phase: 'start', text: '  Keep these spaces.  ' });
    await h.controller.action('continue');
    await h.controller.action('change-task');
    expect(h.controller.view()).toMatchObject({ phase: 'task', text: '  Keep these spaces.  ' });
  });

  it('a cancelled key prompt retains the prior choice and cannot advance', async () => {
    const h = harness({ ready: false });
    vi.mocked(h.deps.runRepair).mockResolvedValueOnce('cancelled');
    await ready(h);
    expect(h.deps.readiness).toHaveBeenCalledTimes(1);
    expect(h.controller.view()).toMatchObject({ phase: 'connect', text: 'Fix the login bug' });
    expect(stored(h.state).connectionId).toBeUndefined();
    expect(h.created()).toBe(0);
  });

  it('ends an unanswered connection check and lets Try again recover', async () => {
    const h = harness();
    await h.controller.rosterLoaded();
    await h.controller.showConnect();
    vi.useFakeTimers();
    let lateAnswer!: (value: { ready: true }) => void;
    vi.mocked(h.deps.readiness).mockReturnValueOnce(new Promise(resolve => { lateAnswer = resolve; }));
    try {
      const attempt = h.controller.action('connect', undefined, 'openai');
      await vi.advanceTimersByTimeAsync(34_999);
      expect(h.controller.view()?.checking).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.controller.view()).toMatchObject({
        phase: 'connect', canRetryConnection: true, connectionCheckFailed: true, error: 'We couldn’t connect. Try again.',
      });
      expect(h.controller.view()?.checking).toBeFalsy();
      await attempt;
      lateAnswer({ ready: true });
      await Promise.resolve();
      expect(h.controller.view()?.phase).toBe('connect');
      await h.controller.action('retry-connection');
      expect(h.controller.view()).toMatchObject({ phase: 'task', connectionReady: 'OpenAI' });

      const options = h.deps.connectionOptions;
      h.deps.connectionOptions = () => new Promise(() => {});
      const taskCheck = h.controller.action('choose-bug');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.controller.view()).toMatchObject({
        phase: 'task', canRetryConnection: true, error: 'We couldn’t check your connections. Your task is saved.',
      });
      await taskCheck;
      h.deps.connectionOptions = options;
      await h.controller.action('retry-connection');
      expect(h.controller.view()).toMatchObject({ phase: 'start', taskKind: 'bug' });

      const timeout = new CliProbeTimeoutError('The fixture CLI did not answer.');
      const cliProbes: FirstUseReadinessProbes = {
        profile: id => connectionProfile(id, BUILTIN_CONNECTION_REGISTRY),
        keySource: async () => undefined,
        claudeCheck: async () => { throw timeout; },
        codexPreflight: async () => { throw new CodexPreflightError('did-not-run', timeout.message, timeout); },
        detectedClis: () => [],
      };
      for (const connectionId of ['claude-cli', 'codex-cli']) {
        await expect(firstUseReadiness({ connectionId, implicitDefault: false, cliCheck: 'connect' }, cliProbes))
          .rejects.toThrow(timeout.message);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it('a saved gateway remains available after cancelling its first model choice', async () => {
    const h = harness();
    await h.controller.rosterLoaded();
    await h.controller.draft('Use my gateway');
    await h.controller.showConnect();
    vi.mocked(h.deps.chooseConnection).mockResolvedValue('custom:abc');
    const missingModel = { ready: false, repair: {
      title: 'Choose a model', detail: 'Select a model', action: { kind: 'choose-model', label: 'Choose a model' },
    } } as const;
    vi.mocked(h.deps.readiness).mockResolvedValueOnce(missingModel);
    await h.controller.action('other-service');
    expect(h.deps.chooseModel).toHaveBeenCalledWith('custom:abc');
    expect(stored(h.state)).toMatchObject({ text: 'Use my gateway', revision: 1 });
    vi.mocked(h.deps.readiness).mockResolvedValueOnce(missingModel);
    vi.mocked(h.deps.chooseModel).mockResolvedValueOnce('model-a');
    await h.controller.action('repair');
    expect(stored(h.state)).toMatchObject({ text: 'Use my gateway', step: 'task', connectionId: 'custom:abc', model: 'model-a' });
    expect(h.deps.chooseConnection).toHaveBeenCalledTimes(1);
  });

  it('nothing created: the draft stays with a short status', async () => {
    const h = harness();
    (h.deps.createSolo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('The selected connection cannot run a Project Manager.'));
    await ready(h);
    await h.controller.action('start-solo', h.controller.view()?.startOfferId);
    expect(h.controller.view()).toMatchObject({ phase: 'start', text: 'Fix the login bug', error: 'We couldn’t start your task. Your task is saved.' });
    expect(stored(h.state).start).toBeUndefined();
  });

  it('a reload during creation or sending recovers without creating or sending again', async () => {
    const state = memento();
    const h = harness({ state });
    await ready(h);
    const start = h.controller.action('start-team', h.controller.view()?.startOfferId);
    await flush();
    // The window reloads while the team is being created: a new controller over the same state, no agents.
    const reloaded = harness({ state });
    await reloaded.controller.rosterLoaded();
    expect(reloaded.controller.view()).toMatchObject({ active: true, phase: 'start', text: 'Fix the login bug' });
    expect(stored(state).start).toBeUndefined();
    expect(reloaded.created()).toBe(0);
    h.release();
    await start;
    // A start that reached `sending` with its receiver: the receiver takes the goal into its box; nothing is sent.
    const sendingState = memento({ [FIRST_USE_RECORD_KEY]: { text: 'Ship it', revision: 2,
      start: { startId: 's', kind: 'team', phase: 'sending', connectionId: 'unode', textRevision: 2, startedAt: new Date().toISOString(), receiverAgentId: 'pm' } } });
    const resumed = harness({ state: sendingState, agents: [{ id: 'pm', role: 'pm' }] });
    await resumed.controller.rosterLoaded();
    expect(resumed.admittedGoals).toEqual([]);
    expect(resumed.controller.view()).toMatchObject({ active: false, handover: { agentId: 'pm', text: 'Ship it', container: 'sidebar' } });
    expect(resumed.deps.selectAgent).toHaveBeenCalledWith('pm');
  });

  it('a custom team or a single agent takes the unsent goal into its box (PM first), never sending it; a newer draft keeps it as unsent', async () => {
    const h = harness();
    await h.controller.rosterLoaded();
    await h.controller.draft('Write the release notes');
    h.agents.push({ id: 'writer', role: 'custom' }, { id: 'lead', role: 'pm' });
    await h.controller.rosterChanged();
    expect(h.controller.view()).toMatchObject({ active: false, handover: { agentId: 'lead', text: 'Write the release notes' } });
    const revision = h.controller.view()!.handover!.revision;
    await h.controller.handoverResult(revision, false);
    expect(h.controller.view()).toMatchObject({ unsent: { agentId: 'lead', text: 'Write the release notes' } });
    await h.controller.action('move-unsent');
    expect(h.deps.insertIntoComposer).toHaveBeenCalledWith('lead', 'Write the release notes');
    expect(stored(h.state).text).toBe('');
    expect(h.admittedGoals).toEqual([]);
  });

  it('an applied hand-over retires that goal revision only', async () => {
    const h = harness();
    await h.controller.rosterLoaded();
    await h.controller.draft('Explain the build');
    h.agents.push({ id: 'solo', role: 'solo' });
    await h.controller.rosterChanged();
    const revision = h.controller.view()!.handover!.revision;
    await h.controller.handoverResult(revision + 1, true);
    expect(stored(h.state).text).toBe('Explain the build');
    await h.controller.handoverResult(revision, true);
    expect(stored(h.state).text).toBe('');
    expect(h.controller.view()).toBeUndefined();
  });

  const sendingRecord = () => ({ [FIRST_USE_RECORD_KEY]: { text: 'Ship it', revision: 2,
    start: { startId: 's', kind: 'team', phase: 'sending', connectionId: 'unode', textRevision: 2, startedAt: '2026-11-17T00:00:00.000Z',
      receiverAgentId: 'pm', requestId: 'first-use:s' } } });

  it('hides the ready strip on upgrade from 1.0.0 and restores it after reloading a new accepted first task', async () => {
    const legacy = sendingRecord()[FIRST_USE_RECORD_KEY];
    const accepted = { ...legacy.start, phase: 'accepted' };
    const agents = [{ id: 'pm', role: 'pm' }];
    for (const start of [accepted, { ...accepted, readyStripEligible: 'true' }, { ...accepted, readyStripEligible: false }]) {
      const state = memento({ [FIRST_USE_RECORD_KEY]: { text: '', revision: 3, start } });
      const upgraded = harness({ state, agents });
      await upgraded.controller.rosterLoaded();
      expect(upgraded.controller.snapshot().start).not.toHaveProperty('readyStripEligible');
      expect(upgraded.controller.view()?.readyStrip).toBeUndefined();
    }

    const current = harness();
    await ready(current);
    await current.controller.action('start-solo', current.controller.view()?.startOfferId);
    expect(stored(current.state).start).toMatchObject({ phase: 'accepted', readyStripEligible: true });
    expect(current.controller.view()?.readyStrip).toBe('solo');
    const reloaded = harness({ state: current.state, agents: current.agents, history: current.history });
    await reloaded.controller.rosterLoaded();
    expect(reloaded.controller.view()?.readyStrip).toBe('solo');
    expect(reloaded.admittedGoals).toEqual([]);
  });

  it('a reload between the admission and the record update finds the admission by its request identity: accepted, not sent again', async () => {
    const pending = sendingRecord()[FIRST_USE_RECORD_KEY];
    const state = memento({ [FIRST_USE_RECORD_KEY]: { ...pending, start: { ...pending.start, readyStripEligible: true } } });
    const history = new Map([['pm', [{ text: 'Ship it', requestId: 'first-use:s' }]]]);
    const h = harness({ state, agents: [{ id: 'pm', role: 'pm' }], history });
    await h.controller.rosterLoaded();
    expect(stored(state)).toMatchObject({ text: '', start: { phase: 'accepted', requestId: 'first-use:s' } });
    expect(h.admittedGoals).toEqual([]);
    expect(h.controller.view()).toMatchObject({ active: false, readyStrip: 'team' });
  });

  it('the same text typed by the person is not taken for the start: the goal goes back to the box unsent', async () => {
    const state = memento(sendingRecord());
    // The person sent the same words themselves, and an unrelated first-use start's message is there too.
    const history = new Map([['pm', [{ text: 'Ship it' }, { text: 'Ship it', requestId: 'first-use:other' }]]]);
    const h = harness({ state, agents: [{ id: 'pm', role: 'pm' }], history });
    await h.controller.rosterLoaded();
    expect(stored(state).start).toBeUndefined();
    expect(stored(state).text).toBe('Ship it');
    expect(h.controller.view()).toMatchObject({ handover: { agentId: 'pm', text: 'Ship it' } });
    expect(h.admittedGoals).toEqual([]);
  });

  it('a start whose durable write fails creates and sends nothing, keeps the goal and says why; later writes work', async () => {
    const state = memento();
    const h = harness({ state });
    await ready(h);
    const update = state.update;
    let failNext = true;
    state.update = async (key: string, value: unknown) => {
      if (failNext && (value as FirstUseRecord | undefined)?.start) { failNext = false; throw new Error('disk full'); }
      return update(key, value);
    };
    await h.controller.action('start-team', h.controller.view()?.startOfferId);
    expect(h.deps.createTeam).not.toHaveBeenCalled();
    expect(h.admittedGoals).toEqual([]);
    expect(h.controller.view()).toMatchObject({ phase: 'start', text: 'Fix the login bug',
      error: 'We couldn’t save the start. Your task is still here.' });
    expect(stored(state)).toMatchObject({ text: 'Fix the login bug' });
    expect(stored(state).start).toBeUndefined();
    await h.controller.draft('Fix the logout bug');
    expect(stored(state)).toMatchObject({ text: 'Fix the logout bug' });
    expect(h.controller.view()?.error).toBeUndefined();
    // And the next start goes through, once.
    const start = h.controller.action('start-solo', h.controller.view()?.startOfferId);
    await start;
    expect(h.deps.createSolo).toHaveBeenCalledTimes(1);
    expect(h.admittedGoals.map((goal) => goal.text)).toEqual(['Fix the logout bug']);
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { mergeEnvironment } from '../host/mergeEnvironment';
import { refreshCodexModels } from '../host/CodexModelRefresh';
import type { CodexLaunchPlanResolver } from '../backend/cliClosure';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import {
  BUILTIN_CONNECTION_REGISTRY, agentRouteFromLegacyConfig, apiKeySecretNameForRoute, connectionProfile,
  providerRefForConnectionId, routeForConnectionId,
} from '../routes/ConnectionRegistry';
import { ClaudeCliCheckError, firstUseReadiness, hasInheritedCredential, parseClaudeAuthStatus } from '../firstUse/firstUseReadiness';

/*
 * v0.9.96: the host wiring of Check / choose CLI. The policy is tested in cliRuntime, CliRuntimeChooser and the
 * backends; these pin that the extension routes through it.
 */

const source = readFileSync(join(process.cwd(), 'src/extension.ts'), 'utf8');

/** The source of one top-level function, from its signature to its closing brace. */
function body(signature: string): string {
  const start = source.indexOf(signature);
  expect(start, signature).toBeGreaterThanOrEqual(0);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}

/**
 * Top-level functions of extension.ts, compiled alone and run against stand-ins for the module state they read, as
 * deactivate.test.ts does: the extension does not load outside VS Code.
 */
function compiled(signatures: string[], names: string[], state: Record<string, unknown>): Record<string, any> {
  const js = signatures.map((signature) => ts.transpileModule(body(signature), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText).join('\n');
  return new Function('state', `with (state) { ${js}; return { ${names.join(', ')} }; }`)(state);
}

describe('Check / choose CLI wiring (v0.9.96)', () => {

  it('passes the resolved runtime host unchanged to the managed card and selection', () => {
    const host = { os: 'win32', arch: 'arm64' };
    const status = {};
    const managed = { store: { status: () => status } };
    const card = { state: 'unsupported', title: 'Not available on this computer', lines: [], actions: [] };
    const panelCard = vi.fn(() => card);
    const selection = vi.fn(() => ({ identity: 'fixture-selection' }));
    const state = {
      cliRuntimeHost: () => ({ host, managed }),
      managedCodexPanel: () => ({ card: panelCard }),
      managedSelectionForSettings: selection,
    };
    const { cliSettingsSelection } = compiled(
      ['function managedCodexCardView(', 'function cliSettingsSelection('], ['cliSettingsSelection'], state);
    expect(cliSettingsSelection('codex-cli', true)).toEqual({ identity: 'fixture-selection', managedCard: card });
    expect(panelCard).toHaveBeenCalledExactlyOnceWith(host, status);
    expect(selection).toHaveBeenCalledExactlyOnceWith(managed, status, host);
    expect(panelCard.mock.calls[0][0]).toBe(host);
    expect(selection.mock.calls[0][2]).toBe(host);
  });

  it('starts Claude with the host-selected program, injected apart from the resolver of host programs', () => {
    const deps = source.slice(source.indexOf('const claudeDeps: ClaudeBackendBaseDeps = {'), source.indexOf('return createClaudeBackend('));
    expect(deps).toContain('resolveExecutable: resolveHostProgram,');
    // v0.9.97: through the resolver, with who asked for the start, so a pinned start gets its pinned program only.
    expect(deps).toMatch(/resolveClaudeLaunch: async \(start\) => \{\s*const resolved = await cliRuntimeHost\(\)\.resolver\.resolveExternal\(\{\s*provider: 'claude-cli', sessionId: scopedConfig\.id, pin: start\.pin, onPending: start\.onPending,/);
    expect(deps).toContain('claudeLaunchByAgent.set(scopedConfig.id, launch);');
    expect(body('function currentClaudeLaunch(')).toContain("resolveClaudeCliLaunch(configuredSetting<string>('claudeCliPath', ''), resolveHostProgram)");
    // The resolver's external program is the configured one, resolved as before.
    expect(body('function cliRuntimeHost(')).toMatch(/if \(provider === 'claude-cli'\) \{\s*const launch = currentClaudeLaunch\(\);/);
  });

  it('looks up CLI program files at activation and creation without checking versions or starting programs', () => {
    const port = body('function cliRuntimePort(');
    // v0.9.106 (first use, design §3.2): the person's Send on the first-task screen checks the Claude CLI the task will
    // use (version, then `auth status`). That is a user action too, never activation.
    const firstUse = body('async function checkClaudeCliForFirstUse(');
    const inventory = body('async function refreshClaudeInventory(');
    // Activation, creation and onboarding share a file-only lookup. Version checks and program starts require user actions.
    const refresh = body('function refreshDefaultClis(');
    const available = body('function firstUseCliAvailable(');
    for (const lookup of [refresh, available]) {
      expect(lookup).not.toMatch(/\b(?:checkClaudeCliVersion|checkClaudeCliForFirstUse|refreshClaudeInventory|discoverClaudeModels|verifyCodexCli|firstUseReadiness|runCliProbe|chooseCliRuntime|spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork|startTransient)\s*\(/);
    }
    for (const call of ['discoverClaudeCliCandidates(', 'discoverCodexCliCandidates(']) {
      expect(refresh).toContain(call);
    }
    const allowedSites = [
      { call: 'checkClaudeCliVersion(', functions: [port, firstUse, inventory], definitions: 1 },
      { call: 'discoverClaudeCliCandidates(', functions: [port, refresh], definitions: 0 },
      { call: 'discoverCodexCliCandidates(', functions: [port, refresh], definitions: 0 },
      { call: 'discoverCodexExtensionCandidates(', functions: [port], definitions: 0 },
    ];
    for (const { call, functions, definitions } of allowedSites) {
      const sites = source.split(call).length - 1;
      const allowedCalls = functions.reduce((count, fn) => count + fn.split(call).length - 1, 0);
      expect(sites - definitions, call).toBe(allowedCalls);
    }
    expect(firstUse.split('checkClaudeCliVersion(').length - 1).toBe(1);
    expect(inventory.split('checkClaudeCliVersion(').length - 1).toBe(1);
    expect(source.split('refreshClaudeInventory(').length - 1).toBe(4);
    expect(source).toMatch(/claudeLaunchByAgent\.set\(scopedConfig\.id, launch\);\s*void refreshClaudeInventory\(launch, resolved\.version, false\);/);
    expect(body('async function loadClaudeModelsForPicker(')).toContain('refreshClaudeInventory(currentClaudeLaunch(), undefined, true)');
    expect(body('const refreshReviewCli =')).toContain('refreshClaudeInventory(currentClaudeLaunch(), undefined, false, allowed)');
    const activate = body('export async function activate(');
    expect(activate).not.toMatch(/chooseCliRuntime\(|checkClaudeCliVersion\(|discoverClaudeCliCandidates\(|checkClaudeCliForFirstUse\(|refreshClaudeInventory\(|firstUseReadiness\(/);
    expect(body('async function activateWithAdminPolicy(')).toContain('refreshDefaultClis();');
    expect(body('async function connectionForCreation(')).toContain('refreshDefaultClis();');
  });

  it('saves only the user setting, after the chooser\'s confirmation', () => {
    const port = body('function cliRuntimePort(');
    expect(port).toMatch(/update\(provider === 'claude-cli' \? 'claudeCliPath' : 'codexCliPath', settingValue, vscode\.ConfigurationTarget\.Global\)/);
    expect(body('async function confirmCliRuntime(')).toMatch(/if \(choice !== USE_THIS_CLI\) return false;/);
  });

  it('binds a Codex model list to the program that returned it, through the refresh flow and its selection check', () => {
    const refresh = body('async function loadCodexModelsForPicker(');
    expect(refresh).toContain('select: () => background ? Promise.resolve(background.selection) : configuredOrChosenCodexExecutable(),');
    expect(refresh).toContain('stillSelected: (selection) => codexSelectionCurrent(selection) && (!background || background.isCurrent()),');
    expect(refresh).toContain("consent: (program) => background ? Promise.resolve() : codexEgressGate(undefined, 'Agent Builder model loader', program),");
    expect(refresh).toContain('binaryPath: program,');
    expect(refresh).toContain('discover: (program, assertCurrent, codexLaunch) => {');
    expect(refresh).toMatch(/loadCodexAccountModels\(\{[^}]*assertCurrent,/);
    expect(refresh).toContain('...(codexLaunch ? { codexLaunch } : {}),');
    expect(refresh).toContain('...(program.codexLaunch ? { codexLaunch: program.codexLaunch } : {}),');
    expect(refresh).toContain('remember: (models, selection) => rememberCodexAccountModels(models, selection.program, selection.version),');
    expect(refresh).not.toMatch(/selected\.|configuredCodexCliPath\(/);
    expect(source).toContain('onModels: (models, cliVersion, program) => (cliVersion ? rememberCodexAccountModels(models, program.executable, cliVersion) : undefined),');
    // v0.9.97: with managed Codex selected, the list comes from its admitted start, after the consent with its program.
    expect(refresh).toMatch(/runtime\.resolver\.startTransient\(\{\s*provider: 'codex-cli',\s*beforeStart: \(executable\) => \{\s*if \(!background\) return codexEgressGate\(undefined, 'Agent Builder model loader', executable\);/);
    expect(refresh).toContain("if (!background.isCurrent() || !codexEgressConsent.has('api.openai.com', canonicalCodexExecutablePath(executable))) throw new CodexSelectionChangedError();");
    // An external program runs for its checks only once it is qualified or chosen.
    const select = body('async function configuredOrChosenCodexExecutable(');
    expect(select).toMatch(/const resolved = await cliRuntimeHost\(\)\.resolver\.resolveExternalTransient\(\{ provider: 'codex-cli' \}\);\s*const program = resolved\.physical;\s*const stamp = cliProgramStamp\(program\) \?\? '';\s*const version = await verifyCodexCli\(program, process\.env, resolved\.codexLaunch\);/);
    expect(select).toContain('...(resolved.codexLaunch ? { codexLaunch: resolved.codexLaunch } : {})');
    expect(select).toContain('codexLaunchPlanResolver(closure, cliRuntimeHost().hasher)');
  });

  it('captures the Codex selection before its first check, and finds it stale after any change', async () => {
    let setting = 'C:\\npm\\codex.exe';
    const stamps = new Map([['C:\\npm\\codex.exe', 'A'], ['C:\\other\\codex.exe', 'B']]);
    const recorded: unknown[] = [];
    const state = {
      configuredSetting: () => setting,
      // npm's launcher resolves to the program beside it.
      configuredCodexCliPath: () => setting.replace(/\.cmd$/, '.exe'),
      cliProgramStamp: (program: string) => stamps.get(program),
      verifyCodexCli: async () => { setting = 'C:\\other\\codex.exe'; return '0.163.0'; },
      recordCliRuntimeCheck: async (check: unknown) => { recorded.push(check); },
      chooseCliRuntime: async () => { throw new Error('not chosen when configured'); },
      cliRuntimePort: () => undefined,
      hostShutdown: { started: false },
      workspaceBinding: { isStale: () => false },
      sameHostPath: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
      process: { env: {} },
      cliRuntimeHost: () => ({ resolver: { resolveExternalTransient: async () => ({ physical: setting.replace(/\.cmd$/, '.exe') }) } }),
    };
    const api = compiled(['async function configuredOrChosenCodexExecutable(', 'function codexSelectionCurrent('],
      ['configuredOrChosenCodexExecutable', 'codexSelectionCurrent'], state);
    const selection = await api.configuredOrChosenCodexExecutable();
    // The selection is what was configured when the check began, not what the setting became during it.
    expect(selection).toEqual({ setting: 'C:\\npm\\codex.exe', program: 'C:\\npm\\codex.exe', version: '0.163.0', stamp: 'A' });
    expect(api.codexSelectionCurrent(selection)).toBe(false);
    setting = 'C:\\npm\\codex.exe';
    expect(api.codexSelectionCurrent(selection)).toBe(true);
    // Another setting is another selection, even when it starts the same program.
    setting = 'C:\\npm\\codex.cmd';
    expect(api.codexSelectionCurrent(selection)).toBe(false);
    setting = 'C:\\npm\\codex.exe';
    stamps.set('C:\\npm\\codex.exe', 'replaced in place');
    expect(api.codexSelectionCurrent(selection)).toBe(false);
    stamps.set('C:\\npm\\codex.exe', 'A');
    state.hostShutdown.started = true;
    expect(api.codexSelectionCurrent(selection)).toBe(false);
    state.hostShutdown.started = false;
    state.workspaceBinding.isStale = () => true;
    expect(api.codexSelectionCurrent(selection)).toBe(false);
    expect(recorded).toEqual([expect.objectContaining({ program: 'C:\\npm\\codex.exe', version: '0.163.0', stamp: 'A' })]);
  });

  it('runs the whole refresh: a selection changed during its checks, consent or a closing window starts no App Server', async () => {
    const A = 'C:\\npm\\codex.exe';
    const B = 'C:\\other\\codex.exe';
    const refresh = (hooks: { onVerify?: () => void; onConsent?: () => void; onPrepare?: () => void; codexLaunch?: CodexLaunchPlanResolver }) => {
      let setting = A;
      const did: string[] = [];
      const state = {
        // extension.ts state and helpers the three functions read
        connectionIdForProviderId: () => 'codex-cli', effectiveConnectionRegistry: {},
        connectionProfile: () => ({ availability: 'available', catalogKind: 'codex-cli' }),
        refreshCodexModels,
        configuredSetting: () => setting, configuredCodexCliPath: () => setting,
        cliProgramStamp: (program: string) => `stamp of ${program}`,
        verifyCodexCli: async (program: string, _env: unknown, launch?: CodexLaunchPlanResolver) => { expect(launch).toBe(hooks.codexLaunch); did.push(`check ${program}`); hooks.onVerify?.(); return '0.163.0'; },
        recordCliRuntimeCheck: async () => undefined,
        chooseCliRuntime: async () => undefined, cliRuntimePort: () => undefined,
        codexEgressGate: async (_pending: unknown, _requester: string, program: string) => { did.push(`consent ${program}`); hooks.onConsent?.(); },
        // As the real loader: it prepares its folder, then asks right before it spawns.
        loadCodexAccountModels: async (deps: { binaryPath: string; assertCurrent: () => void; codexLaunch?: CodexLaunchPlanResolver }) => {
          expect(deps.codexLaunch).toBe(hooks.codexLaunch);
          hooks.onPrepare?.();
          deps.assertCurrent();
          did.push(`App Server ${deps.binaryPath}`);
          return [{ id: 'm', name: 'M', vision: false, isDefault: true }];
        },
        rememberCodexAccountModels: async (_models: unknown, program: string, version: string) => { did.push(`save ${program} ${version}`); },
        agentBuilderListModels: async () => [],
        extensionContext: { globalStorageUri: { fsPath: 'C:\\storage' } },
        vscode: { workspace: { workspaceFolders: [] } }, path: { join: (...parts: string[]) => parts.join('\\') },
        unodeVersion: 'test', process: { env: {} },
        hostShutdown: { started: false }, workspaceBinding: { isStale: () => false },
        sameHostPath: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
        set: (value: string) => { setting = value; },
        // External Codex, already chosen: the resolver hands back the configured program and starts nothing.
        cliRuntimeHost: () => ({ resolver: { resolveExternalTransient: async () => ({ physical: setting, codexLaunch: hooks.codexLaunch }) } }),
        managedChoice: () => ({ kind: 'external' }),
        CodexSelectionChangedError: Error,
      };
      const api = compiled(['async function loadCodexModelsForPicker(', 'async function configuredOrChosenCodexExecutable(', 'function codexSelectionCurrent('],
        ['loadCodexModelsForPicker'], state);
      return { run: () => api.loadCodexModelsForPicker('codex'),
        runBackground: (isCurrent: () => boolean) => api.loadCodexModelsForPicker('codex', {
          selection: { setting: A, program: A, version: '0.163.0', stamp: `stamp of ${A}` }, isCurrent,
        }), did, state };
    };

    const unchanged = refresh({});
    expect((await unchanged.run()).message).toBe('1 model loaded from Codex 0.163.0.');
    expect(unchanged.did).toEqual([`check ${A}`, `consent ${A}`, `App Server ${A}`, `save ${A} 0.163.0`]);

    const background = refresh({});
    expect((await background.runBackground(() => true)).message).toBe('1 model loaded from Codex 0.163.0.');
    expect(background.did).toEqual([`App Server ${A}`, `save ${A} 0.163.0`]);
    let grantCurrent = true;
    const revoked = refresh({ onPrepare: () => { grantCurrent = false; } });
    await revoked.runBackground(() => grantCurrent);
    expect(revoked.did).toEqual([]);

    // The POSIX npm selection carries the same captured launch-plan resolver through check and discovery.
    // The loader owns invoking it and launching Node; no actual CLI is used by this wiring fixture.
    const codexLaunch = Object.assign(vi.fn(async () => ({ executable: '/fixture/node', args: ['/fixture/codex.js'], shell: false as const })), { version: '0.163.0' });
    const npm = refresh({ codexLaunch });
    expect((await npm.run()).message).toBe('1 model loaded from Codex 0.163.0.');
    expect(npm.did).toEqual(unchanged.did);

    const duringCheck = refresh({ onVerify: () => duringCheck.state.set(B) });
    expect((await duringCheck.run()).message).toMatch(/^The Codex CLI selection changed, or the window began closing, before App Server started\./);
    expect(duringCheck.did).toEqual([`check ${A}`]);

    const duringConsent = refresh({ onConsent: () => duringConsent.state.set(B) });
    await duringConsent.run();
    expect(duringConsent.did).toEqual([`check ${A}`, `consent ${A}`]);

    const closing = refresh({ onConsent: () => { closing.state.hostShutdown.started = true; } });
    await closing.run();
    expect(closing.did).toEqual([`check ${A}`, `consent ${A}`]);

    const rootChanged = refresh({ onVerify: () => { rootChanged.state.workspaceBinding.isStale = () => true; } });
    await rootChanged.run();
    expect(rootChanged.did).toEqual([`check ${A}`]);

    for (const [name, change] of [
      ['selection', (state: any) => state.set(B)],
      ['closing window', (state: any) => { state.hostShutdown.started = true; }],
      ['changed workspace', (state: any) => { state.workspaceBinding.isStale = () => true; }],
      ['replaced file', (state: any) => { state.cliProgramStamp = () => 'another file'; }],
    ] as const) {
      const duringPreparation = refresh({ onPrepare: () => change(duringPreparation.state) });
      expect((await duringPreparation.run()).message, name).toMatch(/before App Server started\. Nothing was started or saved\./);
      expect(duringPreparation.did, name).toEqual([`check ${A}`, `consent ${A}`]);
    }
  });

  it('keeps a check only for the program file that was checked, and shows nothing for a changed one', async () => {
    const stamps = new Map([['C:\\npm\\codex.exe', 'A']]);
    const state = {
      cliRuntimeChecks: [] as unknown[],
      cliProgramStamp: (program: string) => stamps.get(program),
      sameHostPath: (a: string, b: string) => a.toLowerCase() === b.toLowerCase(),
      extensionContext: { globalState: { update: async () => undefined } },
      CLI_RUNTIME_CHECKS_KEY: 'test',
      SettingsPanel: { refreshCurrent: () => undefined },
    };
    const api = compiled(['function lastCliRuntimeCheck(', 'function cliRuntimeCheckOutdated(', 'async function recordCliRuntimeCheck('],
      ['lastCliRuntimeCheck', 'cliRuntimeCheckOutdated', 'recordCliRuntimeCheck'], state);
    const check = { provider: 'codex-cli', program: 'C:\\npm\\codex.exe', version: '0.163.0', checkedAt: '2026-10-18T12:00:00.000Z' };
    // A check of a file that changed before it was recorded is not kept.
    await api.recordCliRuntimeCheck({ ...check, stamp: 'before' });
    expect(state.cliRuntimeChecks).toEqual([]);
    expect(api.lastCliRuntimeCheck('codex-cli', 'C:\\npm\\codex.exe')).toBeUndefined();
    expect(api.cliRuntimeCheckOutdated('codex-cli', 'C:\\npm\\codex.exe')).toBe(false);
    await api.recordCliRuntimeCheck({ ...check, stamp: 'A' });
    expect(api.lastCliRuntimeCheck('codex-cli', 'C:\\npm\\codex.exe')).toMatchObject({ version: '0.163.0' });
    expect(api.cliRuntimeCheckOutdated('codex-cli', 'C:\\npm\\codex.exe')).toBe(false);
    stamps.set('C:\\npm\\codex.exe', 'updated by npm');
    expect(api.lastCliRuntimeCheck('codex-cli', 'C:\\npm\\codex.exe')).toBeUndefined();
    expect(api.cliRuntimeCheckOutdated('codex-cli', 'C:\\npm\\codex.exe')).toBe(true);
    // The cached Codex list is offered only for a program whose current file was checked.
    expect(body('function cachedCodexAccountModels(')).toMatch(/const measured = program \? lastCliRuntimeCheck\('codex-cli', program\)\?\.version : undefined;\s*if \(!measured\) return \[\];/);
  });

  it('starts no CLI check without its own folder, and the update terminal opens none', async () => {
    const probe = vi.fn(async () => ({ code: 0, signal: null, output: '2.1.302 (Claude Code)' }));
    const refuse = () => { throw new Error('UnodeAi could not prepare its folder for CLI programs (EPERM). Nothing was started.'); };
    const state = {
      runCliProbe: probe, runCodexCliProbe: probe, killProcessTree: vi.fn(), resolveHostProgram: vi.fn(), cliCheckFolder: refuse,
      CLAUDE_CHECK_CREDENTIAL_KEYS: [], parseClaudeCliVersion: () => '2.1.302', process: { env: {} },
    };
    const api = compiled(['async function checkClaudeCliVersion(', 'async function runCodexCli('], ['checkClaudeCliVersion', 'runCodexCli'], state);
    await expect(api.checkClaudeCliVersion('C:\\bin\\claude.exe', false)).rejects.toThrow(/Nothing was started/);
    await expect(api.runCodexCli('C:\\npm\\codex.exe', ['--version'], {})).rejects.toThrow(/Nothing was started/);
    expect(probe).not.toHaveBeenCalled();

    state.cliCheckFolder = () => 'D:\\profile\\cli-runtime-check';
    expect(await api.checkClaudeCliVersion('C:\\bin\\claude.exe', false)).toBe('2.1.302');
    expect(probe.mock.calls[0][4]).toMatchObject({ cwd: 'D:\\profile\\cli-runtime-check', shell: false });

    const created = vi.fn();
    const notices: string[] = [];
    const terminal = compiled(['function typeCliUpdateInTerminal('], ['typeCliUpdateInTerminal'], {
      CLI_PROVIDER_LABEL: { 'codex-cli': 'Codex CLI' }, cliCheckFolder: refuse, outputChannel: { warn: vi.fn() },
      showResultNotice: (_kind: string, message: string) => { notices.push(message); },
      vscode: { window: { createTerminal: created } },
    });
    terminal.typeCliUpdateInTerminal('codex-cli', 'npm install -g @openai/codex@latest', 'C:\\Windows\\System32\\cmd.exe');
    expect(created).not.toHaveBeenCalled();
    expect(notices).toEqual(['Could not open the update terminal. Choose Copy the update command.']);
  });

  it('copies the update command, or types it in a terminal without pressing Enter, and runs none', () => {
    const instructions = body('async function showCliUpdateInstructions(');
    expect(instructions).toContain('await vscode.env.clipboard.writeText(copied);');
    expect(instructions).toContain('typeCliUpdateInTerminal(provider, typed, shellPath, inline);');
    // The command is written for the shell the terminal is started with.
    expect(instructions).toMatch(/const shellPath = vscode\.env\.shell;\s*const shell = cliTerminalShell\(shellPath\);/);
    expect(instructions).not.toMatch(/sendText|createTerminal|spawn\(|exec\(/);
    const terminal = body('function typeCliUpdateInTerminal(');
    // Typed, never sent with Enter; started in UnodeAi's own folder, with the shell the command was written for.
    expect(terminal).toContain('terminal.sendText(line, false);');
    expect(terminal.match(/sendText\(/g)).toHaveLength(1);
    expect(terminal).toContain('cwd = cliCheckFolder();');
    expect(terminal).toContain('vscode.window.createTerminal({ name, cwd, shellPath, isTransient: true });');
    expect(terminal).not.toMatch(/spawn\(|exec\(|executeCommand\(/);
    expect(source.split('typeCliUpdateInTerminal(').length - 1).toBe(2);
  });

  it('reports each source-specific external CLI update handoff and detects a stale picker', async () => {
    const copy = vi.fn(async () => {});
    const sendText = vi.fn();
    const openExternal = vi.fn(async () => true);
    const showResultNotice = vi.fn();
    let current = true;
    let action = '';
    const pick = vi.fn(async (items: Array<{ action: string }>) => {
      if (action === 'stale') current = false;
      return items.find(item => item.action === (action === 'stale' ? 'copy' : action));
    });
    const api = compiled(
      ['async function showCliUpdateInstructions(', 'function typeCliUpdateInTerminal('], ['showCliUpdateInstructions'], {
        vscode: {
          workspace: { isTrusted: true }, Uri: { parse: (url: string) => url },
          env: { shell: 'fixture-shell', clipboard: { writeText: copy }, openExternal },
          window: { showQuickPick: pick, createTerminal: () => ({ show() {}, sendText }) },
        },
        cliProviderForConnection: () => 'codex-cli', CLI_PROVIDER_LABEL: { 'codex-cli': 'Codex CLI' },
        cliSettingsSelection: () => ({ program: 'fixture-program', source: 'npm global install' }),
        cliSelectionCurrent: () => current, lastCliRuntimeCheck: () => ({ version: '0.169.0' }),
        cliUpdateInstructions: () => ({ summary: 'Use npm.', docsUrl: 'https://example.test/update', update: {} }),
        lookUpLatestCliVersion: async () => ({ note: 'Latest published on npm.', version: '0.172.0' }),
        cliTerminalShell: () => 'posix', renderCliUpdateCommand: () => 'npm install -g @openai/codex@latest',
        cliCheckFolder: () => 'neutral-fixture', sessionManager: { getAll: () => [] }, showResultNotice,
        STALE_PROVIDER_ACTION: { kind: 'stale' }, CANCELLED_PROVIDER_ACTION: { kind: 'cancelled', text: 'Cancelled.' },
      },
    );
    const click = (picked: string) => { action = picked; return api.showCliUpdateInstructions('codex', 12, true); };
    await expect(click('copy')).resolves.toMatchObject({ kind: 'ok', text: 'Copied the update command.' });
    expect(copy).toHaveBeenCalledExactlyOnceWith('npm install -g @openai/codex@latest');
    await expect(click('terminal')).resolves.toMatchObject({ kind: 'ok', text: 'Press Enter in the terminal to run the update.' });
    expect(sendText).toHaveBeenCalledExactlyOnceWith('npm install -g @openai/codex@latest', false);
    await expect(click('docs')).resolves.toMatchObject({ kind: 'ok', text: 'Opened the update instructions.' });
    await expect(click('')).resolves.toEqual({ kind: 'cancelled', text: 'Cancelled.' });
    await expect(click('stale')).resolves.toMatchObject({ kind: 'stale' });
    expect(copy).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://example.test/update');
    expect(showResultNotice).not.toHaveBeenCalled();
  });

  it('looks up the latest version only through the metadata consent and its gated fetch, never at activation', () => {
    const lookup = body('async function lookUpLatestCliVersion(');
    const consent = lookup.indexOf('await requestMetadataConsent(');
    const allowed = lookup.indexOf('if (!hasMetadataConsent(CLI_LATEST_HOST)) {');
    const request = lookup.indexOf('await metadataFetch(cliLatestVersionUrl(provider)');
    expect(consent).toBeGreaterThan(0);
    expect(allowed).toBeGreaterThan(consent);
    expect(request).toBeGreaterThan(allowed);
    expect(lookup).toContain("purposes: ['cli-version'], authenticated: false");
    expect(lookup).toContain('signal: controller.signal, redirect: \'error\'');
    expect(lookup).toContain('readBoundedText(response, CLI_LATEST_LIMITS.bytes)');
    expect(lookup).not.toMatch(/[^\w.]fetch\(|globalThis/);
    // The legacy chooser, managed and external Checks, and Update all use the same lookup.
    expect(source.split('lookUpLatestCliVersion(').length - 1).toBe(5);
    expect(body('function cliRuntimePort(')).toContain("latest: () => latestLookup === 'skip' ? Promise.resolve({ note:");
    expect(body('function cliRuntimePort(')).toContain("lookUpLatestCliVersion(provider, 'Choose program', current)");
    expect(body('async function chooseMissingCliProgram(')).toContain("'skip')");
    expect(body('async function chooseCliExecutable(')).toContain("cliRuntimePort(provider, undefined, 'ask', current)");
    expect(body('async function showCliUpdateInstructions(')).toContain("await lookUpLatestCliVersion(provider, 'Update…', stillCurrent);");
    expect(body('async function checkManagedSettingsCli(')).toContain("lookUpLatestCliVersion(provider, 'Settings CLI Check', () => cliSelectionCurrent(provider, generation))");
    expect(body('export async function activate(')).not.toMatch(/lookUpLatestCliVersion|cliLatestVersionUrl/);
  });

  it('keeps only a valid looked-up version per CLI, and offers an update only when a check found an older program', () => {
    const restore = new Function(
      `${ts.transpileModule(body('function restoreCliLatestVersions('), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}; return restoreCliLatestVersions;`,
    )() as (value: unknown) => Record<string, unknown>;
    const at = '2026-10-18T09:31:00.000Z';
    expect(restore({ 'claude-cli': { version: '2.1.302', checkedAt: at }, 'codex-cli': { version: '0.163.0', checkedAt: at } }))
      .toEqual({ 'claude-cli': { version: '2.1.302', checkedAt: at }, 'codex-cli': { version: '0.163.0', checkedAt: at } });
    expect(restore({
      'claude-cli': { version: '2.1.303-beta.1', checkedAt: at },
      'codex-cli': { version: '0.163.0', checkedAt: 'yesterday' },
      'other-cli': { version: '1.0.0', checkedAt: at },
    })).toEqual({});
    expect(restore(undefined)).toEqual({});
    expect(restore('0.163.0')).toEqual({});

    expect(body('async function chooseCliExecutable(')).toContain(
      'if (choiceStillSelected && choice?.latest && compareCliVersions(choice.version, choice.latest) === -1) {');
    expect(body('async function chooseCliExecutable(')).toContain('void offerCliUpdate(provider, choice.version, choice.latest, chosenGeneration);');
    expect(body('function cliRuntimeStatus(')).toContain(
      'behindLatest: !!check && !!latest && compareCliVersions(check.version, latest.version) === -1,');
    expect(body('async function activateWithAdminPolicy(')).toContain(
      'cliLatestVersions = restoreCliLatestVersions(context.globalState.get<unknown>(CLI_LATEST_VERSIONS_KEY));');
  });

  it('offers the repair once for a classified provider error, beside the failed turn, and resends nothing', () => {
    const notice = body('function cliRuntimeFailureNotice(');
    expect(notice).toContain('classifyCliRuntimeFailure(provider, text)');
    expect(notice).toMatch(/if \(!offeredCliRepairs\.has\(key\)\)/);
    expect(notice).not.toMatch(/sessionManager\.(send|start|restart)\(/);
    expect(source).toMatch(/const runtimeNotice = replyIsError \? cliRuntimeFailureNotice\(msg\.from, replyText, msg\.id\) : undefined;/);
  });
});

/*
 * v0.9.106 (first use; Codex's audit of 9c006e15): the first-task screen's Claude CLI check, as the host wires it. The
 * local checks run without Claude's credential variables, but a Claude task inherits its environment and Claude Code
 * signs in with such a variable. A variable present in the environment a new agent gets (the backend's own resolveEnv)
 * makes the connection ready, confirmed by the first task; with none, a signed-out status still asks for the login.
 */
describe('the first-task Claude CLI check and an inherited credential', () => {
  const MARKER = 'synthetic-claude-credential-0f3a';
  function readinessWith(env: Record<string, string>) {
    const logs: string[] = [];
    const probe = vi.fn(async (_program: string, args: string[], probeEnv: Record<string, string | undefined>, _stop: unknown, options: { credentialKeys: string[] }) => {
      // The local status probe is asked without the credential variables, as the host strips them.
      const stripped = Object.keys(probeEnv).some((key) => options.credentialKeys.includes(key.toUpperCase()));
      expect(stripped).toBe(false);
      return { code: args[0] === 'auth' ? 1 : 0, output: args[0] === 'auth' ? '{"loggedIn":false,"authMethod":"none"}' : '2.1.326 (Claude Code)' };
    });
    const state: Record<string, unknown> = {
      process: { env, platform: process.platform }, mergeEnvironment,
      config: undefined,
      AgentConfigBuilder, providerRefForConnectionId, routeForConnectionId, agentRouteFromLegacyConfig, apiKeySecretNameForRoute,
      effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY, connectionProfile,
      secrets: { get: async () => undefined },
      currentClaudeLaunch: () => ({ executable: 'claude', shell: false }),
      checkClaudeCliVersion: async () => '2.1.326',
      ClaudeCliCheckError, hasInheritedCredential, parseClaudeAuthStatus,
      CLAUDE_CHECK_CREDENTIAL_KEYS: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
      // The real probe strips the credential keys; this stand-in strips them the same way before answering.
      runCliProbe: (program: string, args: string[], probeEnv: Record<string, string | undefined>, stop: unknown, options: { credentialKeys: string[] }) => {
        const clean = Object.fromEntries(Object.entries(probeEnv).filter(([key]) => !options.credentialKeys.includes(key.toUpperCase())));
        return probe(program, args, clean, stop, options);
      },
      killProcessTree: vi.fn(), resolveHostProgram: vi.fn(), cliCheckFolder: () => '/tmp/cli-check',
      outputChannel: { info: (line: string) => logs.push(line), warn: (line: string) => logs.push(line), error: (line: string) => logs.push(line) },
    };
    const api = compiled(['async function resolveEnv(', 'async function firstUseClaudeEnvironment(', 'async function checkClaudeCliForFirstUse('],
      ['resolveEnv', 'firstUseClaudeEnvironment', 'checkClaudeCliForFirstUse'], state);
    const readiness = firstUseReadiness({ connectionId: 'claude-cli', implicitDefault: false }, {
      profile: (id) => connectionProfile(id, BUILTIN_CONNECTION_REGISTRY),
      keySource: async () => undefined,
      codexPreflight: async () => {},
      claudeCheck: api.checkClaudeCliForFirstUse,
      detectedClis: () => [],
    });
    return { readiness, probe, logs };
  }

  it('a credential variable the task inherits makes the connection ready, confirmed by the first task, without showing it', async () => {
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      const { readiness, probe, logs } = readinessWith({ PATH: '/usr/bin', [name]: MARKER });
      const result = await readiness;
      // v0.9.106: the check also carries the version `claude --version` reported.
      expect(result, name).toEqual({ ready: true, version: expect.any(String),
        note: 'The Claude CLI uses the credential set in your environment; it is confirmed when the first task starts.' });
      // The status of a stripped environment was not asked, and nothing carries the value.
      expect(probe.mock.calls.some((call) => call[1][0] === 'auth')).toBe(false);
      expect(JSON.stringify([result, logs, probe.mock.calls])).not.toContain(MARKER);
    }
  });

  it('with no credential variable, a signed-out status still gives the login repair', async () => {
    const { readiness, probe } = readinessWith({ PATH: '/usr/bin', ANTHROPIC_API_KEY: '   ' });
    expect(await readiness).toMatchObject({ ready: false, repair: { action: { kind: 'cli-login', command: 'claude auth login' } } });
    expect(probe.mock.calls.some((call) => call[1].join(' ') === 'auth status --json')).toBe(true);
  });
});


it('S2 discards a delayed official lookup for a changed selection before storing or rendering the result', async () => {
  let selection = 'first fixture';
  let finish!: (value: string) => void;
  const delayed = new Promise<string>(resolve => { finish = resolve; });
  const readBoundedText = vi.fn(() => delayed);
  const update = vi.fn(async () => undefined);
  const refreshCurrent = vi.fn();
  const state = {
    CLI_PROVIDER_LABEL: { 'claude-cli': 'Claude CLI' },
    CLI_LATEST_REUSE_MS: 600000, CLI_LATEST_HOST: 'registry.npmjs.org',
    CLI_LATEST_LIMITS: { timeoutMs: 10000, bytes: 1000 },
    cliLatestVersions: {}, requestMetadataConsent: async () => undefined,
    hasMetadataConsent: () => true, metadataFetch: async () => ({ ok: true }),
    cliLatestVersionUrl: () => 'fixture-metadata', parseNpmLatestVersion: (_provider: string, value: string) => value,
    readBoundedText, extensionContext: { globalState: { update } }, CLI_LATEST_VERSIONS_KEY: 'fixture',
    SettingsPanel: { refreshCurrent },
    vscode: { ProgressLocation: { Window: 1 }, window: { withProgress: async (_options: unknown, run: () => Promise<string>) => run() } },
  };
  const api = compiled(['async function lookUpLatestCliVersion('], ['lookUpLatestCliVersion'], state);
  const pending = api.lookUpLatestCliVersion('claude-cli', 'fixture', () => selection === 'first fixture');
  await vi.waitFor(() => expect(readBoundedText).toHaveBeenCalledOnce());
  selection = 'second fixture';
  finish('9.9.9');
  expect(await pending).toEqual({ note: 'The selected program changed; check again.' });
  expect(state.cliLatestVersions).toEqual({});
  expect(update).not.toHaveBeenCalled();
  expect(refreshCurrent).not.toHaveBeenCalled();
});

it('S2 explicit Check still consults the existing lookup for managed Codex', async () => {
  const lookUpLatestCliVersion = vi.fn(async () => ({ note: 'fixture' }));
  const selection = { managed: true, policy: 'Off (manual checks and updates)' };
  const state = {
    cliProviderForConnection: () => 'codex-cli', cliSelectionCurrent: () => true,
    cliSettingsSelection: () => selection, cliChecking: new Map(), cliEditing: new Set(),
    SettingsPanel: { refreshCurrent: vi.fn() }, lookUpLatestCliVersion, showResultNotice: vi.fn(),
  };
  const api = compiled(['async function checkManagedSettingsCli('], ['checkManagedSettingsCli'], state);
  expect(await api.checkManagedSettingsCli('codex', 1)).toEqual({ kind: 'error', text: "Couldn't look up the latest Codex CLI version." });
  expect(lookUpLatestCliVersion).toHaveBeenCalledWith('codex-cli', 'Settings CLI Check', expect.any(Function));
  expect(state.cliChecking.size).toBe(0);
  expect(state.cliEditing.size).toBe(0);
});


it('S2 a completed metadata-only Check cannot unlock a newer selection editor', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const lookUpLatestCliVersion = vi.fn(async () => { await pending; return { note: 'fixture' }; });
  const state = {
    cliProviderForConnection: () => 'codex-cli', cliSelectionCurrent: () => true,
    cliSettingsSelection: () => ({ managed: true, program: undefined }), cliChecking: new Map(), cliEditing: new Set<string>(),
    SettingsPanel: { refreshCurrent: vi.fn() }, lookUpLatestCliVersion, showResultNotice: vi.fn(),
  };
  const api = compiled(['async function checkManagedSettingsCli('], ['checkManagedSettingsCli'], state);
  const old = api.checkManagedSettingsCli('codex', 1);
  await vi.waitFor(() => expect(lookUpLatestCliVersion).toHaveBeenCalledOnce());
  state.cliEditing.add('codex-cli');
  finish();
  await old;
  expect(state.cliEditing.has('codex-cli')).toBe(true);
});

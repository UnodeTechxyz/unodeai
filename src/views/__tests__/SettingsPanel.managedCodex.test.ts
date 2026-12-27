import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  window: {
    createWebviewPanel: vi.fn(() => {
      const webview = {
        cspSource: 'vscode-webview:',
        html: '',
        onDidReceiveMessage: (callback: (message: unknown) => Promise<void>) => { state.onMessage = callback; return { dispose: () => {} }; },
        postMessage: vi.fn(),
      };
      const panel = { webview, onDidDispose: () => ({ dispose: () => {} }), dispose: () => {}, reveal: vi.fn() };
      state.panel = panel;
      return panel;
    }),
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
    showErrorMessage: vi.fn().mockResolvedValue(undefined),
  },
}));


import { SettingsPanel, type ManagedCodexCardView, type ProviderActionOutcome, type SettingsPanelDeps } from '../SettingsPanel';
import { ManagedCodexActions } from '../../host/managedCodexActions';
import type { ManagedCodexHost } from '../../host/cliRuntimeHost';
import { ManagedCodexStore } from '../../host/managedCli/managedCodexStore';
import type { CardTask } from '../../host/managedCli/qualify/cardState';
import { FakeWorld } from '../../host/managedCli/__tests__/fakeStoresQualify';
import { codexEntry, enrolledWorld, HOST, keyOf, seedVersion, testPolicy } from '../../host/managedCli/__tests__/qualifyFixtures';
import { bootWebviewScript } from './support/webviewBoot';

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
});

const cli = (providerId: string, authKind: string) => ({
  providerId, connectionId: authKind, revision: 1, name: providerId, hasApiKey: false, canManageApiKey: false, authKind,
  catalogKind: authKind, billingKind: 'cli-account', availability: 'available',
  presentation: { runtimeLabel: providerId, billingLabel: 'account', setup: { kind: 'cli', actionLabel: 'Set up', loginCommand: 'login' } },
});
const reply = (command: string) => state.panel.webview.postMessage.mock.calls.map(([msg]: [any]) => msg).filter((msg: any) => msg.command === command);

async function open(card: ManagedCodexCardView | undefined) {
  const action = vi.fn<NonNullable<SettingsPanelDeps['managedCodexAction']>>();
  SettingsPanel.createOrShow({} as any, {
    bridge: { getSnapshot: async () => ({ providers: [cli('anthropic', 'claude-cli'), cli('codex', 'codex-cli')], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
    cliUpdateRow: id => ({
      identity: id, generation: 12, settingValue: id, origin: 'configured', managed: id === 'codex' && card?.selection === 'managed',
      policy: 'Manual', state: 'unknown', editing: false, running: [], canUpdate: false, checked: { source: 'check' },
      installed: { source: 'installed' }, latestOfficial: { source: 'npm' }, latestSupported: { source: 'policy' },
      managedCard: id === 'codex' ? card : undefined,
    }),
    managedCodexAction: action,
  });
  await vi.waitFor(() => expect(state.panel.webview.html).toContain('provider:codex'));
  return { action, html: state.panel.webview.html as string };
}

function markup(html: string) {
  return Array.from(html.matchAll(/<(button|input)\b([^>]*(?:data-managed-action="[^"]+"|data-command="cliCheck")[^>]*)(?:>([^<]*)<\/button>|>)/g), match => {
    const [, type, attrs, label] = match;
    return {
      tagName: type.toUpperCase(), textContent: label ?? '', disabled: /\bdisabled\b/.test(attrs),
      inDetails: html.lastIndexOf('<details', match.index) > html.lastIndexOf('</details>', match.index),
      dataset: Object.fromEntries(Array.from(attrs.matchAll(/data-([\w-]+)(?:="([^"]*)")?/g),
        ([, name, value]) => [name.replace(/-([a-z])/g, (_match, char) => char.toUpperCase()), value ?? ''])),
    };
  });
}

function scriptPage(html: string) {
  const controls = markup(html);
  const line = { textContent: '' };
  const report = { hidden: true, dataset: {} };
  const card = {
    dataset: { providerSection: 'provider:codex' },
    getBoundingClientRect: () => ({ top: 0, bottom: 0 }),
    querySelectorAll: (selector: string) => selector === '[data-provider-action]' ? controls : [],
    querySelector: (selector: string) => selector === '[data-provider-result]' ? line : selector === '[data-provider-report]' ? report : null,
    focus() {},
  };
  let sequence = 0;
  const page = bootWebviewScript(html, {
    document: { querySelectorAll: selector => selector === '#providers > [data-provider-section]' ? [card] : [] },
    window: { crypto: { randomUUID: () => 'managed-' + ++sequence } },
  });
  return {
    controls, line,
    click(control: typeof controls[number]) {
      const preventDefault = vi.fn();
      const element = Object.assign(control, { closest: () => card });
      const target = { closest: (selector: string) => selector === (control.tagName === 'INPUT' ? 'input[data-managed-action]' : 'button[data-command]') ? element : null };
      for (const listener of page.listeners.click) listener({ target, preventDefault });
      if (control.tagName === 'INPUT') expect(preventDefault).toHaveBeenCalledOnce();
      return page.postedMessages.at(-1);
    },
    deliver(msg: unknown) { for (const listener of page.listeners.message) listener({ data: msg }); },
  };
}

const OLD = codexEntry({ version: '0.163.0' });
const NEW = codexEntry({ version: '0.164.0' });
const MANAGED = ['use-external', 'update-now', 'reset'];

function project(stateName: string) {
  const enrolled = enrolledWorld({ selection: stateName === 'external-selected' ? 'external' : 'managed', autoMode: stateName === 'external-selected' });
  const { ref } = enrolled;
  const world = ['fresh', 'reset', 'unreadable', 'suspended-unreadable'].includes(stateName) ? new FakeWorld() : enrolled.world;
  const control = world.control();
  const instances = world.instance();
  const store = new ManagedCodexStore({ control, instances });
  const managed = { control, instances, store, policy: testPolicy([OLD, NEW]), storeRefusal: () => undefined } as unknown as ManagedCodexHost;
  const actions = new ManagedCodexActions(managed, { ask: async () => undefined, refresh() {}, formatTime: iso => iso });
  switch (stateName) {
    case 'reset': world.writeControl('increase', record => record); break;
    case 'unreadable': world.controlUnusable = { reason: 'control-unreadable', detail: 'invalid record' }; break;
    case 'suspended-unreadable': world.suspension = { kind: 'unreadable' }; break;
    case 'suspended': world.suspension = { kind: 'readable', reason: 'paused in the fixture', decidedAt: world.now() }; break;
    case 'behind-floor': world.writeControl('reduction', record => record); world.loseNewestControlGeneration(); break;
    case 'active': seedVersion(enrolled, OLD, { active: true, probe: true, consent: true }); break;
    case 'verified': seedVersion(enrolled, NEW); break;
    case 'ready-blocked': seedVersion(enrolled, NEW, { probe: true, consent: true }); break;
    case 'bad': seedVersion(enrolled, NEW, { disabled: [{ reason: 'policy-bad', detail: 'policy rejected the version' }] }); break;
    case 'consent-withdrawn': seedVersion(enrolled, NEW, { disabled: [{ reason: 'consent-withdrawn' }] }); break;
    case 'stop-unconfirmed': seedVersion(enrolled, NEW, { disabled: [{ reason: 'probe-stop-unconfirmed' }] }); break;
    case 'local-bad':
      seedVersion(enrolled, OLD, { lastKnownGood: true, probe: true, consent: true });
      seedVersion(enrolled, NEW, { active: true, disabled: [{ reason: 'local-bad' }] });
      break;
  }
  const tasks: Record<string, CardTask> = {
    checking: { phase: 'checking' }, downloading: { phase: 'downloading', version: NEW.version, host: 'github.com', percent: 42 },
    verifying: { phase: 'verifying', version: NEW.version }, qualifying: { phase: 'qualifying', version: NEW.version },
    elsewhere: { phase: 'elsewhere', since: world.now() }, cancelled: { phase: 'cancelled', version: NEW.version },
    failed: { phase: 'failed', version: NEW.version, failureClass: 'signature', detail: 'untrusted publisher' },
    'store-full': { phase: 'failed', version: NEW.version, failureClass: 'store-full', detail: 'outside the cap' },
    'discovery-failed': { phase: 'discovery-failed', detail: 'could not reach release server' },
  };
  actions.setTask(tasks[stateName]);
  const status = store.status();
  if (stateName === 'store-unavailable' && status.instance) {
    status.instance.view = { kind: 'unusable', reason: 'store-corrupt', detail: 'invalid manifest' };
  }
  if (stateName === 'unopened') status.instance = { storeId: ref.storeId, open: { ok: false, reason: 'missing', detail: 'folder missing' } };
  if (stateName === 'gate-missing' && status.instance) status.instance.admission = 'missing';
  return actions.card(stateName === 'unsupported' ? { os: 'linux', arch: 'x64' } : HOST, status);
}

describe('SettingsPanel managed Codex (v0.9.97)', () => {
  it('shows the state and the offered actions on the Codex card only', async () => {
    const { html } = await open({
      title: 'Paused in every window',
      lines: ['New sessions use the external CLI.', 'Version <0.164.0> is downloaded & checked.'],
      actions: [{ action: 'use-managed-again', label: 'Use managed Codex again' }, { action: 'check-again', label: 'Check again', key: keyOf(NEW) }],
    });
    expect(html.match(/<strong>Managed Codex:<\/strong>/g)).toHaveLength(1);
    expect(html).toContain('<strong>Managed Codex:</strong> Paused in every window<br>New sessions use the external CLI.<br>Version &lt;0.164.0&gt; is downloaded &amp; checked.');
    expect(markup(html).map(item => item.dataset.managedAction)).toEqual(['use-managed-again', 'check-again']);
    expect(html).toContain('data-managed-action="check-again" data-managed-key="' + keyOf(NEW) + '"');
  });

  it('renders no button for an action outside the named list', async () => {
    const { html } = await open({ title: 'Not set up', lines: [], actions: [{ action: 'set-up' as any, label: 'Set up managed Codex' }] });
    expect(markup(html)).toEqual([]);
  });

  it('passes only named actions to the host', async () => {
    const { action } = await open(project('stop-unconfirmed'));
    action.mockResolvedValue({ kind: 'ok', text: 'Checked.' });
    const click = { command: 'providerAction', action: 'managedCodexAction', cardId: 'provider:codex', revision: 1, cliGeneration: '12' };
    await state.onMessage!({ ...click, clickId: 'valid', managedAction: 'check-again', managedKey: keyOf(NEW) });
    await state.onMessage!({ ...click, clickId: 'long', managedAction: 'check-again', managedKey: 'x'.repeat(65) });
    await state.onMessage!({ ...click, clickId: 'nontext', managedAction: 'check-again', managedKey: 7 });
    expect(action).toHaveBeenCalledExactlyOnceWith('check-again', keyOf(NEW), 12, expect.any(Function));
    expect(reply('providerActionResult').map((message: any) => message.kind)).toEqual(['ok', 'denied', 'denied']);
  });

  it('refuses forged managed enrollment through the Providers dispatcher', async () => {
    const { action, html } = await open(project('reset'));
    expect(html).not.toContain('Set up managed Codex');
    await state.onMessage!({ command: 'providerAction', action: 'managedCodexAction', cardId: 'provider:codex',
      clickId: 'forged', revision: 1, cliGeneration: '12', managedAction: 'set-up' });
    expect(action).not.toHaveBeenCalled();
    expect(reply('providerActionResult')).toEqual([expect.objectContaining({ clickId: 'forged', kind: 'denied' })]);
  });

  it('shows nothing for managed Codex where the host offers none', async () => {
    const { html } = await open(undefined);
    expect(html).not.toContain('Managed Codex:');
  });

  it.each([
    { stateName: 'fresh', offered: [], phrase: '' },
    { stateName: 'reset', offered: [], phrase: '' },
    { stateName: 'unsupported', offered: [], phrase: 'Windows x64 only' },
    { stateName: 'unreadable', offered: ['use-external-suspend'], phrase: 'cannot read the record' },
    { stateName: 'suspended-unreadable', offered: [], phrase: 'record of this pause cannot be read' },
    { stateName: 'suspended', offered: ['use-managed-again'], phrase: 'paused in every window' },
    { stateName: 'behind-floor', offered: ['review-settings', 'use-external'], phrase: 'after an unexpected shutdown' },
    { stateName: 'store-unavailable', offered: ['repair-store', 'use-external', 'reset'], phrase: 'invalid manifest' },
    { stateName: 'unopened', offered: ['use-external'], phrase: 'folder missing' },
    { stateName: 'gate-missing', offered: ['use-external'], phrase: 'closed to new work' },
    { stateName: 'external-selected', offered: ['use-managed', 'update-now', 'reset'], phrase: 'set up but not used' },
    { stateName: 'active', offered: MANAGED, phrase: 'New sessions use 0.163.0' },
    { stateName: 'verified', offered: MANAGED, phrase: 'Choose Update now to check and activate it.' },
    { stateName: 'ready-blocked', offered: MANAGED, phrase: 'No managed Codex version can start' },
    { stateName: 'no-version', offered: MANAGED, phrase: 'No managed Codex version is downloaded yet' },
    { stateName: 'checking', offered: MANAGED, phrase: 'Checking the current Codex release' },
    { stateName: 'downloading', offered: MANAGED, phrase: '42 %' },
    { stateName: 'verifying', offered: MANAGED, phrase: 'Checking file hashes' },
    { stateName: 'qualifying', offered: MANAGED, phrase: 'no model request' },
    { stateName: 'elsewhere', offered: MANAGED, phrase: 'In progress in another window' },
    { stateName: 'cancelled', offered: MANAGED, phrase: 'was cancelled' },
    { stateName: 'failed', offered: MANAGED, phrase: 'untrusted publisher' },
    { stateName: 'discovery-failed', offered: MANAGED, phrase: 'could not reach release server' },
    { stateName: 'store-full', offered: MANAGED, phrase: 'store is full' },
    { stateName: 'bad', offered: MANAGED, phrase: 'policy rejected the version' },
    { stateName: 'consent-withdrawn', offered: MANAGED, phrase: 'withdrew your OK' },
    { stateName: 'stop-unconfirmed', offered: [...MANAGED, 'check-again'], phrase: 'could not confirm' },
    { stateName: 'local-bad', offered: [...MANAGED, 'try-again', 'roll-back'], phrase: 'marked 0.164.0 bad' },
  ])('renders and settles the managed Codex controls for $stateName', async ({ stateName, offered, phrase }) => {
    const { action, html } = await open(project(stateName));
    const page = scriptPage(html);
    expect(page.controls.map(item => item.dataset.managedAction).sort()).toEqual([...offered].sort());
    if (phrase) expect(html).toContain(phrase);
    else expect(html).not.toContain('Managed Codex:');
    for (const control of page.controls) {
      const name = control.dataset.managedAction;
      const field = (name === 'use-external' && offered.includes('update-now')) || name === 'use-managed';
      expect(control.tagName).toBe(field ? 'INPUT' : 'BUTTON');
      expect(control.inDetails).toBe(name === 'reset' || stateName === 'external-selected' && name === 'update-now');
      for (const kind of ['ok', 'no-change', 'cancelled', 'stale', 'denied', 'error'] as const) {
        let finish!: (value: ProviderActionOutcome) => void;
        action.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const click = page.click(control);
        expect(control.disabled).toBe(true);
        expect(page.line.textContent).toBe(name === 'update-now' ? 'Updating…' : 'Working…');
        const initial = reply('providerActionResult').length;
        const pending = state.onMessage!(click);
        await state.onMessage!(click);
        expect(reply('providerActionResult')).toHaveLength(initial);
        finish({ kind, text: 'Action completed.' });
        await pending;
        const replies = reply('providerActionResult').slice(initial);
        expect(replies).toHaveLength(1);
        page.deliver(replies[0]);
        expect(control.disabled).toBe(false);
        expect(page.line.textContent).toBe('Action completed.');
      }
    }
  });

  it('posts one terminal reply for Update now after consent progress', async () => {
    const { action, html } = await open(project('no-version'));
    const page = scriptPage(html);
    let finish!: (value: ProviderActionOutcome) => void;
    action.mockImplementationOnce((_action, _key, _generation, progress) => {
      progress('Allowed. Updating…');
      return new Promise(resolve => { finish = resolve; });
    });
    const click = page.click(page.controls.find(item => item.dataset.managedAction === 'update-now')!);
    expect(page.line.textContent).toBe('Updating…');
    const pending = state.onMessage!(click);
    const progress = reply('providerActionProgress');
    expect(progress).toHaveLength(1);
    expect(reply('providerActionResult')).toHaveLength(0);
    page.deliver(progress[0]);
    expect(page.line.textContent).toBe('Allowed. Updating…');
    finish({ kind: 'ok', text: 'Codex 0.164.0 downloaded and verified.' });
    await pending;
    const replies = reply('providerActionResult');
    expect(replies).toHaveLength(1);
    page.deliver(replies[0]);
    page.deliver(progress[0]);
    expect(page.line.textContent).toBe('Codex 0.164.0 downloaded and verified.');
  });
});


it('S2 renders both bound CLI update rows and keeps managed update actions source-specific', async () => {
  const check = vi.fn(async () => ({ kind: 'ok' as const, text: 'Latest published Codex CLI version is 3.0.0.' }));
  const update = vi.fn(async () => {});
  const saveNotices = vi.fn(async (_enabled: boolean) => ({ kind: 'ok' as const, text: 'Saved.' }));
  SettingsPanel.createOrShow({} as any, {
    bridge: { getSnapshot: async () => ({ providers: [cli('anthropic', 'claude-cli'), cli('codex', 'codex-cli')], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
    cliUpdateRow: id => ({
      identity: id, generation: 12, settingValue: id, origin: 'configured', program: id + '-fixture', managed: id === 'codex',
      policy: id === 'codex' ? 'Off (manual checks and updates)' : 'Vendor-managed', state: 'unknown', editing: false,
      checked: { source: 'check' }, installed: { version: '2.0.0', source: 'installed', at: 'install time' },
      running: [{ name: 'Agent', version: '1.0.0', at: 'start time', source: 'pin' }],
      latestOfficial: { version: '3.0.0', source: 'npm', at: 'lookup time' }, latestSupported: { version: '2.0.0', source: 'policy', at: 'qualification time' },
      canUpdate: id !== 'codex', managedCard: id === 'codex' ? { title: 'Managed copy', state: 'verified', selection: 'managed', lines: ['Verified candidate'], actions: [{ action: 'check-again', label: 'Check again' }, { action: 'roll-back', label: 'Go back' }] } : undefined,
    }), cliCheck: check, externalCliAction: update, saveCliUpdateNotices: saveNotices, cliUpdateNoticesEnabled: () => false,
  });
  await vi.waitFor(() => expect(state.panel.webview.html).toContain('codex-fixture'));
  const html: string = state.panel.webview.html;
  expect(html.match(/<strong>Selected program:<\/strong>/g)).toHaveLength(2);
  expect(html).toContain('anthropic-fixture');
  expect(html).toContain('Checked version:</strong> Unknown');
  expect(html).toContain('Installed version:</strong> 2.0.0');
  expect(html).toContain('Running (Agent):</strong> 1.0.0');
  expect(html).toContain('Latest official:</strong> 3.0.0');
  expect(html).toContain('Latest supported:</strong> 2.0.0');
  expect(html).toContain('Off (manual checks and updates)');
  expect(html).toContain('<label title="Use the Codex you installed.">');
  expect(html).toContain('<label title="UnodeAi installs and updates Codex for you.">');
  expect(html.match(/data-command="updateExternalCli"/g)).toHaveLength(1);
  expect(html.match(/data-command="cliCheck"/g)).toHaveLength(1);
  expect(html).toContain('data-cli-generation="12">Check latest version');
  expect(html).toContain('data-managed-action="roll-back"');
  expect(html.match(/> Tell me about updates<\/label>/g)).toHaveLength(2);
  expect(html.match(/data-command="saveCliUpdateNotices" data-provider-action data-provider-revision="1" >/g)).toHaveLength(2);
  await state.onMessage?.({ command: 'providerAction', action: 'saveCliUpdateNotices', cardId: 'provider:anthropic',
    clickId: 'enable-update-notice', revision: 1, value: true });
  expect(saveNotices).toHaveBeenCalledExactlyOnceWith(true);
  const page = scriptPage(html);
  const checkControl = page.controls.find(control => control.dataset.command === 'cliCheck')!;
  const click = page.click(checkControl);
  expect(checkControl).toMatchObject({ disabled: true, textContent: 'Checking…', inDetails: true });
  await state.onMessage?.(click);
  expect(check).toHaveBeenCalledWith('codex', 12);
  const replies = reply('providerActionResult').filter(result => result.clickId !== 'enable-update-notice');
  expect(replies).toEqual([expect.objectContaining({ kind: 'ok' })]);
  page.deliver(replies[0]);
  expect(page.line.textContent).toBe('Latest published Codex CLI version is 3.0.0.');
});

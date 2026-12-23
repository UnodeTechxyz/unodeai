import { afterEach, expect, it, vi } from 'vitest';
import { bootWebviewScript } from './support/webviewBoot';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { temporaryFolder, removeTemporaryFolders } from '../../backend/__tests__/pathSafetyFixtures';

const ui = vi.hoisted(() => ({ html: '', received: undefined as undefined | ((message: unknown) => Promise<void>),
  disposed: undefined as undefined | (() => void), shown: vi.fn() }));
vi.mock('vscode', () => ({ ViewColumn: { Active: 1 }, window: {
  createWebviewPanel: () => ({ reveal() {}, dispose: () => ui.disposed?.(), onDidDispose: (fn: () => void) => { ui.disposed = fn; },
    webview: { cspSource: 'fixture:', get html() { return ui.html; }, set html(value) { ui.html = value; },
      onDidReceiveMessage: (fn: typeof ui.received) => { ui.received = fn; }, postMessage() {} } }),
  showInformationMessage: ui.shown, showErrorMessage: ui.shown,
} }));

import { openTeamRulesPanel, closeTeamRulesPanel } from '../TeamRulesPanel';
import { TeamPolicyStore, TEAM_POLICY_STATE_KEY, reviewPolicyMode } from '../../policy/TeamPolicy';

afterEach(async () => { closeTeamRulesPanel(); await removeTemporaryFolders(); });

it('names the rules editor and renders the review rules with themed dropdown styles', async () => {
  const root = await temporaryFolder('unode-team-rules-copy-');
  await openTeamRulesPanel({
    rulesFilePath: join(root, '.unode', 'rules.md'),
    initialContent: '',
    latestPolicyChangeAt: () => '2026-12-19T12:00:00.000Z',
  });

  expect(ui.html).toContain(`<h3 id="rulesHeading">This project's rules</h3>`);
  expect(ui.html).toContain(`<textarea id="rules" aria-labelledby="rulesHeading" placeholder="Write your team's rules here…"`);
  expect(ui.html).toContain('Saved in <code>.unode/rules.md</code>.');
  expect(ui.html).toContain('Always on. You cannot turn these off.');
  expect(ui.html).toContain('<label class="policy" for="reviewPolicy">Review by a different model</label>');
  expect(ui.html).toContain('<option value="off" selected>Off</option>');
  expect(ui.html).toContain('<option value="different-when-author-known" >Different when author known (recommended)</option>');
  expect(ui.html).toContain('<option value="strict-different-reported-model" >Strict: require known, different reported models</option>');
  expect(ui.html).toContain('If the writer’s model name is unknown, this setting allows the review.');
  expect(ui.html).toContain('Strict: both model names must be known and different.');
  expect(ui.html).toContain('Two different names can still be the same model. Last changed here: 2026-12-19T12:00:00.000Z.');

  const dropdownStyle = /#reviewPolicy\s*\{([^}]+)\}/.exec(ui.html)?.[1];
  expect(dropdownStyle).toContain('max-width: 100%');
  for (const token of ['background', 'foreground', 'border']) {
    expect(dropdownStyle).toContain(`var(--vscode-dropdown-${token}, var(--vscode-input-${token}`);
  }
  expect(ui.html).toMatch(/#reviewPolicy:focus-visible\s*\{[^}]*outline:[^;}]+var\(--vscode-focusBorder\)/);
});

it('keeps a legacy strict choice in the real panel and saves the actual select value only after human Save', async () => {
  const values = new Map<string, unknown>([[TEAM_POLICY_STATE_KEY, { version: 1, requireDifferentReportedModelForArtifactReview: true }]]);
  const policy = new TeamPolicyStore({ get: <T>(key: string) => values.get(key) as T | undefined, update: async (key, value) => { values.set(key, value); } });
  const root = await temporaryFolder('unode-q4-panel-'); const rulesFilePath = join(root, '.unode', 'rules.md');
  await openTeamRulesPanel({ rulesFilePath, currentPolicy: () => policy.current(), setReviewPolicyFromHumanPanel: mode => policy.setModeFromHumanPanel(mode) });
  expect(ui.html).toMatch(/value="strict-different-reported-model" selected/);
  expect(ui.html).toContain('Different when author known (recommended)');
  expect(reviewPolicyMode(policy.current())).toBe('strict-different-reported-model');
  const boot = bootWebviewScript(ui.html, { initialValues: { reviewPolicy: 'strict-different-reported-model' } });
  boot.elements.get('rules')!.value = 'User advisory guidance.';
  boot.elements.get('reviewPolicy')!.value = 'different-when-author-known';
  expect(reviewPolicyMode(policy.current())).toBe('strict-different-reported-model');
  boot.dispatchElementEvent(boot.elements.get('save')!, 'click');
  await ui.received!(boot.postedMessages.at(-1));
  expect(reviewPolicyMode(policy.current())).toBe('different-when-author-known');
  expect(await readFile(rulesFilePath, 'utf8')).toBe('User advisory guidance.');
  expect(ui.shown).toHaveBeenCalledWith('Team policy and advisory guidance saved.');
  closeTeamRulesPanel(); await openTeamRulesPanel({ rulesFilePath, currentPolicy: () => policy.current() });
  expect(ui.html).toMatch(/value="different-when-author-known" selected/);
});

it('stages Strict only through the explicit opt-in and saves the policy row choice', async () => {
  const root = await temporaryFolder('unode-pack-policy-');
  const rulesFilePath = join(root, '.unode', 'rules.md');
  const setMode = vi.fn(async () => true);
  await openTeamRulesPanel({ rulesFilePath, initialContent: 'My rules', setReviewPolicyFromHumanPanel: setMode });
  expect(ui.html).toContain('Add a rule pack');
  const boot = bootWebviewScript(ui.html, { initialValues: { reviewPolicy: 'off' } });
  const get = (id: string) => boot.elements.get(id)!;
  const fire = (id: string, event: string) => boot.dispatchElementEvent(get(id), event);
  get('rulePack').value = 'vibe-coding';
  fire('rulePack', 'change');
  expect(get('packStrict').checked).toBe(false);
  fire('addPack', 'click');
  expect(get('reviewPolicy').value).toBe('off');
  expect(boot.postedMessages).toEqual([]);
  await expect(readFile(rulesFilePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

  get('rulePack').value = 'vibe-coding';
  fire('rulePack', 'change');
  fire('packStrict', 'change');
  expect(get('reviewPolicy').value).toBe('off');
  get('packStrict').checked = true;
  fire('packStrict', 'change');
  expect(get('reviewPolicy').value).toBe('strict-different-reported-model');
  get('packStrict').checked = false;
  fire('packStrict', 'change');
  expect(get('reviewPolicy').value).toBe('off');
  get('packStrict').checked = true;
  fire('packStrict', 'change');
  fire('cancelPack', 'click');
  expect(get('reviewPolicy').value).toBe('strict-different-reported-model');
  expect(setMode).not.toHaveBeenCalled();

  fire('save', 'click');
  await ui.received!(boot.postedMessages.at(-1));
  expect(setMode).toHaveBeenCalledExactlyOnceWith('strict-different-reported-model');
  expect(await readFile(rulesFilePath, 'utf8')).toContain('My rules\n<!-- unode:rule-pack:vibe-coding:start -->');
});

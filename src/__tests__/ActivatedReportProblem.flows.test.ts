import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { context, fakeFetch, installActivatedExtension } from './support/activatedHarness';
import { configureActivatedCli } from './support/activatedCliIsolation';
import { recordPanels, type RecordedPanel } from './support/setupGuidePage';
import { bootWebviewScript } from '../views/__tests__/support/webviewBoot';
import pkg from '../../package.json';
import { secretStorageKey } from '../secrets/secretStorageKey';

vi.setConfig({ hookTimeout: 60000, testTimeout: 60000 });

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const readPolicy = vi.hoisted(() => vi.fn(async () => ({ kind: 'absent', verified: true })));
vi.mock('../settings/AdminPolicyLoader', async original => ({
  ...await original<typeof import('../settings/AdminPolicyLoader')>(),
  createAdminPolicyAdapter: () => ({ read: readPolicy }),
}));

const panels = recordPanels(host);
const clipboard = vi.fn<(report: string) => Promise<void>>().mockResolvedValue(undefined);
const opener = vi.fn<(uri: string | { toString(skipEncoding: boolean): string }) => Promise<boolean>>().mockResolvedValue(true);
const telemetry = vi.fn();
const openedUrl = () => {
  const target = opener.mock.calls.at(-1)?.[0];
  return typeof target === 'string' ? target : target && encodeURI(target.toString(true));
};

beforeAll(() => {
  Object.assign(host.overrides, {
    'vscode.workspace.isTrusted': false,
    'vscode.window.activeTextEditor': { get document() { throw new Error('Do not read the active editor'); } },
    'vscode.version': '1.93.0-insider',
    'vscode.env.clipboard.writeText': clipboard,
    'vscode.env.openExternal': opener,
    'vscode.env.createTelemetryLogger': telemetry,
  });
  const uri = host.overrides['vscode.Uri'] as typeof import('vscode').Uri;
  const parse = uri.parse;
  uri.parse = (value, strict) => /^https:\/\//.test(value) ? { toString: () => value } as never : parse(value, strict);
  context.extension.packageJSON = { version: pkg.version };
});
await context.globalState.update('unode.metadataConsentHosts', [
  { host: 'www.unodetech.xyz' }, { host: 'api.openai.com' },
]);
installActivatedExtension(host, () => {}, { agents: [], withoutWorkspace: true });

const getReport = () => panels.filter(panel => panel.viewType === 'unodeReportProblem').at(-1);
async function openReport(...args: unknown[]) {
  const report = host.commands.get('unode.reportProblem');
  expect(report, 'Report a Problem is registered by activation').toBeTypeOf('function');
  await report!(...args);
  return getReport()!;
}

function pageOf(panel: RecordedPanel) {
  const page = bootWebviewScript(panel.webview.html, { focusModel: {} });
  panel.webview.connect((data: unknown) => page.listeners.message.forEach(listener => listener({ data })));
  const input = (id: string) => page.elements.get(id)!;
  const drain = async () => {
    while (page.postedMessages.length) await panel.receive!(page.postedMessages.shift());
  };
  const edit = async (id: string, value: string) => {
    input(id).value = value;
    page.dispatchElementEvent(input(id), 'input');
    await drain();
  };
  return { input, edit, drain, activeElement: page.activeElement, savedStates: page.savedStates,
    click: async (id: string) => { page.dispatchElementEvent(input(id), 'click'); await drain(); } };
}

let providerClick = 0;
function providerReplies(settings: RecordedPanel) {
  return (settings.posted as Array<{ command: string; clickId: string; kind: string; text: string }>)
    .filter(msg => msg.command === 'providerActionResult');
}

async function testSettingsConnection(settings: RecordedPanel, providerId: string, beforeResult?: () => void) {
  const cardMarkup = () => settings.webview.html.split('data-provider-section="provider:' + providerId + '"')[1]
    ?.split('data-provider-section=')[0] ?? '';
  await vi.waitFor(() => expect(cardMarkup()).toContain('data-command="testConnection"'));
  const revision = cardMarkup().match(/data-command="testConnection" data-provider-action data-provider-revision="(\d+)"/)?.[1];
  const message = { command: 'providerAction', action: 'testConnection', cardId: 'provider:' + providerId,
    clickId: 'test-' + ++providerClick, revision: Number(revision) };
  const pending = settings.receive!(message);
  beforeResult?.();
  await pending;
  return providerReplies(settings).find(reply => reply.clickId === message.clickId);
}

function connectionTestFixtures() {
  const names = new Set([secretStorageKey('UNODE_API_KEY'), secretStorageKey('OPENAI_API_KEY')]);
  vi.spyOn(context.secrets, 'get').mockImplementation(async key => names.has(key) ? 'synthetic-test-credential' : undefined);
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.endsWith('/models')) return fakeFetch(input, init);
    const response = new Response('private server body', { status: 401,
      headers: { 'x-oneapi-request-id': '20261214123456789012345Abc12345' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  });
}

function ports() {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const write = vi.spyOn(fs, 'writeFileSync');
  const promiseWrite = vi.spyOn(fs.promises, 'writeFile');
  const workspaceWrite = vi.spyOn(host.overrides['vscode.workspace.fs'] as typeof import('vscode').workspace.fs, 'writeFile');
  const store = vi.spyOn(context.workspaceState, 'update');
  const globalStore = vi.spyOn(context.globalState, 'update');
  const secrets = vi.spyOn(context.secrets, 'get');
  const starts = vi.fn();
  configureActivatedCli(undefined, starts);
  return () => {
    for (const port of [fetch, write, promiseWrite, workspaceWrite, store, globalStore, secrets, starts, clipboard, opener, telemetry]) {
      expect(port).not.toHaveBeenCalled();
    }
  };
}

afterEach(() => {
  getReport()?.disposeListener?.();
  configureActivatedCli();
  vi.restoreAllMocks();
  clipboard.mockReset().mockResolvedValue(undefined);
  opener.mockReset().mockResolvedValue(true);
});

it('opens and edits a local draft in Restricted Mode without a workspace, then discards it on close', async () => {
  expect(pkg.contributes.commands).toContainEqual({ command: 'unode.reportProblem', title: 'UnodeAi: Report a Problem' });
  const assertLocal = ports();
  const panel = await openReport({ subject: 'FORGED SUBJECT', last_error: 'PRIVATE DETAIL' });
  const page = pageOf(panel);
  await page.drain();
  expect(page.activeElement()).toBe(page.input('subject'));
  expect(page.input('subject').value).toBe('UnodeAi problem');
  expect(page.input('last_error').value).toBe('');
  expect(page.input('gateway_request_id').value).toBe('');
  expect(page.input('connection_type').value).toBe('');
  expect(page.input('unodeai_version').value).toBe(pkg.version);
  expect(page.input('vscode_version').value).toBe('1.93.0-insider');
  await page.edit('actual_result', '<script>private draft</script>');
  expect(await openReport()).toBe(panel);
  expect(panel.reveals).toHaveLength(1);
  const restored = pageOf(panel);
  await restored.drain();
  expect(restored.input('actual_result').value).toBe('<script>private draft</script>');
  expect(page.savedStates).toEqual([]);
  expect(restored.savedStates).toEqual([]);
  panel.disposeListener!();
  const next = await openReport();
  expect(next).not.toBe(panel);
  const blank = pageOf(next);
  await blank.drain();
  expect(blank.input('actual_result').value).toBe('');
  assertLocal();
});

it('opens a local report while the policy read is pending and after it fails', async () => {
  let rejectRead!: (error: Error) => void;
  readPolicy.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
  await host.commands.get('unode.showMessageLog')!();
  await vi.waitFor(() => expect(readPolicy).toHaveBeenCalledOnce());
  try {
    const report = await openReport();
    expect(report.title).toBe('Report a problem');
    report.disposeListener?.();
  } finally {
    rejectRead(new Error('Synthetic policy read failure'));
  }
  const { adminPolicyStatus } = await import('../settings/AuthoritySettings');
  await vi.waitFor(() => expect(adminPolicyStatus()?.kind).toBe('unverifiable'));
  expect((await openReport()).title).toBe('Report a problem');
});

it('opens the same report from the More tab of Settings', async () => {
  await host.commands.get('unode.openSettings')!('more');
  const settings = panels.find(panel => panel.viewType === 'unodeSettings')!;
  await vi.waitFor(() => expect(settings.webview.html).toContain('class="section active" id="more"'));
  const markup = settings.webview.html.match(/<button[^>]*data-command="(reportProblem)"[^>]*>Report a problem<\/button>/);
  expect(markup, 'More displays a Report a problem button').not.toBeNull();
  const count = panels.length;
  const page = bootWebviewScript(settings.webview.html);
  for (const listener of page.listeners.click ?? []) {
    listener({ target: { closest: (selector: string) => selector === 'button[data-command]' ? { dataset: { command: markup![1] } } : null } });
  }
  await settings.receive!(page.postedMessages.at(-1));
  expect(panels).toHaveLength(count + 1);
  expect(getReport()?.title).toBe('Report a problem');
  settings.disposeListener?.();
});

it('keeps each Settings failure with its notice and offers to use a different error in the draft', async () => {
  connectionTestFixtures();
  const show = vi.fn();
  const key = 'vscode.window.showErrorMessage';
  const original = host.overrides[key];
  host.overrides[key] = show;
  await host.commands.get('unode.openSettings')!('providers');
  const settings = panels.filter(panel => panel.viewType === 'unodeSettings').at(-1)!;
  try {
    const unode = await testSettingsConnection(settings, 'unode');
    expect(unode).toMatchObject({ kind: 'error', text: 'Key rejected (401).' });
    expect(await testSettingsConnection(settings, 'openai')).toMatchObject({ kind: 'error', text: 'Key rejected (401).' });
    expect(providerReplies(settings)).toHaveLength(2);
    expect(show).not.toHaveBeenCalled();

    const latest = pageOf(await openReport());
    await latest.drain();
    expect(latest.input('connection_type').value).toBe('OpenAI-compatible API');
    await openReport();
    expect(latest.input('useError').hidden).toBe(true);
    await latest.edit('actual_result', 'User-written result');
    await latest.edit('last_error', 'User-written error');
    await latest.edit('gateway_request_id', 'User-written request ID');
    await settings.receive!({ command: 'providerAction', action: 'reportProviderProblem', cardId: 'provider:unode', clickId: 'report-unode', value: unode!.clickId });
    await vi.waitFor(() => expect(latest.input('useError').hidden).toBe(false));
    const report = getReport()!;
    await report.receive!({ type: 'ready' });
    const offer = report.posted.at(-1) as { id: number };
    const { values } = report.posted.at(-2) as { values: Record<string, string> };
    await report.receive!({ type: 'useError', offerId: offer.id + 1, values });
    await report.receive!({ type: 'useError', offerId: offer.id, values: { ...values, recipient: 'forged@example.net' } });
    expect(latest.input('last_error').value).toBe('User-written error');
    expect(latest.input('useError').hidden).toBe(false);
    await latest.click('useError');
    expect(latest.input('connection_type').value).toBe('Gateway');
    expect(latest.input('last_error').value).toContain('401');
    expect(latest.input('gateway_request_id').value).toBe('20261214123456789012345Abc12345');
    expect(latest.input('actual_result').value).toBe('User-written result');
    await report.receive!({ type: 'ready' });
    expect(latest.input('actual_result').value).toBe('User-written result');
  } finally {
    host.overrides[key] = original;
    settings.disposeListener?.();
  }
});

it('keeps the Dialog preference and OK on a connection test failure', async () => {
  connectionTestFixtures();
  const configuration = (await import('vscode')).workspace.getConfiguration('unode');
  await configuration.update('notifications.resultStyle', 'dialog');
  const key = 'vscode.window.showErrorMessage';
  const original = host.overrides[key];
  const show = vi.fn<() => Promise<{ title: string } | undefined>>()
    .mockResolvedValueOnce({ title: 'OK' }).mockResolvedValueOnce(undefined).mockResolvedValue({ title: 'Report a problem' });
  host.overrides[key] = show;
  async function failAfterClose() {
    await host.commands.get('unode.openSettings')!('providers');
    const settings = panels.filter(panel => panel.viewType === 'unodeSettings').at(-1)!;
    await testSettingsConnection(settings, 'unode', () => settings.disposeListener?.());
  }
  try {
    const reports = () => panels.filter(panel => panel.viewType === 'unodeReportProblem');
    const count = reports().length;
    await failAfterClose();
    await failAfterClose();
    expect(reports()).toHaveLength(count);
    await failAfterClose();
    expect(show).toHaveBeenCalledWith('Key rejected (401).', { modal: true },
      { title: 'OK', isCloseAffordance: true }, { title: 'Report a problem' });
    const panel = getReport()!;
    const page = pageOf(panel);
    await page.drain();
    expect(page.input('connection_type').value).toBe('Gateway');
    expect(panel.webview.html).toMatch(/Remove private details before sharing\.\s*<button class="text-link" id="security" type="button">/);
    await page.click('security');
    expect(openedUrl()).toBe('https://github.com/UnodeTechxyz/unodeai/blob/main/SECURITY.md#reporting-a-vulnerability');
  } finally {
    await configuration.update('notifications.resultStyle', undefined);
    host.overrides[key] = original;
  }
});

it('requests only the Test host and remembers a decline for the session', async () => {
  const names = new Set([secretStorageKey('ROAM_API_KEY'), secretStorageKey('OPENROUTER_API_KEY')]);
  vi.spyOn(context.secrets, 'get').mockImplementation(async name => names.has(name) ? 'test-only-key' : undefined);
  let redirectRoam = false;
  const redirectDestination = 'https://redirect-fixture.example/models';
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (redirectRoam && String(input) === 'https://ai.weroam.xyz/v1/models') {
      return new Response(null, { status: 302, headers: { location: redirectDestination } });
    }
    return String(input).endsWith('/models')
      ? new Response('{"data":[{"id":"alpha"},{"id":"beta"}]}') : fakeFetch(input, init);
  });
  const configuration = (await import('vscode')).workspace.getConfiguration('unode');
  await configuration.update('modelCatalogUrl', 'https://catalog-fixture.example/model-catalog.json');
  const quickPickKey = 'vscode.window.showQuickPick';
  const original = host.overrides[quickPickKey];
  const pick = vi.fn(async (items: Array<{ host: string; picked: boolean; description: string }>) => {
    expect(wire.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(0);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ picked: false, description: 'the list of models it can serve' });
    return items[0].host === 'openrouter.ai' ? undefined : items;
  });
  host.overrides[quickPickKey] = pick;
  await host.commands.get('unode.openSettings')!('providers');
  const settings = panels.filter(panel => panel.viewType === 'unodeSettings').at(-1)!;
  try {
    for (let i = 0; i < 2; i++) {
      expect(await testSettingsConnection(settings, 'openrouter')).toMatchObject({
        kind: 'denied', text: 'Not tested: access to openrouter.ai was not granted.',
      });
    }
    expect(pick).toHaveBeenCalledTimes(1);
    expect(await testSettingsConnection(settings, 'roam')).toMatchObject({ kind: 'ok', text: 'Works - 2 models.' });
    expect(pick.mock.calls.map(([items]) => items.map(item => item.host))).toEqual([['openrouter.ai'], ['ai.weroam.xyz']]);
    expect(wire.mock.calls.filter(([input]) => String(input).endsWith('/models')).map(([input]) => String(input)))
      .toEqual(['https://ai.weroam.xyz/v1/models']);
    redirectRoam = true;
    expect(await testSettingsConnection(settings, 'roam')).toMatchObject({
      kind: 'denied', text: 'Not tested: access to redirect-fixture.example was not granted.',
    });
    expect(pick).toHaveBeenCalledTimes(2);
    expect(wire.mock.calls.some(([input]) => String(input) === redirectDestination)).toBe(false);
  } finally {
    host.overrides[quickPickKey] = original;
    await configuration.update('modelCatalogUrl', undefined);
    settings.disposeListener?.();
  }
});

it.each([
  ['status', 'Server returned HTTP 503.'],
  ['network', "Can't reach the server."],
  ['invalid', 'The server returned an invalid model list.'],
  ['missing', 'No key set.'],
  ['stale', 'This card was out of date and has been refreshed. Click again.'],
])('posts exactly one result on the live Test path for %s', async (mode, text) => {
  let stored: string | undefined = 'original-key';
  vi.spyOn(context.secrets, 'get').mockImplementation(async key => key === secretStorageKey('UNODE_API_KEY') ? stored : undefined);
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (!String(input).endsWith('/models')) return fakeFetch(input, init);
    if (mode === 'network') throw new Error('private request failure');
    if (mode === 'status') return new Response('private body', { status: 503 });
    if (mode === 'stale') stored = 'replacement-key';
    return new Response(mode === 'invalid' ? '{"data":{}}' : '{"data":[]}');
  });
  await host.commands.get('unode.openSettings')!('providers');
  const settings = panels.filter(panel => panel.viewType === 'unodeSettings').at(-1)!;
  try {
    await vi.waitFor(() => expect(settings.webview.html).toContain('>Test</button>'));
    if (mode === 'missing') stored = undefined;
    expect(await testSettingsConnection(settings, 'unode')).toMatchObject({ text });
    expect(providerReplies(settings)).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(mode === 'missing' ? 0 : 1);
  } finally {
    settings.disposeListener?.();
  }
});

it('copies the current visible report with the public form’s labels and order', async () => {
  const page = pageOf(await openReport());
  await page.drain();
  const fields = (yaml.load(fs.readFileSync('.github/ISSUE_TEMPLATE/bug_report.yml', 'utf8')) as {
    body: Array<{ type: string; id: string; attributes: { label: string } }>;
  }).body.filter(field => field.type !== 'markdown');
  const expected = ['Subject: Plain title'];
  await page.edit('subject', 'Plain title');
  for (const { id, attributes: { label } } of fields) {
    await page.edit(id, `distinct-${id}`);
    expected.push(`${label}:\ndistinct-${id}`);
  }
  await page.click('copy');
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(expected.join('\n\n'));
  expect(opener).not.toHaveBeenCalled();
});

it('opens the fixed email draft with the full escaped report at the encoded length limit', async () => {
  const page = pageOf(await openReport());
  await page.drain();
  await page.edit('subject', '日本語 &?#%');
  await page.edit('actual_result', 'line 1\n&bcc=other@example.net# 🚀');
  await page.click('email');
  const draft = new URL(openedUrl()!);
  expect(draft.pathname).toBe('support@unodetech.xyz');
  expect(Array.from(draft.searchParams.keys())).toEqual(['subject', 'body']);
  expect(draft.searchParams.get('subject')).toBe('日本語 &?#%');
  expect(draft.searchParams.get('body')).toContain('Actual result:\r\nline 1\r\n&bcc=other@example.net# 🚀');
  await page.edit('steps_to_reproduce', 'a'.repeat(1800 - openedUrl()!.length));
  await page.click('email');
  expect(openedUrl()).toHaveLength(1800);
  expect(clipboard).not.toHaveBeenCalled();
  await page.edit('steps_to_reproduce', `${page.input('steps_to_reproduce').value}a`);
  await page.click('email');
  expect(new URL(openedUrl()!).searchParams.get('body')).toBe('Paste the report here.');
  expect(clipboard).toHaveBeenCalledTimes(1);
});

it('copies long multilingual reports before opening a short email draft and shortens the subject at a character boundary', async () => {
  const page = pageOf(await openReport());
  await page.drain();
  const character = '👩🏽‍💻';
  const subject = character.repeat(90);
  const report = '日本語简体中文'.repeat(150);
  await page.edit('subject', subject);
  await page.edit('expected_result', report);
  await page.click('email');
  expect(clipboard.mock.invocationCallOrder[0]).toBeLessThan(opener.mock.invocationCallOrder[0]);
  expect(clipboard.mock.calls[0][0]).toContain(subject);
  expect(clipboard.mock.calls[0][0]).toContain(report);
  expect(openedUrl()!.length).toBeLessThanOrEqual(1800);
  const draft = new URL(openedUrl()!);
  const shortened = draft.searchParams.get('subject')!;
  expect(shortened).toBe(character.repeat(Math.floor(shortened.length / character.length)));
  expect(shortened.length).toBeGreaterThan(0);
  expect(shortened.length).toBeLessThan(subject.length);
  expect(draft.searchParams.get('body')).toBe('Paste the report here.');
  expect(page.input('status').textContent).toContain('Report copied');
});

it('offers the complete report for manual selection if the clipboard fails and skips opening mail', async () => {
  clipboard.mockRejectedValueOnce(new Error('private clipboard error'));
  const page = pageOf(await openReport());
  await page.drain();
  const report = '无法复制'.repeat(180);
  await page.edit('steps_to_reproduce', report);
  await page.click('email');
  expect(opener).not.toHaveBeenCalled();
  expect(page.input('manual-report').hidden).toBe(false);
  expect(page.input('manual-text').value).toBe(clipboard.mock.calls[0][0]);
  expect(page.input('manual-text').value).toContain(report);
  expect(page.input('status').textContent).toContain('select');
  clipboard.mockRejectedValueOnce(new Error('private clipboard error'));
  await page.click('copy');
  expect(page.input('manual-text').value).toBe(clipboard.mock.calls[1][0]);
  expect(opener).not.toHaveBeenCalled();
});

it('ignores malformed handoffs and messages from a closed report', async () => {
  const panel = await openReport();
  await pageOf(panel).drain();
  const { values } = panel.posted.at(-1) as { values: Record<string, string> };
  await panel.receive!(null);
  await panel.receive!({ type: 'unknown', values });
  await panel.receive!({ type: 'email', values: { ...values, recipient: 'other@example.net' } });
  await panel.receive!({ type: 'copy', values: { ...values, subject: 42 } });
  panel.disposeListener!();
  await openReport();
  await panel.receive!({ type: 'copy', values });
  expect(clipboard).not.toHaveBeenCalled();
  expect(opener).not.toHaveBeenCalled();
});

it('does not open email if the report closes while its copy is pending', async () => {
  const panel = await openReport();
  const page = pageOf(panel);
  await page.drain();
  await page.edit('actual_result', 'あ'.repeat(500));
  let completeCopy!: () => void;
  clipboard.mockImplementationOnce(() => new Promise(resolve => { completeCopy = resolve; }));
  const sent = page.click('email');
  expect(clipboard).toHaveBeenCalledTimes(1);
  panel.disposeListener!();
  await openReport();
  const posts = panel.posted.length;
  completeCopy();
  await sent;
  expect(opener).not.toHaveBeenCalled();
  expect(panel.posted).toHaveLength(posts);
});

it('opens only the fixed public issue form and keeps the draft if a handler is unavailable', async () => {
  const page = pageOf(await openReport());
  await page.drain();
  await page.edit('actual_result', 'private &title=wrong');
  opener.mockResolvedValueOnce(false);
  await page.click('github');
  expect(openedUrl()).toBe('https://github.com/UnodeTechxyz/unodeai/issues/new?template=bug_report.yml');
  expect(clipboard).not.toHaveBeenCalled();
  expect(page.input('status').textContent).toContain('Copy report');
  opener.mockRejectedValueOnce(new Error('private mail error'));
  await page.click('email');
  expect(page.input('status').textContent).toContain('Copy report');
  expect(page.input('status').textContent).not.toContain('private mail error');
  expect(page.input('actual_result').value).toBe('private &title=wrong');
});

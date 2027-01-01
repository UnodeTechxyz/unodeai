import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestCeilingGate } from '../host/RequestCeiling';
import { connectionProfile } from '../routes/ConnectionRegistry';
import { canonicalDestination } from '../security/ModelEgressAuthority';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { agent, chatScreen, context, elsewhere, fakeFetch, installActivatedExtension, lastToolResult, pumpWhile,
  replies, requests, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const reviewerModel = 'approval-review-fixture';
const workerModel = 'worker-review-fixture';
const readTarget = path.join(elsewhere, 'fixture.txt');
const consent = vi.fn(async (text: string) => text.startsWith('Allow this AI to check commands?') ? 'Allow AI checks' : undefined);
const consentPrompts = () => consent.mock.calls.filter(([text]) => text.startsWith('Allow this AI to check commands?'));
const noticeKey = 'unode.codexReview.fileTextNoticeShown';
const apiDisclosure = (connection: string, model: string) =>
  `${connection} (${model}) receives the proposed action, facts about it, text from files it uses, and your task messages. This provider can be different from the one running the agent. Usage is billed to your API key.`;
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
let chat: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['chatProvider'];
const ordering: string[] = [];

beforeAll(async () => {
  fs.writeFileSync(readTarget, 'fixture read');
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  await state.update('unode.codexReview.preference', { model: { connectionId: 'openai', modelId: reviewerModel } });
  await state.update('unode.codexReview.noticeShown', true);
});

async function reloadReviewWindow(): Promise<void> {
  const before = await import('../extension');
  await before.deactivate();
  for (const subscription of context.subscriptions.splice(0)) subscription.dispose();
  vi.resetModules();
  const reloaded = await import('../extension');
  await reloaded.activate(context as never);
  chat = host.views.get('unode.chat');
  screen = chatScreen(chat);
  await screen.pump();
}

async function verifyReviewAfterReload(): Promise<void> {
  host.overrides['vscode.window.showWarningMessage'] = consent;
  scripts.set(reviewerModel, () => ({ text: '{"decision":"allow"}' }));
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: 'Ready to continue after reload.' } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  await screen.select('dev');
  await screen.send('Read the fixture outside this project.');
  await pumpWhile(() => !replies('dev').includes('Ready to continue after reload.'), screen.pump);
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const connection = connectionProfile('openrouter')!;
  const switchedModel = 'openai/gpt-4o';
  const destination = canonicalDestination(connection.presentation.endpointDefault!)!.destination;
  const key = await context.secrets.get();
  const binding = createHash('sha256').update(JSON.stringify([connection.id, connection.revision, destination, key])).digest('hex');
  const consentState = 'unode.approvalReview.apiConsent.v1';
  const switchConsentKey = JSON.stringify([binding, switchedModel]);
  const savedConsents = state.get<[string, boolean][]>(consentState) ?? [];
  const oldNotice = 'codex-review:task-messages:openrouter';
  const newNotice = 'codex-review:file-text:openrouter';
  const notices = () => chat.loadHistory('dev').filter((entry: { noticeKey?: string }) => entry.noticeKey === newNotice);
  expect(state.get(noticeKey)).toEqual(['openai']);
  await state.update('unode.codexReview.taskMessagesNoticeShown', ['openrouter']);
  expect(chat.postRuntimeNoticeOnce('dev', oldNotice, 'Earlier command-check notice.')).toBe(true);
  await state.update('unode.codexReview.preference', { model: { connectionId: 'openrouter', modelId: switchedModel } });
  const promptsBefore = consentPrompts().length;
  const requestCount = requests.filter(row => row.model === switchedModel).length;
  await state.update(consentState, [...savedConsents, [switchConsentKey, false]]);
  await reloadReviewWindow();
  expect(await runFixtureRead('saved refusal after update')).not.toContain('fixture read');
  expect(requests.filter(row => row.model === switchedModel)).toHaveLength(requestCount);
  expect(consentPrompts()).toHaveLength(promptsBefore);
  expect(notices()).toHaveLength(0);
  expect(state.get(noticeKey)).toEqual(['openai']);

  await state.update(consentState, [...savedConsents, [switchConsentKey, true]]);
  await reloadReviewWindow();
  await screen.select('dev');
  scripts.set(switchedModel, () => {
    expect(state.get(noticeKey)).toEqual(['openai', 'openrouter']);
    return { text: '{"decision":"allow"}' };
  });
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: 'Continued after reload.' } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  await screen.send('继续');
  await pumpWhile(() => !chat.loadHistory('dev').some((entry: { text: string }) => entry.text === 'Continued after reload.'), screen.pump,
    { detail: () => JSON.stringify({ warnings: host.warnings, models: requests.map(row => row.model) }) });
  const observed = requests.filter(row => row.model === switchedModel);
  expect(observed).toHaveLength(requestCount + 1);
  const payload = JSON.parse(String(observed.at(-1)?.messages.at(-1)?.content));
  expect(payload.taskMessages).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: 'Read the fixture outside this project.', requestId: expect.any(String) }),
    expect.objectContaining({ text: '继续', requestId: payload.currentRequestId }),
  ]));
  expect(notices()).toEqual([expect.objectContaining({ text: apiDisclosure('OpenRouter', switchedModel) })]);
  expect(consentPrompts()).toHaveLength(promptsBefore);

  await reloadReviewWindow();
  expect(await runFixtureRead('same connection after restart')).toContain('fixture read');
  expect(requests.filter(row => row.model === switchedModel)).toHaveLength(requestCount + 2);
  expect(notices()).toHaveLength(1);
  expect(consentPrompts()).toHaveLength(promptsBefore);
}

installActivatedExtension(host, ready => {
  screen = ready.screen;
  chat = ready.chatProvider;
}, { agents: [agent('senior-dev', 'dev', 'Dev', workerModel)], fetch: async (input, init) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
  if (body.model === reviewerModel) ordering.push('send');
  return fakeFetch(input, init);
} });

it('posts the task notice and requires one named API consent before two offline command reviews', async () => {
  host.overrides['vscode.window.showWarningMessage'] = consent;
  const ask = 'Read the fixture outside this project.';
  const original = chat.postRuntimeNoticeOnce.bind(chat);
  const post = vi.spyOn(chat, 'postRuntimeNoticeOnce').mockImplementation((...args: unknown[]) => {
    if (args[1] === 'codex-review:file-text:openai') ordering.push('notice');
    return original(...args);
  });
  try {
    scripts.set(reviewerModel, () => ({ text: '{"decision":"allow"}' }));
    let count = 0;
    scripts.set(workerModel, request => lastToolResult(request)
      ? { text: `Fixture attempt ${++count} complete.` } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
    await screen.select('dev');
    for (const index of [1, 2]) {
      await screen.send(ask);
      await pumpWhile(() => !replies('dev').includes(`Fixture attempt ${index} complete.`), screen.pump,
        { detail: () => JSON.stringify({ ordering, replies: replies('dev'), warnings: host.warnings, models: requests.map(row => row.model) }) });
    }
    expect(consentPrompts()).toEqual([
      [`Allow this AI to check commands?\n\n${apiDisclosure('OpenAI', reviewerModel)}`,
        expect.anything(), 'Do not allow', 'Allow AI checks'],
    ]);
    expect(ordering).toEqual(['notice', 'send', 'send']);
    expect(chat.loadHistory('dev').filter((entry: { noticeKey?: string }) => entry.noticeKey === 'codex-review:file-text:openai'))
      .toEqual([expect.objectContaining({ text: apiDisclosure('OpenAI', reviewerModel) })]);
    const reviewerRequests = requests.filter(row => row.model === reviewerModel);
    expect(reviewerRequests).toHaveLength(2);
    expect(JSON.parse(String(reviewerRequests[0].messages.at(-1)?.content))).toMatchObject({
      currentRequestId: expect.any(String), taskMessages: [expect.objectContaining({ text: ask })],
    });
    const results = requests.filter(row => row.model === workerModel).map(lastToolResult).filter(Boolean);
    expect(results).toHaveLength(2);
    expect(results).toEqual([expect.stringContaining('fixture read'), expect.stringContaining('fixture read')]);
    const panel = {
      webview: { html: '', cspSource: 'test:', asWebviewUri: (uri: unknown) => uri },
      onDidDispose: () => ({ dispose() {} }),
      reveal() {},
      dispose() {},
    };
    host.overrides['vscode.window.createWebviewPanel'] = () => panel;
    await host.commands.get('unode.showDashboard')!();
    await vi.waitFor(() => expect(panel.webview.html).toContain('AI command checks · API usage (included above)'));
  } finally {
    post.mockRestore();
  }
});

it.each([
  ['return', '{"decision":"return-to-agent","advice":"Use the local copy."}', 1],
  ['ask', '{"decision":"ask","reason":"Check with the person."}', 1],
  ['malformed', '{"decision":true}', 2],
] as const)('handles a %s decision in the activated API backend', async (label, result, attempts) => {
  host.overrides['vscode.window.showWarningMessage'] = consent;
  const before = requests.length;
  scripts.set(reviewerModel, () => ({ text: result }));
  const complete = `API review fixture ${label} complete.`;
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: complete } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  await screen.select('dev');
  await screen.send(`Try the ${label} fixture read.`);
  await pumpWhile(() => !replies('dev').includes(complete), screen.pump);
  const observed = requests.slice(before);
  expect(observed.filter(row => row.model === reviewerModel)).toHaveLength(attempts);
  const outcome = observed.filter(row => row.model === workerModel).map(lastToolResult).find(Boolean);
  expect(outcome).toBeDefined();
  expect(outcome).not.toContain('fixture read');
  if (label === 'return') {
    expect(outcome).toContain('Use the local copy.');
    expect(outcome).not.toMatch(/user did not approve|not approved by the user/i);
    scripts.set(workerModel, request => lastToolResult(request)
      ? { text: 'API command return complete.' }
      : { calls: [{ name: 'run_command', args: { command: 'npm install -g --offline --dry-run --ignore-scripts --no-audit unode-review-fixture' } }] });
    const commandStart = requests.length;
    await screen.send('Check the offline package install plan.');
    await pumpWhile(() => !replies('dev').includes('API command return complete.'), screen.pump);
    const commandRequests = requests.slice(commandStart);
    expect(commandRequests.filter(row => row.model === reviewerModel)).toHaveLength(1);
    const commandOutcome = commandRequests.filter(row => row.model === workerModel).map(lastToolResult).find(Boolean);
    expect(commandOutcome).toContain('Use the local copy.');
    expect(commandOutcome).not.toMatch(/user did not approve|not approved by the user/i);
  }
});

it('uses the human path when the activated API reviewer times out twice', async () => {
  host.overrides['vscode.window.showWarningMessage'] = consent;
  const before = requests.length;
  scripts.set(reviewerModel, () => new Promise(() => undefined));
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: 'Finished after the review timeout.' } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  const schedule = globalThis.setTimeout;
  const deadline = vi.spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign(
    ((callback: () => void, ms?: number) => schedule(callback, ms === 50_000 ? 800 : ms)) as typeof setTimeout,
    { __promisify__: schedule.__promisify__ },
  ));
  try {
    await screen.select('dev');
    await screen.send('Read the fixture in the timeout case.');
    await pumpWhile(() => !replies('dev').includes('Finished after the review timeout.'), screen.pump);
    const observed = requests.slice(before);
    expect(observed.filter(row => row.model === reviewerModel)).toHaveLength(2);
    const outcome = observed.filter(row => row.model === workerModel).map(lastToolResult).find(Boolean);
    expect(outcome).toBeDefined();
    expect(outcome).not.toContain('fixture read');
  } finally {
    deadline.mockRestore();
  }
});

it('discards an API allow that arrives after the person corrects the running request', async () => {
  host.overrides['vscode.window.showWarningMessage'] = consent;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const start = requests.length;
  scripts.set(reviewerModel, async () => {
    entered = true;
    await held;
    return { text: '{"decision":"allow"}' };
  });
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: 'Finished after the correction.' } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  try {
    await screen.select('dev');
    await screen.send('Read the fixture if I do not correct this request.');
    await pumpWhile(() => !entered, screen.pump);
    await screen.send('Correction: do not read that file.');
    release();
    await pumpWhile(() => !replies('dev').includes('Finished after the correction.'), screen.pump);
    const outcome = requests.slice(start).filter(row => row.model === workerModel).map(lastToolResult).find(Boolean);
    expect(outcome).toBeDefined();
    expect(outcome).not.toContain('fixture read');
  } finally {
    release();
  }
});

async function runFixtureRead(label: string): Promise<string | undefined> {
  const start = requests.length;
  const complete = `Finished fixture read: ${label}`;
  scripts.set(workerModel, request => lastToolResult(request)
    ? { text: complete } : { calls: [{ name: 'read_file', args: { path: readTarget } }] });
  await screen.select('dev');
  await screen.send(`Read the outside fixture: ${label}`);
  await pumpWhile(() => !chat.loadHistory('dev').some((entry: { text: string }) => entry.text === complete), screen.pump);
  const result = requests.slice(start).filter(row => row.model === workerModel).map(lastToolResult).find(Boolean);
  expect(result).toBeDefined();
  return result;
}

it.each([
  ['Allow AI checks', true],
  ['Do not allow', false],
] as const)('saves late API consent: %s', async (answer, allow) => {
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const stateKey = 'unode.approvalReview.apiConsent.v1';
  const beforeConsent = new Map(state.get<[string, boolean][]>(stateKey) ?? []);
  const key = vi.spyOn(context.secrets, 'get').mockResolvedValue(`sk-fixture-late-${allow}`);
  let reply!: (choice: string) => void;
  const pending = new Promise<string>(resolve => { reply = resolve; });
  const prompt = vi.fn(async (message: string) => message.startsWith('Allow this AI to check commands?') ? pending : undefined);
  host.overrides['vscode.window.showWarningMessage'] = prompt;
  const schedule = globalThis.setTimeout;
  const deadline = vi.spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign(
    ((callback: () => void, ms?: number) => schedule(callback, ms === 50_000 ? 800 : ms)) as typeof setTimeout,
    { __promisify__: schedule.__promisify__ },
  ));
  const start = requests.length;
  const sent = () => requests.slice(start).filter(row => row.model === reviewerModel);
  const prompts = () => prompt.mock.calls.filter(([message]) => message.startsWith('Allow this AI to check commands?'));
  scripts.set(reviewerModel, () => ({ text: '{"decision":"allow"}' }));
  try {
    expect(await runFixtureRead(`expired prompt ${answer}`)).not.toContain('fixture read');
    expect(await runFixtureRead(`same open prompt ${answer}`)).not.toContain('fixture read');
    expect(prompts()).toHaveLength(1);
    expect(sent()).toHaveLength(0);
    reply(answer);
    await vi.waitFor(() => {
      const stored = state.get<[string, boolean][]>(stateKey) ?? [];
      expect(stored.filter(([binding]) => !beforeConsent.has(binding)).map(([, value]) => value)).toEqual([allow]);
    });
    expect(sent()).toHaveLength(0);
    deadline.mockRestore();
    const post = vi.spyOn(chat, 'postRuntimeNoticeOnce');
    try {
      const next = await runFixtureRead(`after late ${answer}`);
      if (allow) expect(next).toContain('fixture read');
      else {
        expect(next).not.toContain('fixture read');
        expect(post.mock.calls.some(([, key]) => key === 'codex-review:file-text:openai')).toBe(false);
      }
    } finally {
      post.mockRestore();
    }
    expect(sent()).toHaveLength(allow ? 1 : 0);
    expect(prompts()).toHaveLength(1);
  } finally {
    reply(answer);
    key.mockRestore();
    deadline.mockRestore();
    host.overrides['vscode.window.showWarningMessage'] = consent;
  }
});

it.each([
  [100_000_000, true],
  [15, false],
] as const)('checks the token allowance at a limit of %i', async (tokens, allowed) => {
  const { workspace: vscodeWorkspace } = await import('vscode');
  const config = vscodeWorkspace.getConfiguration('unode');
  await config.update('requestLimits.tokens', tokens);
  host.overrides['vscode.window.showWarningMessage'] = consent;
  scripts.set(reviewerModel, () => ({ text: '{"decision":"allow"}' }));
  const start = requests.length;
  const reserve = vi.spyOn(RequestCeilingGate.prototype, 'tryReserveAuxiliary');
  try {
    if (allowed) {
      expect(await runFixtureRead('room under the token limit')).toContain('fixture read');
    } else {
      scripts.set(workerModel, () => ({ calls: [{ name: 'read_file', args: { path: readTarget } }] }));
      await screen.select('dev');
      await screen.send('Read the outside fixture at the token limit.');
      await vi.waitFor(() => expect(reserve.mock.results.map(result => result.value)).toContainEqual({
        ok: false, reason: 'limit-reached',
      }));
      await screen.stop();
    }
    expect(requests.slice(start).filter(row => row.model === reviewerModel)).toHaveLength(allowed ? 1 : 0);
  } finally {
    reserve.mockRestore();
    await config.update('requestLimits.tokens', undefined);
  }
});

it('restores the earlier typed request for the reviewer when the person sends 继续 after activation again', verifyReviewAfterReload);

it('asks again after the person reselects the same API model they declined', async () => {
  const choice = 'vscode.window.showQuickPick';
  const createPicker = 'vscode.window.createQuickPick';
  const createPanel = 'vscode.window.createWebviewPanel';
  const original = host.overrides[choice];
  const originalPicker = host.overrides[createPicker];
  const originalPanel = host.overrides[createPanel];
  const disposable = () => ({ dispose() {} });
  let receive!: (message: unknown) => void;
  let closePanel!: () => void;
  host.overrides[createPanel] = () => ({
    webview: {
      html: '', cspSource: 'test:', asWebviewUri: (uri: unknown) => uri,
      onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return disposable(); },
    },
    onDidDispose: (listener: () => void) => { closePanel = listener; return disposable(); },
    onDidChangeViewState: disposable, reveal() {}, dispose() {},
  });
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const preferenceKey = 'unode.codexReview.preference';
  type Row = { label: string; choice?: { model?: { connectionId: string; modelId: string } } };
  let model: string | undefined;
  host.overrides[choice] = async (rows: Row[]) => rows.find(row => row.label === 'This project');
  host.overrides[createPicker] = () => {
    let accept: () => void;
    const picker = {
      selectedItems: [] as Row[],
      onDidAccept: (listener: () => void) => { accept = listener; }, onDidHide: disposable,
      show() {}, dispose() {},
      set items(rows: Row[]) {
        const row = rows.find(candidate => candidate.choice?.model?.connectionId === 'openai'
          && (!model || candidate.choice.model.modelId === model));
        if (!row || picker.selectedItems.length) return;
        model = row.choice!.model!.modelId;
        picker.selectedItems = [row];
        queueMicrotask(accept);
      },
    };
    return picker;
  };
  let answer = 'Do not allow';
  const prompt = vi.fn(async (message: string) => message.startsWith('Allow this AI to check commands?') ? answer : undefined);
  host.overrides['vscode.window.showWarningMessage'] = prompt;
  const prompts = () => prompt.mock.calls.filter(([message]) => message.startsWith('Allow this AI to check commands?'));
  const save = vi.spyOn(context.workspaceState, 'update');
  try {
    await host.commands.get('unode.showSecurity')!();
    const pick = async () => {
      const expected = save.mock.calls.filter(([name]) => name.endsWith(preferenceKey)).length + 1;
      receive({ command: 'pickCodexReviewer' });
      await vi.waitFor(() => expect(save.mock.calls.filter(([name]) => name.endsWith(preferenceKey))).toHaveLength(expected));
      expect(state.get(preferenceKey)).toMatchObject({ model: { connectionId: 'openai', modelId: model } });
    };
    await pick();
    expect(model).toBeTruthy();
    scripts.set(model!, () => ({ text: '{"decision":"allow"}' }));
    const start = requests.length;
    const sent = () => requests.slice(start).filter(row => row.model === model);
    expect(await runFixtureRead('decline this model')).not.toContain('fixture read');
    expect(await runFixtureRead('keep this model declined')).not.toContain('fixture read');
    expect(prompts()).toHaveLength(1);
    await pick();
    expect(sent()).toHaveLength(0);
    expect(prompts()).toHaveLength(1);
    answer = 'Allow AI checks';
    expect(await runFixtureRead('review with the reselected model')).toContain('fixture read');
    expect(prompts()).toHaveLength(2);
    expect(sent()).toHaveLength(1);
  } finally {
    save.mockRestore();
    closePanel();
    host.overrides[choice] = original;
    host.overrides[createPicker] = originalPicker;
    host.overrides[createPanel] = originalPanel;
    host.overrides['vscode.window.showWarningMessage'] = consent;
  }
});

describe('the choice for this project and for all projects', () => {
  const key = 'unode.codexReview.preference';
  const model = { connectionId: 'openai', modelId: reviewerModel };
  const projectState = () => new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const overridden = ['vscode.window.showQuickPick', 'vscode.window.createQuickPick', 'vscode.window.createWebviewPanel'] as const;
  const originals = new Map<string, unknown>();
  let panel: { html: string };
  let receive!: (message: unknown) => void;
  let closePanel!: () => void;
  let where = '';
  let what = '';

  beforeEach(async () => {
    for (const name of overridden) originals.set(name, host.overrides[name]);
    const disposable = () => ({ dispose() {} });
    panel = { html: '' };
    host.overrides['vscode.window.createWebviewPanel'] = () => ({
      webview: Object.assign(panel, { cspSource: 'test:', asWebviewUri: (uri: unknown) => uri,
        onDidReceiveMessage: (listener: typeof receive) => { receive = listener; return disposable(); } }),
      onDidDispose: (listener: () => void) => { closePanel = listener; return disposable(); },
      onDidChangeViewState: disposable, reveal() {}, dispose() {},
    });
    host.overrides['vscode.window.showQuickPick'] = async (rows: { label: string }[]) => rows.find(row => row.label === where);
    host.overrides['vscode.window.createQuickPick'] = () => {
      let accept!: () => void;
      const picker = { items: [] as { label: string }[], selectedItems: [] as { label: string }[],
        onDidAccept: (listener: () => void) => { accept = listener; }, onDidHide: disposable, dispose() {},
        show() { picker.selectedItems = picker.items.filter(row => row.label === what); accept(); } };
      return picker;
    };
    host.overrides['vscode.window.showWarningMessage'] = consent;
    scripts.set(reviewerModel, () => ({ text: '{"decision":"allow"}' }));
    await context.globalState.update(key, undefined);
    await host.commands.get('unode.showSecurity')!();
    await pick('This project', 'Use the global choice');
  });
  afterEach(async () => {
    closePanel();
    for (const [name, value] of originals) host.overrides[name] = value;
    await context.globalState.update(key, undefined);
  });

  async function pick(location: 'This project' | 'All projects', label: string) {
    [where, what] = [location, label];
    const save = vi.spyOn(location === 'All projects' ? context.globalState : context.workspaceState, 'update');
    try {
      receive({ command: 'pickCodexReviewer' });
      await vi.waitFor(() => expect(save.mock.calls.filter(([name]) => name.endsWith(key))).toHaveLength(1));
      await Promise.allSettled(save.mock.results.map(result => result.value));
    } finally { save.mockRestore(); }
  }
  /** Another window of the same profile saves its choice; nothing in this window runs. */
  const elsewhereChoose = (choice: unknown) => context.globalState.update(key, choice);
  async function reviewed(label: string) {
    const start = requests.length;
    const result = await runFixtureRead(label);
    const count = requests.slice(start).filter(row => row.model === reviewerModel).length;
    expect(result?.includes('fixture read')).toBe(count > 0);
    return count;
  }

  it('uses the choice another window saved for all projects in the next check', async () => {
    await elsewhereChoose({ enabled: true, model });
    expect(await reviewed('a model from another window')).toBe(1);
    await elsewhereChoose({ enabled: false });
    expect(await reviewed('off from another window')).toBe(0);
    await elsewhereChoose({ enabled: true, model });
    expect(await reviewed('on again from another window')).toBe(1);
    await pick('All projects', 'Off');
    expect(await reviewed('off from this window')).toBe(0);
    await elsewhereChoose({ enabled: true, model });
    expect(await reviewed('another window after this one')).toBe(1);
    await projectState().update(key, undefined);
  });

  it.each([['kept the old value', false], ['already shows the new value', true]] as const)(
    'applies a choice that could not be saved in this window: storage %s', async (label, stored) => {
    await elsewhereChoose({ enabled: true, model });
    const update = context.globalState.update;
    const failing = vi.spyOn(context.globalState, 'update').mockImplementation(async (name: string, value: unknown) => {
      if (stored) await update(name, value);
      throw new Error('Fixture storage failure.');
    });
    where = 'All projects';
    what = 'Off';
    receive({ command: 'pickCodexReviewer' });
    await vi.waitFor(() => expect(failing).toHaveBeenCalled());
    failing.mockRestore();
    expect(await reviewed(`unsaved off, ${label}`)).toBe(0);
    await elsewhereChoose({ enabled: true, model, binding: stored ? undefined : 'changed' });
    expect(await reviewed(`saved by another window later, ${label}`)).toBe(1);
  });

  it.each([
    ['no own choice, a model for all', undefined, { enabled: true, model }, reviewerModel],
    ['no own choice, Automatic for all', undefined, { enabled: true }, 'Automatic'],
    ['no own choice, nothing for all', undefined, undefined, 'Automatic'],
    ['no own choice, Off for all', undefined, { enabled: false }, 'Automatic'],
    ['an own Automatic, a model for all', 'Automatic', { enabled: true, model }, 'Automatic'],
  ] as const)('Turn off, then Turn on in Security: %s', async (_label, own, everywhere, expected) => {
    await elsewhereChoose(everywhere);
    if (own) await pick('This project', own);
    const label = () => /id="pickCodexReviewer">Choose reviewer<\/button> ([^<]*)</.exec(panel.html)?.[1];
    receive({ command: 'setCodexReviewEnabled', enabled: false });
    await vi.waitFor(() => expect(label()).toBe('Off'));
    receive({ command: 'setCodexReviewEnabled', enabled: true });
    await vi.waitFor(() => expect(label()).toBe(expected));
    expect(context.globalState.get(key)).toEqual(everywhere);
  });

  it('keeps an own model over Turn off and Turn on', async () => {
    await elsewhereChoose({ enabled: true });
    const save = vi.spyOn(context.workspaceState, 'update');
    where = 'This project';
    let chosen = '';
    host.overrides['vscode.window.createQuickPick'] = () => {
      let accept!: () => void;
      type Row = { label: string; choice?: { model?: { connectionId: string } } };
      const picker = { selectedItems: [] as Row[], onDidAccept: (listener: () => void) => { accept = listener; },
        onDidHide: () => ({ dispose() {} }), show() {}, dispose() {},
        set items(rows: Row[]) {
          const row = rows.find(item => item.choice?.model?.connectionId === 'openai');
          if (!row || chosen) return;
          chosen = row.label;
          picker.selectedItems = [row];
          queueMicrotask(accept);
        } };
      return picker;
    };
    try {
      receive({ command: 'pickCodexReviewer' });
      await vi.waitFor(() => expect(save.mock.calls.some(([name]) => name.endsWith(key))).toBe(true));
    } finally { save.mockRestore(); }
    const own = projectState().get(key);
    expect(own).toMatchObject({ enabled: true, model: { modelId: chosen } });
    receive({ command: 'setCodexReviewEnabled', enabled: false });
    await vi.waitFor(() => expect(projectState().get(key)).toEqual({ ...own as object, enabled: false }));
    receive({ command: 'setCodexReviewEnabled', enabled: true });
    await vi.waitFor(() => expect(projectState().get(key)).toEqual(own));
    await vi.waitFor(() => expect(panel.html).toContain(`Choose reviewer</button> ${chosen}`));
  });
});

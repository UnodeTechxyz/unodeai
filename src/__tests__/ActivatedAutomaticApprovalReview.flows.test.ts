import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import * as vscode from 'vscode';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { cliProgramStamp } from '../backend/cliRuntime';
import { ReviewAttemptError, ReviewStartError } from '../backend/CodexReview';
import { CODEX_MODEL_CACHE_KEY_V2 } from '../backend/codexModelCache';
import { CLAUDE_MODEL_INVENTORY_KEY } from '../models/ClaudeModelInventory';
import { ModelCatalog } from '../models/ModelCatalog';
import { connectionProfile } from '../routes/ConnectionRegistry';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { canonicalDestination } from '../security/ModelEgressAuthority';
import { ConsentGrantRegistry } from '../security/ConsentGrants';
import * as approvalReviewerSelection from '../security/ApprovalReviewerSelection';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { runReplySuggestionCli } from '../suggestions/ReplySuggestionCli';
import { allowActivatedFixtureCommand, configureActivatedCli } from './support/activatedCliIsolation';
import { agent, base, context, elsewhere, fakeFetch, installActivatedExtension, lastToolResult, pumpWhile, replies, requests,
  scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
const reviewLog: string[] = [];
host.overrides['vscode.window.createOutputChannel'] = () => ({
  append() {}, appendLine() {}, trace() {}, debug() {}, warn() {}, error() {}, show() {}, dispose() {},
  info(message: string) { if (message.startsWith('[approval-review]')) reviewLog.push(message); },
});
vi.mock('../security/ApprovalReviewerModels', async original => ({
  ...await original<typeof import('../security/ApprovalReviewerModels')>(),
  QUALIFIED_APPROVAL_REVIEWER_MODELS: ['deepseek-v4.1-flash', 'deepseek-v4.2-flash', 'gpt-5.4', 'gpt-6.1-terra', 'claude-sonnet-5-5'],
}));
vi.mock('../suggestions/ReplySuggestionCli', async original => ({
  ...await original<typeof import('../suggestions/ReplySuggestionCli')>(), runReplySuggestionCli: vi.fn(),
}));

const flash = 'deepseek-v4.1-flash';
const codex = 'gpt-5.4';
const apiTerra = 'gpt-6.1-terra';
const claude = 'claude-sonnet-5-5';
const pickerModel = 'fixture-text-from-provider';
const worker = 'automatic-review-worker';
const allowedKey = 'fixture-saved-consent';
const standbyKey = 'fixture-api-standby';
let key = 'fixture-initial';
let secondKey: string | undefined;
const modelGets: string[] = [];
const closedModelGets: string[] = [];
const modelPosts: string[] = [];
let holdModels: Promise<void> | undefined;
let holdSecondModels: Promise<void> | undefined;
let failModels = false;
const nativeFetch = globalThis.fetch;
const localProvider = createServer(async (request, response) => {
  const authorization = String(request.headers.authorization);
  modelGets.push(authorization);
  response.once('close', () => { if (!response.writableFinished) closedModelGets.push(authorization); });
  if (request.method !== 'GET' || request.url !== '/v1/models' || request.headers['content-length']) {
    response.writeHead(400).end();
    return;
  }
  await (authorization === 'Bearer fixture-silent' ? holdSecondModels : holdModels);
  response.writeHead(failModels ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [
    { id: authorization === 'Bearer fixture-silent' ? 'deepseek-v4.2-flash' : flash },
    { id: pickerModel }, { id: 'fixture-image', output_modalities: ['image'] },
  ] }));
});
let providerUrl: string;
const program = (name: string) => path.join(base, process.platform === 'win32' ? `${name}.exe` : name);
const outside = path.join(elsewhere, 'read.txt');
const connection = connectionProfile('openai')!;
const secretName = secretStorageKey(connection.apiKeySecretName!);
const secondSecret = secretStorageKey(connectionProfile('openrouter')!.apiKeySecretName!);
const endpoint = canonicalDestination(connection.presentation.endpointDefault!)!.destination;
const keyChanged: ((event: { key: string }) => void)[] = [];
const findKey = async (name: string) => name === secretName ? key : name === secondSecret ? secondKey : undefined;
const readKey = vi.fn(findKey);
const warnings = vi.fn(async (message: string) => message.startsWith('Allow this AI to check commands?') ? 'Allow AI checks' : undefined);
const consentPrompts = () => warnings.mock.calls.filter(([message]) => message.startsWith('Allow this AI to check commands?'));
const setKey = (next: string) => { key = next; for (const fire of keyChanged) fire({ key: secretName }); };
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
let chat: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['chatProvider'];
let openReviewerPicker: () => Promise<void>;

beforeAll(async () => {
  // The real CLI inventory loaders require extension storage outside the workspace.
  context.globalStorageUri.fsPath = path.join(base, 'global');
  await new Promise<void>((resolve, reject) => localProvider.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = localProvider.address();
  if (!address || typeof address === 'string') throw new Error('Missing local HTTP address');
  providerUrl = `http://127.0.0.1:${address.port}/v1/models`;
  Object.assign(context.secrets, {
    get: readKey,
    onDidChange: (listener: (event: { key: string }) => void) => { keyChanged.push(listener); return { dispose() {} }; },
  });
  fs.writeFileSync(outside, 'fixture outside read');
  fs.writeFileSync(program('codex'), 'fixture Codex identity', { mode: 0o700 });
  fs.writeFileSync(program('codex-cold'), 'fixture Codex without inventory', { mode: 0o700 });
  fs.writeFileSync(program('codex-empty'), 'fixture Codex with no models', { mode: 0o700 });
  fs.writeFileSync(program('claude-old'), 'fixture Claude without inventory', { mode: 0o700 });
  fs.writeFileSync(program('claude'), 'fixture Claude identity', { mode: 0o700 });
  const version = '0.155.1';
  const claudeVersion = '2.1.359';
  const checkedAt = new Date().toISOString();
  await context.globalState.update('unode.cliRuntimeChecks.v1', [
    { provider: 'codex-cli', program: program('codex'), version, checkedAt, stamp: cliProgramStamp(program('codex')) },
    { provider: 'codex-cli', program: program('codex-cold'), version, checkedAt, stamp: cliProgramStamp(program('codex-cold')) },
    { provider: 'codex-cli', program: program('codex-empty'), version, checkedAt, stamp: cliProgramStamp(program('codex-empty')) },
    { provider: 'claude-cli', program: program('claude'), version: claudeVersion, checkedAt, stamp: cliProgramStamp(program('claude')) },
  ]);
  await context.globalState.update(CODEX_MODEL_CACHE_KEY_V2, {
    version: 2, entries: ['codex', 'codex-empty'].map(name => ({
      program: program(name), cliVersion: version, capturedAt: checkedAt, models: [{ id: codex, name: codex }],
    })),
  });
  await context.globalState.update(CLAUDE_MODEL_INVENTORY_KEY, [{
    program: program('claude'), version: claudeVersion, models: [{ id: claude, name: claude }],
  }]);
  await context.globalState.update('unode.metadataConsentHosts', [{ host: 'api.openai.com' }, { host: 'openrouter.ai' }]);
  await context.globalState.update('unode.egressConsentHosts', [{ host: 'api.anthropic.com', profileId: 'direct',
    destination: 'https://api.anthropic.com:443', profileRevision: 1 }]);
  await context.globalState.update('unode.codexEgressConsentHosts.v1', ['codex-cold', 'codex-empty'].map(name => {
    const physical = fs.realpathSync.native(program(name));
    return { host: 'api.openai.com', executablePath: process.platform === 'win32' ? physical.toLowerCase() : physical };
  }));
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  await state.update('unode.codexReview.taskMessagesNoticeShown', ['claude-cli']);
  await state.update('unode.approvalReview.apiConsent.v1', [[allowedKey, flash], [standbyKey, apiTerra]].map(([apiKey, model]) => {
    const binding = createHash('sha256').update(JSON.stringify([connection.id, connection.revision, endpoint, apiKey])).digest('hex');
    return [JSON.stringify([binding, model]), true];
  }));
});
afterAll(() => { localProvider.close(); });

installActivatedExtension(host, ready => {
  screen = ready.screen;
  chat = ready.chatProvider;
  openReviewerPicker = () => ready.chatProvider.deps.pickApprovalReviewer();
}, { agents: [agent('senior-dev', 'dev', 'Dev', worker), agent('senior-dev', 'dev2', 'Dev Two', worker)], fetch: async (input, init) => {
  if (['https://api.openai.com/v1/models', 'https://openrouter.ai/api/v1/models'].includes(String(input))) {
    return nativeFetch(providerUrl, init as RequestInit);
  }
  if (typeof init?.body === 'string') {
    const payload = JSON.parse(init.body) as { model?: string };
    if (payload.model && payload.model !== worker) modelPosts.push(payload.model);
  }
  return fakeFetch(input, init);
} });

async function sendRead(label: string, member = 'dev') {
  host.overrides['vscode.window.showWarningMessage'] = warnings;
  scripts.set(flash, () => ({ text: '{"decision":"allow"}' }));
  scripts.set(apiTerra, () => ({ text: '{"decision":"allow"}' }));
  scripts.set(pickerModel, () => ({ text: '{"decision":"allow"}' }));
  const start = requests.length;
  scripts.set(worker, request => lastToolResult(request)
    ? { text: `Finished ${String(request.messages.filter(message => message.role === 'user').at(-1)?.content)}.` }
    : { calls: [{ name: 'read_file', args: { path: outside } }] });
  await screen.select(member);
  await screen.send(`Fixture ${label}`);
  return async () => {
    await pumpWhile(() => !replies(member).some(text => text.includes(`Fixture ${label}.`)), screen.pump);
    return requests.slice(start).filter(row => row.model === worker).map(lastToolResult).filter(Boolean);
  };
}

async function read(label: string) { return (await sendRead(label))(); }

it('uses consented Flash from a cold start with Codex signed in', async () => {
  await vscode.workspace.getConfiguration('unode').update('codexCliPath', program('codex'));
  const cli = vi.mocked(runReplySuggestionCli).mockImplementation(async request => {
    expect(request.admit(program('codex'))).toBe(true);
    request.onSpawn?.();
    return '{"decision":"allow"}';
  });
  try {
    expect(await read('without binding')).toEqual([expect.stringContaining('fixture outside read')]);
    expect(cli).toHaveBeenCalledTimes(1);
    expect(modelGets).toEqual([]);
    expect(modelPosts).toEqual([]);
    setKey(allowedKey);
    expect(await read('with binding')).toEqual([expect.stringContaining('fixture outside read')]);
    expect(modelPosts).toEqual([flash]);
    expect(modelGets).toEqual([]);
    expect(consentPrompts()).toEqual([]);
    expect(cli).toHaveBeenCalledTimes(1);
  } finally {
    await vscode.workspace.getConfiguration('unode').update('codexCliPath', undefined);
    cli.mockReset();
  }
});

const deleteReviewCases = [
  { name: 'returns the checker advice', answer: '{"decision":"return-to-agent","advice":"Use an existing local fixture."}', outcome: 'advice' },
  { name: 'allows a command with unknown Git facts', answer: '{"decision":"allow"}', outcome: 'run' },
  { name: 'rejects an obsolete path answer', answer: '{"decision":"name-delete-paths"}',
    invalidKind: 'delete-answer', deleteFacts: 'unknown' },
  { name: 'rejects a delete answer for a non-delete command', answer: '{"decision":"allow-no-project-delete"}',
    nonDelete: true, invalidKind: 'delete-answer', deleteFacts: 'none' },
  { name: 'rejects a fenced delete answer', answer: '```json\n{"decision":"allow-no-project-delete","reason":"fixture-private-reply"}\n```',
    invalidKind: 'code-fence', deleteFacts: 'unknown' },
  { name: 'rejects an allow with a reason', answer: '{"decision":"allow","reason":"fixture-private-reply"}',
    invalidKind: 'wrong-field', deleteFacts: 'unknown' },
] as const;

const cliStartCases = [
  { name: 'recovers when the checker starts on its second try', start: 'start-failed', answer: '{"decision":"allow"}', outcome: 'run', attempts: 2 },
  { name: 'asks once when both starts fail', start: 'start-failed', answer: '', outcome: 'card', attempts: 2, sentence: 'The AI check could not start' },
  { name: 'asks without retrying a changed program', start: 'program-changed', answer: '', outcome: 'card', attempts: 1, sentence: 'The program for AI command checks changed' },
  { name: 'asks without retrying a changed connection', start: 'connection-changed', answer: '', outcome: 'card', attempts: 1, sentence: 'The connection or permission for AI command checks is no longer current' },
  { name: 'asks without retrying a reached limit', start: 'limit-reached', answer: '', outcome: 'card', attempts: 1, sentence: 'The AI check would exceed this request’s limit' },
  { name: 'asks without retrying a changed request', start: 'request-changed', answer: '', outcome: 'card', attempts: 1, sentence: 'The request changed during the AI check' },
] as const;

describe.each(['cli', 'api'] as const)('%s delete replies through activation', route => {
  const cases = route === 'cli' ? [...deleteReviewCases, ...cliStartCases] : deleteReviewCases;
  it.each(cases.map(fixture => [fixture.name, fixture] as const))('%s', async (_name, fixture) => {
    const programPath = program('codex');
    const cli = vi.mocked(runReplySuggestionCli).mockImplementation(async input => {
      if ('start' in fixture && (fixture.outcome === 'card' || cli.mock.calls.length === 1)) throw new ReviewStartError(fixture.start);
      expect(input.admit(programPath)).toBe(true);
      input.onSpawn?.();
      return fixture.answer;
    });
    const beforeKey = key;
    setKey(route === 'cli' ? 'fixture-initial' : allowedKey);
    const config = vscode.workspace.getConfiguration('unode');
    await config.update('codexCliPath', route === 'cli' ? programPath : undefined);
    const nonDelete = 'nonDelete' in fixture;
    // POSIX starts with the delete so this exercises the unknown-delete evidence path there too.
    const fixtureCommand = process.platform === 'win32'
      ? 'node delete-review-fixture.cjs ; rm -rf delete-review-missing'
      : 'rm -rf delete-review-missing && node delete-review-fixture.cjs';
    const command = nonDelete ? 'npm install -g --offline --dry-run --ignore-scripts --no-audit unode-review-fixture' : fixtureCommand;
    const marker = path.join(workspace, 'delete-review-marker.txt');
    const complete = `Finished ${route}: ${fixture.name}.`;
    const warning = host.overrides['vscode.window.showWarningMessage'];
    const prompted: string[] = [];
    host.overrides['vscode.window.showWarningMessage'] = async (message: string, _options: unknown, ...choices: string[]) => {
      if (choices.includes("Don't run")) {
        prompted.push(message);
        return "Don't run";
      }
      if (choices.includes('Deny') && message.includes(command)) {
        prompted.push(message);
        return 'Deny';
      }
      return warnings(message);
    };
    try {
      fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({
        name: 'approval-fixture', scripts: { 'delete-review-fixture': 'node delete-review-fixture.cjs' },
      }));
      fs.writeFileSync(path.join(workspace, 'delete-review-fixture.cjs'),
        "require('node:fs').writeFileSync('delete-review-marker.txt', 'fixture command ran');\n");
      // Replace the previous row's marker before testing whether this command starts.
      fs.writeFileSync(marker, '');
      allowActivatedFixtureCommand(fixtureCommand, workspace);
      scripts.set(flash, () => ({ text: fixture.answer }));
      scripts.set(worker, request => lastToolResult(request) ? { text: complete } : {
        calls: [{ name: 'run_command', args: { command } }],
      });
      const start = requests.length;
      const logStart = reviewLog.length;
      await screen.select('dev');
      await screen.send(`Run the harmless fixture: ${fixture.name}.`);
      await pumpWhile(() => {
        for (const card of chat.approvals.list()) {
          if (card.command === command) prompted.push(card.warning ?? card.command);
          chat.approvals.resolve(card.id, { action: 'deny' }, 'fixture-user');
        }
        return !replies('dev').includes(complete);
      }, screen.pump);
      const sent = requests.slice(start);
      const api = sent.filter(row => row.model === flash);
      const payloads = route === 'cli' ? cli.mock.calls.map(([input]) => input.transcript) : api.map(row => String(row.messages.at(-1)?.content));
      const logs = reviewLog.slice(logStart);
      const invalid = 'invalidKind' in fixture;
      expect(route === 'cli' ? api : cli.mock.calls).toHaveLength(0);
      const facts = payloads.map(payload => JSON.parse(payload).facts?.deleteReview);
      for (const fact of facts) {
        if (nonDelete) expect(fact).toBeUndefined();
        else expect(fact).toMatchObject({ kind: 'unknown' });
      }
      expect(payloads).toHaveLength('attempts' in fixture ? fixture.attempts : invalid ? 2 : 1);
      const result = sent.filter(row => row.model === worker).map(lastToolResult).find(Boolean);
      expect(result).toBeDefined();
      expect(prompted).toHaveLength(invalid || 'sentence' in fixture ? 1 : 0);
      if ('sentence' in fixture) expect(prompted[0]).toContain(fixture.sentence);
      if ('start' in fixture) {
        const refusals = logs.filter(log => log.includes('outcome=refused-before-start'));
        expect(refusals).toEqual(Array.from({ length: fixture.outcome === 'card' ? fixture.attempts : 1 },
          () => `[approval-review] outcome=refused-before-start reason=${fixture.start}`));
      }
      expect(fs.readFileSync(marker, 'utf8')).toBe('outcome' in fixture && fixture.outcome === 'run' ? 'fixture command ran' : '');
      if ('outcome' in fixture && fixture.outcome === 'advice') expect(result).toContain('Use an existing local fixture.');
      if (nonDelete) expect(result).toContain('It installs outside the project, so it was not run.');
      if (invalid) {
        expect(logs).toHaveLength(2);
        for (const log of logs) {
          expect(log).toContain('outcome=invalid-reply');
          expect(log).toContain(`invalidKind=${fixture.invalidKind} deleteFacts=${fixture.deleteFacts}`);
          expect(log).not.toMatch(/fixture-private-reply|delete-review-fixture|unode-review-fixture|allow-no-project-delete|name-delete-paths/);
          expect(log).not.toContain(workspace);
        }
      }
    } finally {
      cli.mockReset();
      host.overrides['vscode.window.showWarningMessage'] = warning;
      await config.update('codexCliPath', undefined);
      setKey(beforeKey);
    }
  });
});

it('explains that no AI checker is available when the automatic candidates were declined', async () => {
  const select = approvalReviewerSelection.selectApprovalReviewer;
  const selection = vi.spyOn(approvalReviewerSelection, 'selectApprovalReviewer').mockImplementation(facts =>
    facts.savedChoice === 'automatic' ? { kind: 'ordinary-card', reason: 'declined' } : select(facts));
  const command = 'npm install -g --offline --dry-run --ignore-scripts --no-audit unode-review-fixture';
  const prompted: string[] = [];
  const warning = host.overrides['vscode.window.showWarningMessage'];
  host.overrides['vscode.window.showWarningMessage'] = async (message: string, _options: unknown, ...choices: string[]) => {
    if (choices.includes("Don't run")) {
      prompted.push(message);
      return "Don't run";
    }
    return warnings(message);
  };
  const complete = 'Finished declined automatic check.';
  scripts.set(worker, request => lastToolResult(request) ? { text: complete } : { calls: [{ name: 'run_command', args: { command } }] });
  try {
    await screen.select('dev');
    await screen.send('Check the harmless fixture with Automatic.');
    await pumpWhile(() => {
      for (const card of chat.approvals.list()) {
        if (card.command === command) prompted.push(card.warning ?? card.command);
        chat.approvals.resolve(card.id, { action: 'deny' }, 'fixture-user');
      }
      return !replies('dev').includes(complete);
    }, screen.pump);
    expect(selection).toHaveBeenCalledWith(expect.objectContaining({ savedChoice: 'automatic' }));
    expect(prompted).toEqual([expect.stringContaining('No AI checker is available for this command.')]);
  } finally {
    selection.mockRestore();
    host.overrides['vscode.window.showWarningMessage'] = warning;
  }
});

it('discovers an API reviewer from a cold start and retains the list beyond the catalog TTL', async () => {
  setKey('fixture-api-only');
  const gets = modelGets.length;
  const posts = modelPosts.length;
  const prompts = consentPrompts().length;
  expect(await read('cold API')).toEqual([expect.stringContaining('fixture outside read')]);
  expect(modelGets.slice(gets)).toEqual(['Bearer fixture-api-only']);
  expect(modelPosts.slice(posts)).toEqual([flash]);
  expect(consentPrompts()).toHaveLength(prompts + 1);
  const now = Date.now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 61_000);
  try {
    expect(await read('aged API')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelGets).toHaveLength(gets + 1);
    expect(modelPosts.slice(posts)).toEqual([flash, flash]);
    expect(consentPrompts()).toHaveLength(prompts + 1);
  } finally { clock.mockRestore(); }
});

it('shares a cold GET between two checks on a changed key', async () => {
  setKey('fixture-concurrent');
  const gets = modelGets.length;
  const posts = modelPosts.length;
  const prompts = consentPrompts().length;
  const lists = vi.spyOn(ModelCatalog.prototype, 'list');
  let release!: () => void;
  holdModels = new Promise<void>(resolve => { release = resolve; });
  try {
    const first = await sendRead('first concurrent');
    await pumpWhile(() => modelGets.length === gets, screen.pump);
    const second = await sendRead('second concurrent', 'dev2');
    await pumpWhile(() => lists.mock.calls.filter(([provider, , apiKey]) =>
      provider === 'openai' && apiKey === 'fixture-concurrent').length < 2, screen.pump);
    release();
    expect(await first()).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(await second()).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelGets.slice(gets)).toEqual(['Bearer fixture-concurrent']);
    expect(modelPosts.slice(posts)).toEqual([flash, flash]);
    expect(consentPrompts()).toHaveLength(prompts + 1);
  } finally { release(); holdModels = undefined; lists.mockRestore(); }
});

it('falls back to the ordinary card on a failed load and retries discovery on the next check', async () => {
  setKey('fixture-retry');
  const gets = modelGets.length;
  const posts = modelPosts.length;
  failModels = true;
  try {
    expect((await read('failed discovery')).join()).not.toContain('fixture outside read');
    expect(modelGets.slice(gets)).toEqual(['Bearer fixture-retry']);
    expect(modelPosts).toHaveLength(posts);
  } finally { failModels = false; }
  expect(await read('recovered discovery')).toContainEqual(expect.stringContaining('fixture outside read'));
  expect(modelGets.slice(gets)).toEqual(['Bearer fixture-retry', 'Bearer fixture-retry']);
  expect(modelPosts.slice(posts)).toEqual([flash]);
});

it('cancels the GET when its only caller reaches the attempt deadline and permits a later check', async () => {
  setKey('fixture-deadline');
  const authorization = 'Bearer fixture-deadline';
  const posts = modelPosts.length;
  let release!: () => void;
  holdModels = new Promise<void>(resolve => { release = resolve; });
  const pendingDeadlines: Array<() => void> = [];
  const schedule = globalThis.setTimeout;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign(
    ((callback: () => void, ms?: number) => {
      if (ms === 50_000) pendingDeadlines.push(callback);
      return schedule(callback, ms);
    }) as typeof setTimeout,
    { __promisify__: schedule.__promisify__ },
  ));
  const gets = () => modelGets.filter(value => value === authorization).length;
  const canceled = () => closedModelGets.filter(value => value === authorization).length;
  try {
    const finish = await sendRead('metadata deadline');
    for (const attempt of [1, 2]) {
      await pumpWhile(() => gets() < attempt || pendingDeadlines.length === 0, screen.pump);
      pendingDeadlines.shift()!();
      await pumpWhile(() => canceled() < attempt, screen.pump);
    }
    expect((await finish()).join()).not.toContain('fixture outside read');
    expect(modelPosts).toHaveLength(posts);
  } finally {
    timer.mockRestore();
    release();
    holdModels = undefined;
  }
  expect(await read('after metadata deadline')).toContainEqual(expect.stringContaining('fixture outside read'));
  expect(gets()).toBe(3);
});

it('uses qualified Claude without looking up any API review credential or inventory', async () => {
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const promptsBefore = consentPrompts().length;
  const noticeKey = 'codex-review:file-text:claude-cli';
  const notice = `Claude CLI (${claude}) receives the proposed action, facts about it, text from files it uses, and your task messages. This provider can be different from the one running the agent. This uses your Claude plan quota.`;
  expect(chat.postRuntimeNoticeOnce('dev', 'codex-review:task-messages:claude-cli', 'Earlier command-check notice.')).toBe(true);
  setKey('fixture-claude');
  await vscode.workspace.getConfiguration('unode').update('claudeCliPath', program('claude'));
  const gets = modelGets.length;
  const posts = modelPosts.length;
  // The worker itself is an API model. Count lookups made from the review flow, separate from the worker's own key.
  const reviewReads: string[] = [];
  readKey.mockImplementation(async name => {
    if (new Error().stack?.match(/automaticReview|readApiReviewCredential/)) reviewReads.push(name);
    return name === secretName ? key : undefined;
  });
  const cli = vi.mocked(runReplySuggestionCli).mockImplementation(async request => {
    expect(request.admit(program('claude'))).toBe(true);
    request.onSpawn?.();
    return '{"decision":"allow"}';
  });
  try {
    expect(await read('Claude precedence')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).toHaveBeenCalledTimes(1);
    const request = cli.mock.calls[0][0];
    expect(request.provider).toBe('claude-cli');
    expect(request.commandReview?.modelId).toBe(claude);
    expect(await read('Claude next command')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).toHaveBeenCalledTimes(2);
    expect(chat.loadHistory('dev').filter((entry: { noticeKey?: string }) => entry.noticeKey === noticeKey))
      .toEqual([expect.objectContaining({ text: notice })]);
    expect(state.get('unode.codexReview.fileTextNoticeShown')).toContain('claude-cli');
    expect(consentPrompts()).toHaveLength(promptsBefore);
    expect(modelGets).toHaveLength(gets);
    expect(modelPosts).toHaveLength(posts);
    expect(reviewReads).toEqual([]);
  } finally {
    await vscode.workspace.getConfiguration('unode').update('claudeCliPath', undefined);
    readKey.mockImplementation(findKey);
    cli.mockReset();
  }
});

it('refreshes Claude after its program changed while only API members are running', async () => {
  const executable = program('claude');
  fs.appendFileSync(executable, 'updated fixture');
  const fixture = path.join(base, 'claude-models.cjs');
  fs.writeFileSync(fixture, `
    if (process.argv.includes('--version')) console.log('2.1.359 (Claude Code)');
    else require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
      const request = JSON.parse(line);
      console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success',
        request_id: request.request_id, response: { models: [{ id: '${claude}', name: '${claude}' }] } } }));
      process.stdin.destroy();
    });
  `);
  const spawned = vi.fn();
  configureActivatedCli({ executable, args: () => [fixture] }, spawned);
  await vscode.workspace.getConfiguration('unode').update('claudeCliPath', executable);
  const cli = vi.mocked(runReplySuggestionCli).mockImplementation(async request => {
    expect(request.admit(executable)).toBe(true);
    request.onSpawn();
    return '{"decision":"allow"}';
  });
  try {
    expect(await read('Claude after program change')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).toHaveBeenCalledWith(expect.objectContaining({ provider: 'claude-cli',
      commandReview: expect.objectContaining({ modelId: claude }) }), expect.anything());
    expect(spawned.mock.calls.filter(([, , args]) => args.includes('stream-json'))).toHaveLength(1);
  } finally {
    configureActivatedCli();
    await vscode.workspace.getConfiguration('unode').update('claudeCliPath', undefined);
    cli.mockReset();
  }
});

it('remembers that old Claude cannot list models and uses the normal API route', async () => {
  const executable = program('claude-old');
  const fixture = path.join(base, 'claude-old-models.cjs');
  fs.writeFileSync(fixture, `if (process.argv.includes('--version')) console.log('2.1.357 (Claude Code)');`);
  const spawned = vi.fn();
  configureActivatedCli({ executable, args: () => [fixture] }, spawned);
  setKey('fixture-old-claude');
  const posts = modelPosts.length;
  const prompts = consentPrompts().length;
  await vscode.workspace.getConfiguration('unode').update('claudeCliPath', executable);
  try {
    expect(await read('old Claude first')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(await read('old Claude next')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelPosts.slice(posts)).toEqual([flash, flash]);
    expect(consentPrompts()).toHaveLength(prompts + 1);
    expect(spawned.mock.calls.filter(([, file]) => file === executable).map(([, , args]) => args)).toEqual([['--version']]);
  } finally {
    configureActivatedCli();
    await vscode.workspace.getConfiguration('unode').update('claudeCliPath', undefined);
  }
});

it('loads a missing Codex account list without loading API models or asking for new consent', async () => {
  const executable = program('codex-cold');
  const fixture = path.join(base, 'codex-models.cjs');
  fs.writeFileSync(fixture, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      const result = request.method === 'model/list' ? { data: [{ id: '${codex}', model: '${codex}', displayName: '${codex}' }] } : {};
      if (request.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
      if (request.method === 'model/list') process.stdin.destroy();
    });
  `);
  const spawned = vi.fn();
  configureActivatedCli({ executable, args: () => [fixture] }, spawned);
  setKey('fixture-cold-codex');
  const gets = modelGets.length;
  const prompts = consentPrompts().length;
  const cli = vi.mocked(runReplySuggestionCli).mockImplementation(async request => {
    expect(request.admit(executable)).toBe(true);
    request.onSpawn();
    return '{"decision":"allow"}';
  });
  await vscode.workspace.getConfiguration('unode').update('codexCliPath', executable);
  try {
    expect(await read('cold Codex account')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex-cli',
      commandReview: expect.objectContaining({ modelId: codex }) }), expect.anything());
    expect(spawned.mock.calls.filter(([, , args]) => args.includes('app-server'))).toHaveLength(1);
    expect(modelGets).toHaveLength(gets);
    expect(consentPrompts()).toHaveLength(prompts);
  } finally {
    configureActivatedCli();
    await vscode.workspace.getConfiguration('unode').update('codexCliPath', undefined);
    cli.mockReset();
  }
});

it('uses an exact API grant if Codex returned no models and there is no allowed Flash', async () => {
  const executable = program('codex-empty');
  fs.appendFileSync(executable, 'new program with the same version');
  const fixture = path.join(base, 'codex-empty-models.cjs');
  fs.writeFileSync(fixture, `
    if (process.argv.includes('--version')) console.log('codex-cli 0.155.1');
    else if (process.argv.includes('login')) console.log('Logged in using ChatGPT');
    else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const request = JSON.parse(line);
      if (request.id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { data: [] } }));
      if (request.method === 'model/list') process.stdin.destroy();
    });
  `);
  const spawned = vi.fn();
  configureActivatedCli({ executable, args: () => [fixture] }, spawned);
  setKey(standbyKey);
  const gets = modelGets.length;
  const posts = modelPosts.length;
  const prompts = consentPrompts().length;
  await vscode.workspace.getConfiguration('unode').update('codexCliPath', executable);
  try {
    expect(await read('no Codex models with exact API grant')).toContainEqual(expect.stringContaining('fixture outside read'));
    const codexCalls = spawned.mock.calls.filter(([, file]) => file === executable).map(([, , args]) => args[0]);
    expect(codexCalls).toEqual(['--version', 'login', 'app-server']);
    expect(modelPosts.slice(posts)).toEqual([apiTerra]);
    expect(modelGets).toHaveLength(gets);
    expect(consentPrompts()).toHaveLength(prompts);
  } finally {
    configureActivatedCli();
    await vscode.workspace.getConfiguration('unode').update('codexCliPath', undefined);
  }
});

it('uses an arrived API list while another provider is silent', async () => {
  setKey('fixture-first-ready');
  secondKey = 'fixture-silent';
  let release!: () => void;
  holdSecondModels = new Promise<void>(resolve => { release = resolve; });
  const posts = modelPosts.length;
  try {
    const result = await sendRead('first ready API');
    await pumpWhile(() => !modelGets.includes('Bearer fixture-silent'), screen.pump);
    await pumpWhile(() => modelPosts.length === posts, screen.pump);
    expect(await result()).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelPosts.slice(posts)).toEqual([flash]);
    await pumpWhile(() => !closedModelGets.includes('Bearer fixture-silent'), screen.pump);
  } finally { release(); holdSecondModels = undefined; secondKey = undefined; }
});

it.each([
  { label: 'N1 next allowed reviewer', apiKey: allowedKey, reason: 'exit-code', expectedCliCalls: 1, expectedPosts: [flash] },
  { label: 'N1 same reviewer without another grant', apiKey: 'fixture-no-review-grant', reason: 'exit-code', expectedCliCalls: 2, expectedPosts: [] },
  { label: 'N1 same reviewer after rate limit', apiKey: allowedKey, reason: 'rate-limited', expectedCliCalls: 2, expectedPosts: [] },
] as const)('$label', async ({ label, apiKey, reason, expectedCliCalls, expectedPosts }) => {
  setKey(apiKey);
  const [gets, posts, prompts] = [modelGets.length, modelPosts.length, consentPrompts().length];
  const executable = program('claude');
  const cli = vi.mocked(runReplySuggestionCli).mockReset().mockImplementation(async request => {
    expect(request.admit(executable)).toBe(true);
    request.onSpawn?.();
    return '{"decision":"allow"}';
  }).mockImplementationOnce(async request => {
    expect(request.admit(executable)).toBe(true);
    request.onSpawn?.();
    throw new ReviewAttemptError(reason, 1);
  });
  await vscode.workspace.getConfiguration('unode').update('claudeCliPath', executable);
  try {
    expect(await read(label)).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelPosts.slice(posts)).toEqual(expectedPosts);
    expect(cli).toHaveBeenCalledTimes(expectedCliCalls);
    expect(await read(label + ' again')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).toHaveBeenCalledTimes(expectedCliCalls + 1);
    expect(modelPosts.slice(posts)).toEqual(expectedPosts);
    expect(modelGets).toHaveLength(gets);
    expect(consentPrompts()).toHaveLength(prompts);
  } finally {
    await vscode.workspace.getConfiguration('unode').update('claudeCliPath', undefined);
    cli.mockReset();
  }
});

it('uses the already-allowed API route when Claude inventory exists without its access grant', async () => {
  setKey(allowedKey);
  const posts = modelPosts.length;
  const claudeAccess = vi.spyOn(ConsentGrantRegistry.prototype, 'hasModel').mockReturnValue(false);
  const cli = vi.mocked(runReplySuggestionCli).mockReset().mockResolvedValue('{"decision":"allow"}');
  await vscode.workspace.getConfiguration('unode').update('claudeCliPath', program('claude'));
  try {
    expect(await read('Claude inventory without grant')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(cli).not.toHaveBeenCalled();
    expect(modelPosts.slice(posts)).toEqual([flash]);
  } finally {
    claudeAccess.mockRestore();
    cli.mockReset();
    await vscode.workspace.getConfiguration('unode').update('claudeCliPath', undefined);
  }
});

it('preserves this project’s Automatic after two Turn on messages', async () => {
  const preference = 'unode.codexReview.preference';
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const globalChoice = context.globalState.get(preference);
  const previous = state.get(preference);
  const originalPanel = host.overrides['vscode.window.createWebviewPanel'];
  let receive: ((message: unknown) => void) | undefined;
  let close: (() => void) | undefined;
  host.overrides['vscode.window.createWebviewPanel'] = () => ({
    webview: { html: '', cspSource: 'test:', asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; return new vscode.Disposable(() => {}); } },
    onDidDispose: (listener: () => void) => { close = listener; return new vscode.Disposable(() => {}); },
    onDidChangeViewState: () => new vscode.Disposable(() => {}), reveal() {}, dispose() {},
  });
  try {
    await context.globalState.update(preference, { enabled: false });
    await host.commands.get('unode.showSecurity')!();
    expect(receive).toBeDefined();
    receive!({ command: 'setCodexReviewEnabled', enabled: true });
    await vi.waitFor(() => expect(state.get(preference)).toEqual({ enabled: true }));
    await context.globalState.update(preference, { enabled: true, model: { connectionId: 'openai', modelId: flash } });
    receive!({ command: 'setCodexReviewEnabled', enabled: false });
    await vi.waitFor(() => expect(state.get(preference)).toEqual({ enabled: false, automatic: true }));
    // Deliver both clicks before the panel redraw can retire the old button.
    receive!({ command: 'setCodexReviewEnabled', enabled: true });
    receive!({ command: 'setCodexReviewEnabled', enabled: true });
    await screen.pump();
    expect(state.get(preference)).toEqual({ enabled: true });
  } finally {
    close?.();
    await state.update(preference, previous);
    await context.globalState.update(preference, globalChoice);
    host.overrides['vscode.window.createWebviewPanel'] = originalPanel;
  }
});

it('N2 uses ordinary API selection after Codex was declined', async () => {
  setKey('fixture-declined-codex');
  const [gets, posts, prompts] = [modelGets.length, modelPosts.length, consentPrompts().length];
  const cli = vi.mocked(runReplySuggestionCli);
  const calls = cli.mock.calls.length;
  const spawned = vi.fn();
  const executable = program('codex-cold');
  const fixture = path.join(base, 'declined-codex.cjs');
  fs.writeFileSync(fixture, 'process.exit(1);');
  configureActivatedCli({ executable, args: () => [fixture] }, spawned);
  let receive: ((message: unknown) => void) | undefined;
  host.overrides['vscode.window.createWebviewPanel'] = () => ({
    webview: {
      html: '', cspSource: 'test:', asWebviewUri: (uri: vscode.Uri) => uri,
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; return new vscode.Disposable(() => {}); },
    },
    onDidDispose: () => new vscode.Disposable(() => {}),
    onDidChangeViewState: () => new vscode.Disposable(() => {}), reveal() {}, dispose() {},
  });
  await vscode.workspace.getConfiguration('unode').update('codexCliPath', executable);
  try {
    await host.commands.get('unode.showSecurity')!();
    expect(receive).toBeDefined();
    receive!({ command: 'revokeEgress', host: 'api.openai.com', kind: 'codex' });
    expect(await read('declined Codex')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelGets.slice(gets)).toEqual(['Bearer fixture-declined-codex']);
    expect(modelPosts.slice(posts)).toEqual([flash]);
    expect(consentPrompts()).toHaveLength(prompts + 1);
    expect(cli).toHaveBeenCalledTimes(calls);
    expect(spawned.mock.calls.filter(([, file]) => file === executable)).toEqual([]);
  } finally {
    configureActivatedCli();
    delete host.overrides['vscode.window.createWebviewPanel'];
    await vscode.workspace.getConfiguration('unode').update('codexCliPath', undefined);
  }
});

it('opens the reviewer menu before its cold GET completes and uses the chosen provider-only text model', async () => {
  setKey('fixture-picker');
  const gets = modelGets.length;
  const posts = modelPosts.length;
  let release!: () => void;
  holdModels = new Promise<void>(resolve => { release = resolve; });
  let accept!: () => void;
  let hide!: () => void;
  let items: readonly vscode.QuickPickItem[] = [];
  const picker = { get items() { return items; }, set items(next: readonly vscode.QuickPickItem[]) {
    items = next;
    this.activeItems = next.slice(0, 1);
  }, activeItems: [] as readonly vscode.QuickPickItem[], selectedItems: [] as vscode.QuickPickItem[], show: vi.fn(), dispose: vi.fn(),
    onDidAccept: (callback: () => void) => { accept = callback; }, onDidHide: (callback: () => void) => { hide = callback; } };
  host.overrides['vscode.window.showQuickPick'] = async (items: { global?: boolean }[]) => items[0];
  host.overrides['vscode.window.createQuickPick'] = () => picker;
  const opening = openReviewerPicker();
  try {
    await vi.waitFor(() => expect(picker.show).toHaveBeenCalled());
    expect(picker.items.map(item => item.label)).toContain('Automatic');
    expect(picker.items.map(item => item.label)).not.toContain(pickerModel);
    await vi.waitFor(() => expect(modelGets.slice(gets)).toEqual(['Bearer fixture-picker']));
    picker.activeItems = picker.items.filter(item => item.label === 'Automatic');
    release();
    await vi.waitFor(() => expect(picker.items.map(item => item.label)).toContain(pickerModel));
    expect(picker.items.map(item => item.label)).not.toContain('fixture-image');
    expect(picker.activeItems[0]).toBe(picker.items.find(item => item.label === 'Automatic'));
    picker.selectedItems = picker.items.filter(item => item.label === pickerModel);
    accept();
    await opening;
    expect(await read('chosen API model')).toContainEqual(expect.stringContaining('fixture outside read'));
    expect(modelPosts.slice(posts)).toEqual([pickerModel]);
    expect(modelGets).toHaveLength(gets + 1);
  } finally {
    release(); holdModels = undefined; hide?.(); await opening;
    delete host.overrides['vscode.window.showQuickPick'];
    delete host.overrides['vscode.window.createQuickPick'];
  }
});

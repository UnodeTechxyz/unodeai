import { publishedProjectionFields, isProjectionState } from '../views/__tests__/support/transcriptFixture';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync, writeFileSync, unlinkSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The rendered suggestion follows the completed reply and a separate suggestion response.
vi.setConfig({ testTimeout: 60_000 });
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { base, context, fakeFetch, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, requests, scripts, workspace } from './support/activatedHarness';
import { configureActivatedCli } from './support/activatedCliIsolation';

/*
 * v0.9.110 S2 (Codex audit F1): the reply suggestion through the real window. activate(), the registered sidebar, the
 * real session and backend, the real final-reply delivery (inside holdPosts), the real suggestion service on the real
 * one-request transport; only VS Code and HTTP are stood in. The person types and sends, the answer arrives, the
 * suggestion appears as ghost text, and Tab fills an ordinary draft without sending it.
 */

const panels = recordPanels(host);
let screen: any;
let provider: any;
const cliFixture = path.join(base, process.platform === 'win32' ? 'suggestion-fixture.exe' : 'suggestion-fixture');
beforeAll(async () => {
  context.globalStorageUri.fsPath = path.join(base, 'global');
  writeFileSync(cliFixture, 'synthetic reply-suggestion program', { mode: 0o700 });
  const physical = realpathSync.native(cliFixture);
  await context.globalState.update('unode.egressConsentHosts', [{
    host: 'api.anthropic.com', profileId: 'direct', destination: 'https://api.anthropic.com:443', profileRevision: 1,
  }]);
  await context.globalState.update('unode.codexEgressConsentHosts.v1', [{
    host: 'api.openai.com', executablePath: process.platform === 'win32' ? physical.toLowerCase() : physical,
  }]);
});
installActivatedExtension(host, (ready) => { screen = ready.screen; provider = ready.chatProvider; });

describe.each(['claude-cli', 'codex-cli'] as const)('reply suggestion stand-in for %s', connectionId => {
  it.each([0, 34])('times the activated flow and records CLI usage with %i older messages', async oldMessages => {
    const claude = connectionId === 'claude-cli';
    const modelId = claude ? 'haiku' : 'gpt-6.1-luna';
    const setting = claude ? 'claudeCliPath' : 'codexCliPath';
    const timestamps = path.join(base, connectionId + '-' + oldMessages + '.csv');
    const config = (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode');
    const warningsBefore = host.warnings.length;
    const phrase = 'I would use the simpler parser.';
    const childOutput = claude
      ? JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: phrase,
        usage: { input_tokens: 13, output_tokens: 4, cache_read_input_tokens: 2 } })
      : [
        { type: 'item.completed', item: { type: 'agent_message', text: phrase } },
        { type: 'turn.completed', usage: { input_tokens: 15, output_tokens: 4, cached_input_tokens: 2 } },
      ].map(line => JSON.stringify(line)).join('\n');
    const fixtureScript = [
      "const fs = require('node:fs');",
      'const started = Date.now();',
      'process.stdin.resume();',
      "process.stdin.once('end', () => {",
      "  fs.writeFileSync(process.argv[1], String(started) + ',' + String(Date.now()));",
      '  process.stdout.write(process.argv[2]);',
      '});',
    ].join('\n');
    const cliStarts: number[] = [];
    configureActivatedCli({
      executable: cliFixture,
      args: () => ['-e', fixtureScript, timestamps, childOutput],
      started: () => { cliStarts.push(Date.now()); },
    });
    const view = provider.sidebarView.webview;
    const post = view.postMessage;
    const onReply = provider.onReply;
    let ended = 0;
    let offered = 0;
    let shown = 0;
    provider.onReply = function (reply: { from: string; timing?: { settledAt: string } }) {
      if (reply.from === 'pm' && reply.timing) ended = Date.parse(reply.timing.settledAt);
      return onReply.call(this, reply);
    };
    view.postMessage = (message: { command: string }) => {
      if (message.command === 'replySuggestionOffer') offered = Date.now();
      const result = post(message);
      if (message.command === 'replySuggestion' && (screen.page().elements.get('input') as HTMLTextAreaElement).placeholder === phrase) {
        shown = Date.now();
      }
      return result;
    };
    try {
      await config.update(setting, cliFixture);
      await config.update('replySuggestions.model', { connectionId, modelId });
      await screen.select('pm');
      const floor: number = provider.nextSeqs.get('pm') ?? 0;
      const history = Array.from({ length: oldMessages }, (_, index) => ({
        role: index % 2 ? 'agent' : 'user', ts: new Date(index).toISOString(), seq: floor + index,
        text: 'Earlier synthetic transcript. '.repeat(900),
      }));
      for (let index = 0; index < 8; index++) {
        history.push({ role: index % 2 ? 'agent' : 'user', text: 'Recent synthetic transcript.',
          seq: floor + oldMessages + index, ts: new Date(oldMessages + index).toISOString() });
      }
      provider.presentation.replaceTranscript('pm', history);
      provider.nextSeqs.set('pm', floor + history.length);
      provider.resetTranscriptProjection('pm');
      scripts.set('pm-model', () => ({ text: 'Which parser should I use?' }));
      await screen.send('Compare the parsers.');
      await pumpWhile(() => !shown, screen.pump, {
        detail: () => JSON.stringify([ended > 0, offered > 0, cliStarts.length, existsSync(timestamps)]),
      });
      expect(cliStarts).toHaveLength(1);
      const [childStarted, childAnswered] = readFileSync(timestamps, 'utf8').split(',').map(Number);
      const measure = [ended, offered, childStarted, childAnswered, shown].map(at => at - ended);
      expect(measure).toEqual([...measure].sort((a, b) => a - b));
      // One row of numbers only. No transcript, paths, model ids or output text.
      const timingFile = process.env.UNODE_REPLY_SUGGESTION_TIMING_FILE;
      if (timingFile) appendFileSync(timingFile, measure.join(',') + '\n');
      expect(host.warnings).toHaveLength(warningsBefore);

      await host.commands.get('unode.showDashboard')!();
      try {
        const panel = panels.findLast(candidate => candidate.viewType === 'unodeDashboard')!;
        expect(panel.webview.html).toContain('Spend');
        // Usage is saved to disk before Spend counts it. The open page refreshes itself when that write is done.
        await pumpWhile(() => !panel.webview.html.includes('Reply suggestion (included above)'), screen.pump);
        expect(panel.webview.html).toContain('Reply suggestion (included above)');
        expect(panel.webview.html).toMatch(/Reply suggestion \(included above\)[\s\S]{0,600}\b19\b/);
      } finally {
        panels.findLast(candidate => candidate.viewType === 'unodeDashboard')?.dispose();
      }
    } finally {
      view.postMessage = post;
      provider.onReply = onReply;
      await config.update('replySuggestions.model', undefined);
      await config.update(setting, undefined);
      configureActivatedCli();
    }
  });
});

/** The suggestion model answers as a plain chat completion; everything else is the harness's own scripted model. */
async function withSuggestionModel(input: unknown, init?: { body?: unknown; signal?: AbortSignal }): Promise<Response> {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { model?: string; stream?: boolean; tools?: unknown } : undefined;
  if (body?.model !== 'sugg-model') return fakeFetch(input, init);
  requests.push(body as never);
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'Add a regression test for the parser.' } }],
    usage: { prompt_tokens: 40, completion_tokens: 8 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

it('Environment-only key explains saved-key requirement in the image picker', async () => {
  const originalGet = context.secrets.get;
  const overrideNames = ['vscode.window.showQuickPick', 'vscode.window.showInformationMessage', 'vscode.commands.executeCommand'];
  const overrides = new Map(overrideNames.map(name => [name, host.overrides[name]]));
  const before = requests.length;
  let builder: (typeof panels)[number] | undefined;
  try {
    context.secrets.get = async () => undefined as never;
    vi.stubEnv('UNODE_API_KEY', 'environment-image-fixture');
    const choose = vi.fn(async (items: Array<{ id: string }>) => items.find(item => item.id === 'unode'));
    const message = vi.fn(async (_text: string, action: string) => action);
    const execute = vi.fn((name: string, ...args: unknown[]) => host.commands.get(name)?.(...args));
    host.overrides['vscode.window.showQuickPick'] = choose;
    host.overrides['vscode.window.showInformationMessage'] = message;
    host.overrides['vscode.commands.executeCommand'] = execute;
    await host.commands.get('unode.openAgentBuilder')!('dev');
    builder = panels.find(p => p.viewType === 'unodeAgentBuilder');
    await builder!.receive?.({ command: 'chooseMediaModel', payload: 'image-generation' });
    expect(choose).toHaveBeenCalledOnce();
    expect(message).toHaveBeenCalledWith('This image model needs an API key saved in UnodeAi.', 'Open Settings');
    expect(execute).toHaveBeenCalledWith('unode.openSettings', 'providers', 'unode');
    expect(builder!.posted).not.toContainEqual(expect.objectContaining({ command: 'mediaModelPicked' }));
    expect(requests).toHaveLength(before);
  } finally {
    builder?.dispose();
    SettingsPanel.current?.dispose();
    context.secrets.get = originalGet;
    for (const [name, implementation] of overrides) {
      if (implementation === undefined) delete host.overrides[name];
      else host.overrides[name] = implementation;
    }
    vi.unstubAllEnvs();
  }
});

describe('reply suggestion in the activated window', () => {
  it('lists each installed CLI with quota help, saves it, and preserves a removed selection', async () => {
    const config = host.overrides['vscode.workspace.getConfiguration']('unode');
    const executable = (name: string) => path.join(base, process.platform === 'win32' ? `${name}.exe` : name);
    const claude = executable('claude');
    const codex = executable('codex');
    const programs = [[claude, 'claudeCliPath'], [codex, 'codexCliPath']] as const;
    const cardId = 'default:replies';
    const pick = (connectionId: string, modelId: string) => JSON.stringify([connectionId, modelId, '']);
    const httpBefore = requests.length;
    await host.commands.get('unode.openSettings')!('providers');
    const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
    const row = (key = cardId) => (panel.posted as any[]).findLast(message => message.command === 'providerSections' &&
      message.sections.some((section: any) => section.key === key))?.sections.find((section: any) => section.key === key);
    const transcription = () => row('default:transcription').html;
    const transcriptionDefault = config.inspect('transcriptionDefault').globalValue;
    const saveUnavailable = async (value: string, clickId: string) => {
      await panel.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:transcription',
        value, revision: row('default:transcription').version, clickId });
      expect(panel.posted.findLast((message: any) => message.clickId === clickId)).toMatchObject({ kind: 'stale' });
      expect(config.inspect('transcriptionDefault').globalValue).toEqual(transcriptionDefault);
    };
    const refresh = async () => panel.receive?.({ command: 'refreshReplySuggestionChoices' });
    const save = async (value: string, clickId: string) => panel.receive?.({
      command: 'providerAction', action: 'saveNewWorkDefault', cardId, value, revision: row().version, clickId,
    });
    try {
      await vi.waitFor(() => expect(panel.webview.html).toContain('new-work-replies'));
      await panel.receive?.({ command: 'providersReady' });
      expect(row().html).not.toContain('>Claude CLI</option>');
      expect(row().html).not.toContain('>Codex CLI</option>');
      expect(transcription()).not.toMatch(/Claude Code|Codex CLI/);
      writeFileSync(claude, 'synthetic CLI identity', { mode: 0o700 });
      await config.update('claudeCliPath', claude);
      await refresh();
      expect(row().html).toMatch(/<option [^>]*title="Uses your Claude plan quota\. Each suggestion is one CLI request\."[^>]*>Claude CLI<\/option>/);
      expect(row().html).not.toContain('>Codex CLI</option>');
      expect(transcription()).toContain('send audio files to Claude Code for transcription');
      expect(transcription()).not.toContain('Codex CLI');
      await saveUnavailable(pick('claude-cli', 'haiku'), 'transcription-claude-cli');
      await save(pick('claude-cli', 'haiku'), 'choose-claude-cli');
      expect(panel.posted.findLast((message: any) => message.clickId === 'choose-claude-cli')).toMatchObject({ kind: 'ok' });
      expect(config.inspect('replySuggestions.model').globalValue).toEqual({ connectionId: 'claude-cli', modelId: 'haiku' });
      writeFileSync(codex, 'synthetic CLI identity', { mode: 0o700 });
      await config.update('codexCliPath', codex);
      await refresh();
      expect(row().html).toContain('>Claude CLI</option>');
      expect(row().html).toMatch(/<option [^>]*title="Uses your ChatGPT plan quota and the newest small Luna model on your account\. Suggestions are unavailable until a small model is listed\."[^>]*>Codex CLI<\/option>/);
      expect(transcription()).toContain('send audio files to Claude Code or Codex CLI for transcription');
      expect(transcription()).toContain('Choose a speech-to-text provider');
      expect(transcription()).not.toMatch(/<option[^>]*(?:claude-cli|codex-cli)/);
      await saveUnavailable(pick('codex-cli', 'codex-cli-default'), 'transcription-codex-cli');
      unlinkSync(claude);
      await refresh();
      expect(row().html).not.toContain('>Claude CLI</option>');
      expect(row().html).toContain('>Codex CLI</option>');
      expect(transcription()).toContain('send audio files to Codex CLI for transcription');
      expect(transcription()).not.toContain('Claude Code');
      expect(row().html).toContain('Try again or pick another model.');
      await save(pick('codex-cli', 'codex-cli-default'), 'choose-codex-cli');
      expect(panel.posted.findLast((message: any) => message.clickId === 'choose-codex-cli')).toMatchObject({ kind: 'ok' });
      expect(config.inspect('replySuggestions.model').globalValue).toEqual({ connectionId: 'codex-cli', modelId: 'codex-cli-default' });
      unlinkSync(codex);
      await save(pick('codex-cli', 'codex-cli-default'), 'stale-codex-cli');
      expect(panel.posted.findLast((message: any) => message.clickId === 'stale-codex-cli')).toMatchObject({ kind: 'stale' });
      expect(row().html).not.toContain('>Codex CLI</option>');
      expect(transcription()).not.toMatch(/Claude Code|Codex CLI/);
      expect(row().html).toContain('get suggestions from Codex CLI. Try again or pick another model.');
      expect(config.inspect('replySuggestions.model').globalValue).toEqual({ connectionId: 'codex-cli', modelId: 'codex-cli-default' });
      writeFileSync(codex, 'synthetic CLI identity', { mode: 0o700 });
      await refresh();
      expect(row().html).toMatch(/<option [^>]*selected[^>]*>Codex CLI<\/option>/);
      expect(requests).toHaveLength(httpBefore);
    } finally {
      SettingsPanel.current?.dispose();
      for (const [program, key] of programs) {
        await config.update(key, undefined);
        if (existsSync(program)) unlinkSync(program);
      }
      await config.update('replySuggestions.model', undefined);
    }
  });

  it('offers Terra and recommends Luna while leaving Sol out of the curated choices', async () => {
    await host.commands.get('unode.openSettings')!('providers');
    try {
      const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
      await vi.waitFor(() => {
        const picker = panel.webview.html.match(/<select id="new-work-replies"[\s\S]*?<\/select>/)?.[0];
        expect(picker).toContain('gpt-5.6-terra');
        expect(picker).toMatch(/gpt-5\.6-luna[^<]*Recommended/);
        expect(picker).not.toContain('gpt-5.6-sol');
      });
    } finally {
      SettingsPanel.current?.dispose();
    }
  });

  it('keeps a valid saved manual model selectable and declines a new non-text ID', async () => {
    const config = host.overrides['vscode.workspace.getConfiguration']('unode');
    const savedModel = { connectionId: 'unode', modelId: 'fixture-manual-text' };
    const inputBox = host.overrides['vscode.window.showInputBox'];
    const cardId = 'default:replies';
    try {
      await config.update('replySuggestions.model', savedModel);
      await host.commands.get('unode.openSettings')!('providers');
      const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
      await vi.waitFor(() => {
        const picker = panel.webview.html.match(/<select id="new-work-replies"[\s\S]*?<\/select>/)?.[0];
        expect(picker).toMatch(/<option [^>]*selected>Unode · fixture-manual-text<\/option>/);
      });
      await panel.receive?.({ command: 'providersReady' });
      const row = (panel.posted as any[]).findLast(message => message.command === 'providerSections')
        ?.sections.find((section: any) => section.key === cardId);
      host.overrides['vscode.window.showInputBox'] = vi.fn(async () => 'gpt-live-transcribe');
      await panel.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId,
        clickId: 'reject-transcription', value: 'pick:unode', revision: row.version });
      expect(panel.posted.findLast((message: any) => message.clickId === 'reject-transcription'))
        .toMatchObject({ kind: 'denied', text: 'Choose a model that writes chat replies.' });
      expect(config.inspect('replySuggestions.model').globalValue).toEqual(savedModel);
    } finally {
      if (inputBox === undefined) delete host.overrides['vscode.window.showInputBox'];
      else host.overrides['vscode.window.showInputBox'] = inputBox;
      await config.update('replySuggestions.model', undefined);
      SettingsPanel.current?.dispose();
    }
  });

  it('Environment-only key explains saved-key requirement for reply suggestions', async () => {
    const config = host.overrides['vscode.workspace.getConfiguration']('unode');
    const originalGet = context.secrets.get;
    const before = requests.filter(request => request.model === 'sugg-model').length;
    try {
      context.secrets.get = async (key?: string) => key === secretStorageKey('UNODE_API_KEY') ? undefined as never : originalGet();
      vi.stubEnv('UNODE_API_KEY', 'environment-suggestion-fixture');
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      await host.commands.get('unode.openSettings')!('providers');
      const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
      await vi.waitFor(() => {
        expect(panel.webview.html).toContain('Reply suggestions need an API key saved in UnodeAi.');
        expect(panel.webview.html).toContain('data-key-settings-provider="unode"');
      }, { timeout: 10_000 });
      expect(requests.filter(request => request.model === 'sugg-model')).toHaveLength(before);
    } finally {
      await config.update('replySuggestions.model', undefined);
      context.secrets.get = originalGet;
      SettingsPanel.current?.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('typed message, Send, the real final delivery, ghost text, Tab: an ordinary draft, and nothing sent', async () => {
    vi.stubGlobal('fetch', withSuggestionModel);
    try {
      const timeline: Array<{ command: string; running?: string[] }> = [];
      const view = provider.sidebarView;
      const post = view.webview.postMessage;
      view.webview.postMessage = (message: any) => {
        timeline.push({ command: message.command, ...(isProjectionState(message.command) ? { running: publishedProjectionFields(message).runningAgentIds } : {}) });
        return post(message);
      };
      const config = (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode');
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      scripts.set('pm-model', () => ({ text: 'The parser is fixed.' }));
      await screen.select('pm');
      const typed = screen.page();
      (typed.elements.get('input') as any).value = 'Fix the parser.';
      typed.dispatchElementEvent(typed.elements.get('input'), 'input', {});
      await screen.sendBox();
      await pumpWhile(() => !replies('pm').includes('The parser is fixed.'), screen.pump);
      const page = screen.page();
      const accept = page.elements.get('replySuggestionAccept') as any;
      const announcement = page.elements.get('replySuggestionText') as any;
      const ghost = () => accept.hidden === false && announcement.textContent
        ? String((page.elements.get('input') as any).placeholder ?? '') : '';
      await pumpWhile(() => ghost() === '', screen.pump);

      // The offer came after the state that shows the PM idle, and exactly one suggestion request was made.
      const offered = timeline.findIndex((item) => item.command === 'replySuggestionOffer');
      const stateBefore = timeline.slice(0, offered).findLast((item) => isProjectionState(item.command));
      expect(stateBefore?.running).not.toContain('pm');
      const suggestionRequests = requests.filter((request) => request.model === 'sugg-model');
      expect(suggestionRequests).toHaveLength(1);
      expect((suggestionRequests[0] as unknown as { tools?: unknown; stream?: boolean }).tools).toBeUndefined();
      expect(JSON.stringify(suggestionRequests[0].messages)).toContain('The parser is fixed.');
      expect(ghost()).toBe('Add a regression test for the parser.');

      // Tab fills the draft; nothing is sent, and the PM starts no turn.
      const sendsBefore = page.postedMessages.filter((message: any) => message.command === 'send').length;
      const pmRequestsBefore = requests.filter((request) => request.model === 'pm-model').length;
      const event = { key: 'Tab', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, preventDefault: vi.fn() };
      page.dispatchElementEvent(page.elements.get('input'), 'keydown', event);
      await screen.pump();
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect((page.elements.get('input') as any).value).toBe('Add a regression test for the parser.');
      expect(ghost()).toBe('');
      expect(page.postedMessages.filter((message: any) => message.command === 'send')).toHaveLength(sendsBefore);
      expect(requests.filter((request) => request.model === 'pm-model')).toHaveLength(pmRequestsBefore);
      expect(replies('pm').at(-1)).toBe('The parser is fixed.');
    } finally {
      await (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode').update('replySuggestions.model', undefined);
      vi.stubGlobal('fetch', fakeFetch);
    }
  });

  it('explains an unusable suggestion in Settings and leaves Chat as it was', async () => {
    const config = (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode');
    const before = replies('pm').length;
    const reason = 'The model did not return a single short reply.';
    vi.stubGlobal('fetch', async (input: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
      if (typeof init?.body !== 'string' || JSON.parse(init.body).model !== 'sugg-model') return fakeFetch(input, init);
      return new Response(JSON.stringify({ choices: [{ message: { content: { text: 'Wrong shape' } } }] }), { status: 200 });
    });
    scripts.set('pm-model', () => ({ text: 'Which report do you want?' }));
    try {
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      await screen.select('pm');
      await screen.send('List the reports.');
      await pumpWhile(() => replies('pm').at(-1) !== 'Which report do you want?', screen.pump);
      await host.commands.get('unode.openSettings')!('providers');
      const panel = panels.findLast(candidate => candidate.viewType === 'unodeSettings')!;
      await pumpWhile(() => !panel.webview.html.includes(reason) && !JSON.stringify(panel.posted).includes(reason), screen.pump);
      expect(replies('pm')).toHaveLength(before + 1);
      expect((screen.page().elements.get('replySuggestionAccept') as HTMLButtonElement).hidden).toBe(true);
      expect(screen.page().elements.get('replySuggestionText').textContent).toBe('');
    } finally {
      await config.update('replySuggestions.model', undefined);
      SettingsPanel.current?.dispose();
      vi.stubGlobal('fetch', fakeFetch);
    }
  });

  it('suggests while the PM waits for a member and after that background result wakes the PM', async () => {
    const config = (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode');
    let finishWorker!: () => void;
    const workerMayFinish = new Promise<void>(resolve => { finishWorker = resolve; });
    let finishReport!: () => void;
    const reportMayFinish = new Promise<void>(resolve => { finishReport = resolve; });
    let memberWriting = false;
    let pmReporting = false;
    const firstQuestion = 'Should we start with the short version?';
    const report = 'The member finished the short version. Would you like me to review it?';
    const file = 'outline-for-suggestion.md';
    const priorCalls = requests.filter(request => request.model === 'sugg-model').length;
    const suggestionCalls = () => requests.filter(request => request.model === 'sugg-model').slice(priorCalls);
    const accept = () => screen.page().elements.get('replySuggestionAccept') as HTMLButtonElement;
    vi.stubGlobal('fetch', withSuggestionModel);
    scripts.set('pm-model', async request => {
      if (latestUser(request).includes('Async delegation result')) {
        pmReporting = true;
        await reportMayFinish;
        return { text: report };
      }
      if (lastToolResult(request)) return { text: firstQuestion };
      return { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: 'Write a short outline.', contract: {
        version: 2, objective: 'Write a short outline.', expected_deliverable: file, inputs: [],
        effects: { read_files: [], expected_file_effect: 'create' },
        outputs: [{ output_id: 'outline', path: path.join(workspace, file), kind: 'file', required: true }],
        constraints: [], dependencies: [], required_capabilities: { version: 1, capabilities: ['write'] },
        execution_strategy: 'delegate-required',
      } } }] };
    });
    scripts.set('dev-model', async request => {
      if (lastToolResult(request)) return { text: 'The outline is ready.' };
      memberWriting = true;
      await workerMayFinish;
      return { calls: [{ name: 'write_file', args: { path: file, content: 'Short outline.' } }] };
    });
    try {
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      await screen.select('pm');
      await screen.send('Have the member draft an outline.');
      await pumpWhile(() => !memberWriting || accept().hidden || suggestionCalls().length !== 1, screen.pump);
      expect(JSON.stringify(suggestionCalls()[0].messages)).toContain(firstQuestion);
      expect(pmReporting).toBe(false);
      finishWorker();
      await pumpWhile(() => !pmReporting, screen.pump);
      expect(accept().hidden).toBe(true);
      expect(suggestionCalls()).toHaveLength(1);
      finishReport();
      await pumpWhile(() => accept().hidden || suggestionCalls().length !== 2, screen.pump);
      expect(JSON.stringify(suggestionCalls()[1].messages)).toContain(report);
    } finally {
      finishWorker();
      finishReport();
      await config.update('replySuggestions.model', undefined);
      vi.stubGlobal('fetch', fakeFetch);
    }
  });

});

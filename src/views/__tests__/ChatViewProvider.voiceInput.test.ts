import { projectionFixture } from './support/transcriptFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatViewProvider, type ChatViewDeps } from '../ChatViewProvider';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';
import { checkVoicePreviewChromium } from './support/voicePreviewChromium';
import { VoiceInputHost, type VoiceComposer } from '../../media/voice/VoiceInputHost';
import type { LiveTask } from '../../media/TranscriptionHost';
import { createVoiceCaptureAdapter } from '../../media/voice/platform/VoiceCapturePlatform';
import { osDictationHint } from '../../media/voice/platform/OsDictationPlatform';

vi.mock('vscode', () => ({}));

function harness(container: 'sidebar' | 'workbench', fakeVoice?: VoiceInputHost, platform = process.platform, paint = (cb: () => void) => cb(), backup = false) {
  const voice = fakeVoice ?? new VoiceInputHost({
    capture: createVoiceCaptureAdapter(), transcription: { voicePreflight: vi.fn(), transcribe: vi.fn() },
    beginRequest: vi.fn(),
  });
  const deps: ChatViewDeps = {
    listAgents: () => [{ id: 'member', name: 'Member', role: 'developer' }, { id: 'other', name: 'Other', role: 'developer' }],
    send: vi.fn(), interrupt: vi.fn(), interject: vi.fn(), onReply: () => () => {},
    state: { get: () => undefined, update: async () => {} },
    openVoiceSettings: vi.fn(), voiceNotice: vi.fn(), osDictation: () => osDictationHint(platform, true),
    getApprovals: () => ({ command: 'all', write: 'none' }), setApproval: vi.fn(), voiceInput: voice,
  };
  const provider = new ChatViewProvider({} as never, deps);
  provider.selectAgent('member');
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let html: string;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  const draftSurface = backup ? { surface: 'fixture', available: true, seed: [], draftChars: 10_000, surfaceChars: 50_000 } : undefined;
  try { html = (provider as any).getHtml({ cspSource: 'test:' }, container, draftSurface); }
  finally { Object.defineProperty(process, 'platform', original); }
  const page = bootWebviewScript(html, { focusModel: {}, selection: true, window: { requestAnimationFrame: paint } });
  const deliver = (message: unknown) => { for (const listener of page.listeners.message ?? []) listener({ data: message }); };
  const view = { visible: true, webview: { postMessage: vi.fn(async (message: unknown) => { deliver(message); return true; }) } };
  if (container === 'sidebar') (provider as any).sidebarView = view;
  else (provider as any).workbenchPanel = view;
  const generation = (provider as any).voiceGenerations.get(container) as string;
  const receive = (message: unknown, source = container) => (provider as any).onMessage(message, source);
  deliver(projectionFixture(page, (provider as any).currentState()));
  return { provider, page, deps, html, generation, deliver, view, receive };
}


const sessionId = '12345678-1234-1234-1234-123456789abc';
const promiseTicks = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
afterEach(() => { vi.useRealTimers(); });

function syntheticVoice() {
  let composer: VoiceComposer;
  const voice = {
    availability: vi.fn(async () => ({ disclosure: 'Live dictation. Estimated price for 60 seconds.' })),
    start: vi.fn(async (value: VoiceComposer) => { composer = value; return 'starting'; }),
    visible: vi.fn(), heartbeat: vi.fn(), stop: vi.fn(), cancel: vi.fn(),
  };
  return { voice: voice as unknown as VoiceInputHost, fixture: voice, composer: () => composer };
}

async function beginPreview(container: 'sidebar' | 'workbench' = 'sidebar', draft = '', backup = false) {
  const v = syntheticVoice();
  const h = harness(container, v.voice, undefined, undefined, backup);
  const el = (id: string) => h.page.elements.get(id)!;
  const input = el('input');
  input.value = draft;
  (input.setSelectionRange as Function)(draft.length, draft.length);
  h.page.dispatchElementEvent(input, 'input');
  h.receive({ command: 'voiceVisible', generation: h.generation });
  await promiseTicks();
  h.page.dispatchElementEvent(el('voiceStart'), 'click');
  h.receive(h.page.postedMessages.findLast((message: any) => message.command === 'voiceStart'));
  const composer = v.composer();
  const state = { generation: h.generation, sessionId, status: 'Listening', elapsedMs: 1000, limitMs: 60000 };
  composer.update({ ...state, state: 'recording' });
  return { ...h, v, composer, state, el, input, preview: (text: string) => composer.preview?.(sessionId, text) };
}

const livePin = () => ({
  route: { connectionId: 'fixture', connectionLabel: 'Fixture', revision: 1, endpointBase: 'https://fixture.invalid',
    model: 'gpt-live-transcribe', secretName: 'fixture', method: 'realtime' as const,
    contractVersion: 1 as const, maxSeconds: 60 as const, pcmSampleRate: 24000 as const },
  current: () => true, credentialsCurrent: async () => true,
});

function attachVoicePage(provider: ChatViewProvider, container: 'sidebar' | 'workbench') {
  let receive: (message: unknown) => void;
  let visibilityChanged: () => void;
  let pageHidden = false;
  const listener = (callback: () => void) => { visibilityChanged = callback; return { dispose() {} }; };
  const view = {
    visible: true,
    webview: {
      html: '', cspSource: 'test:',
      onDidReceiveMessage(callback: (message: unknown) => void) { receive = callback; return { dispose() {} }; },
      postMessage: vi.fn(async (_message: unknown) => true),
    },
    onDidChangeVisibility: listener, onDidChangeViewState: listener,
    onDidDispose: () => ({ dispose() {} }),
  };
  if (container === 'sidebar') provider.resolveWebviewView(view as never);
  else provider.restoreWorkbench(view as never);
  const page = bootWebviewScript(view.webview.html, {
    document: { isHidden: () => pageHidden }, selection: true,
    window: { requestAnimationFrame: (cb: () => void) => cb() },
  });
  const deliver = (message: unknown) => { for (const cb of page.listeners.message ?? []) cb({ data: message }); };
  view.webview.postMessage.mockImplementation(async message => { deliver(message); return true; });
  const dispatch = (command: string) => {
    const message = page.postedMessages.findLast((m: any) => m.command === command);
    expect(message).toBeDefined();
    receive(message);
  };
  dispatch('transcriptSnapshotRequest');
  return {
    page, html: view.webview.html, button: page.elements.get('voiceStart')!, description: page.elements.get('voiceDescription')!,
    dispatch, deliver, posted: view.webview.postMessage,
    pageVisibility(hidden: boolean) {
      pageHidden = hidden;
      for (const cb of page.listeners.visibilitychange ?? []) cb();
    },
    hostVisibility(visible: boolean) { view.visible = visible; visibilityChanged(); },
  };
}

describe('voice composer', () => {
  it.each(['workbench', 'sidebar'] as const)('refreshes the returning %s after dictation ended while hidden', async returning => {
    const transcription = {
      voicePreflight: vi.fn(), transcribe: vi.fn(),
      livePreflight: async () => livePin(),
      openLive: async () => ({ current: async () => true, appendBatch: vi.fn(), cancel: vi.fn(),
        finish: async (releaseAndFlush: () => Promise<void>) => {
          await releaseAndFlush();
          return { transcript: 'fixture draft', submittedBytes: 0 };
        } }),
    };
    const voice = new VoiceInputHost({
      capture: { availability: async () => ({ supported: true }), start: vi.fn(),
        startStream: async (_spec, events) => {
          events.ready();
          return { stop: async () => ({ samples: 0 }), cancel: vi.fn() };
        } },
      transcription, streaming: { selection: () => 'unode-realtime', transcription },
      beginRequest: () => ({ requestId: 'fixture', boundary: vi.fn(), finish: vi.fn() }),
      now: () => 0, schedule: () => () => {},
      changed: exclude => h.provider.refreshVoiceAvailability(exclude),
    });
    const h = harness('sidebar', voice);
    const owner = attachVoicePage(h.provider, returning === 'workbench' ? 'sidebar' : 'workbench');
    const sibling = attachVoicePage(h.provider, returning);
    owner.dispatch('voiceVisible');
    await vi.waitFor(() => expect(owner.button.disabled).toBe(false));
    owner.page.dispatchElementEvent(owner.button, 'click');
    owner.dispatch('voiceStart');
    await vi.waitFor(() => expect(sibling.button.title).toContain('Voice input is busy.'));
    const busy = sibling.posted.mock.calls.findLast(([message]) => (message as any).reason === 'Voice input is busy.')?.[0];
    owner.dispatch('voiceVisible');
    await vi.waitFor(() => expect(owner.button.dataset.state).toBe('recording'));

    if (returning === 'sidebar') sibling.pageVisibility(true);
    sibling.hostVisibility(false);
    owner.page.dispatchElementEvent(owner.button, 'click');
    owner.dispatch('voiceStop');
    await vi.waitFor(() => expect(owner.posted).toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' })));
    sibling.posted.mockClear();
    sibling.pageVisibility(false);
    sibling.dispatch('voiceVisible');
    await promiseTicks();
    expect(sibling.posted).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceAvailability' }));
    owner.posted.mockClear();
    sibling.hostVisibility(true);
    await vi.waitFor(() => expect(sibling.description.textContent).toContain('Live dictation sends microphone audio'));
    expect(owner.posted).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceAvailability' }));
    expect(sibling.button.title).not.toContain('Voice input is busy.');
    expect(sibling.button.disabled).toBe(false);
    sibling.deliver(busy);
    expect(sibling.description.textContent).toContain('Live dictation sends microphone audio');
    expect(sibling.button.title).not.toContain('Voice input is busy.');
  });

  it.each(['Escape before contact', 'Cancel button before contact', 'Escape during gateway contact', 'gateway failure'] as const)(
    'keeps the draft and reports the appropriate status for %s', async scenario => {
      const transcription = {
        voicePreflight: vi.fn(), transcribe: vi.fn(), livePreflight: async () => livePin(),
        openLive: vi.fn((task: LiveTask) => {
          if (scenario === 'Escape during gateway contact') task.onAttempt?.();
          if (scenario === 'gateway failure') throw new Error('Live dictation failed.');
          return new Promise<never>((_, reject) => {
            task.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
          });
        }),
      };
      const capture = { availability: async () => ({ supported: true }), start: vi.fn(), startStream: vi.fn() };
      const voice = new VoiceInputHost({
        capture, transcription, streaming: { selection: () => 'unode-realtime', transcription },
        beginRequest: () => ({ requestId: 'fixture', boundary: vi.fn(), finish: vi.fn() }),
        now: () => 0, schedule: () => () => {},
      });
      const h = harness('sidebar', voice);
      const input = h.page.elements.get('input')!;
      const button = h.page.elements.get('voiceStart')!;
      input.value = 'existing draft';
      const dispatch = (command: string) => h.receive(h.page.postedMessages.findLast((m: any) => m.command === command));
      dispatch('voiceVisible');
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      h.page.dispatchElementEvent(button, 'click');
      dispatch('voiceStart');
      await vi.waitFor(() => expect(h.page.postedMessages).toContainEqual(expect.objectContaining({ command: 'voiceVisible', sessionId: expect.any(String) })));
      dispatch('voiceVisible');
      await vi.waitFor(() => expect(transcription.openLive).toHaveBeenCalledOnce());
      if (scenario !== 'gateway failure') {
        if (scenario === 'Cancel button before contact') h.page.dispatchElementEvent(button, 'click');
        else h.page.dispatchElementEvent(input, 'keydown', { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() });
        dispatch('voiceCancel');
      }
      expect(button.dataset.state).toBe('idle');
      const status = h.page.elements.get('voiceStatus')!.textContent;
      if (scenario === 'gateway failure') {
        expect(h.deps.voiceNotice).toHaveBeenCalledExactlyOnceWith('warning', 'Live dictation failed.');
      } else if (scenario === 'Escape during gateway contact') {
        expect(status).toBe('Live dictation cancelled. A charge may have occurred.');
        expect(h.deps.voiceNotice).toHaveBeenCalledExactlyOnceWith('warning', status);
      } else {
        expect(status).toBe('Live dictation cancelled.');
        expect(h.deps.voiceNotice).not.toHaveBeenCalled();
      }
      expect(input.value).toBe('existing draft');
      expect(capture.startStream).not.toHaveBeenCalled();
      expect(h.deps.send).not.toHaveBeenCalled();
    },
  );

  it('explains the missing key on the disabled mic and leaves setup to Open Settings', async () => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    h.deps.getRepairState = async () => 'missing-credential';
    h.deps.runRepairAction = vi.fn();
    const { page, html, button, dispatch } = attachVoicePage(h.provider, 'sidebar');
    dispatch('voiceVisible');
    await vi.waitFor(() => expect(button.title).toContain('This connection needs an API key.'));
    expect(button.disabled).toBe(true);
    expect(button.title).toContain('This connection needs an API key. To complete setup, choose Open Settings.');
    expect(html).toMatch(/id="voiceStart"[^>]+aria-describedby="voiceSetupDescription /);
    expect(page.elements.get('voiceSetupDescription')!.textContent).toBe('This connection needs an API key. To complete setup, choose Open Settings.');
    page.dispatchElementEvent(button, 'click');
    expect(page.postedMessages).not.toContainEqual(expect.objectContaining({ command: 'voiceStart' }));
    expect(v.fixture.start).not.toHaveBeenCalled();
    const card = (page.elements.get('transcript')!.children as WebviewElement[]).find(node => node.className === 'repair');
    const action = (card?.children as WebviewElement[]).find(node => node.textContent === 'Open Settings')!;
    page.dispatchElementEvent(action, 'click');
    dispatch('repairAction');
    expect(h.deps.runRepairAction).toHaveBeenCalledExactlyOnceWith('missing-credential');
  });

  it('refreshes the other visible view after live dictation finishes', async () => {
    const transcription = {
      voicePreflight: vi.fn(), transcribe: vi.fn(),
      livePreflight: async () => ({
        route: { connectionId: 'fixture', connectionLabel: 'Fixture', revision: 1, endpointBase: 'https://fixture.invalid',
          model: 'gpt-live-transcribe', secretName: 'fixture', method: 'realtime' as const,
          contractVersion: 1 as const, maxSeconds: 60 as const, pcmSampleRate: 24000 as const },
        current: () => true, credentialsCurrent: async () => true,
      }),
      openLive: async () => ({ current: async () => true, appendBatch: vi.fn(), cancel: vi.fn(),
        finish: async (releaseAndFlush: () => Promise<void>) => {
          await releaseAndFlush();
          return { transcript: 'fixture draft', submittedBytes: 0 };
        } }),
    };
    const voice = new VoiceInputHost({
      capture: { availability: async () => ({ supported: true }), start: vi.fn(),
        startStream: async (_spec, events) => {
          events.ready();
          return { stop: async () => ({ samples: 0 }), cancel: vi.fn() };
        } },
      transcription, streaming: { selection: () => 'unode-realtime', transcription },
      beginRequest: () => ({ requestId: 'fixture', boundary: vi.fn(), finish: vi.fn() }),
      now: () => 0, schedule: () => () => {},
      changed: exclude => h.provider.refreshVoiceAvailability(exclude),
    });
    const h = harness('sidebar', voice);
    const workbench = { visible: true, webview: { postMessage: vi.fn(async (_message: unknown) => true) } };
    const generation = 'fixture-workbench';
    (h.provider as any).workbenchPanel = workbench;
    (h.provider as any).voiceGenerations.set('workbench', generation);
    h.receive({ command: 'voiceStart', generation: h.generation, attempt: 1, agentId: 'member' });
    await vi.waitFor(() => expect(workbench.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      command: 'voiceAvailability', generation, reason: 'Voice input is busy.',
    })));
    const state = h.view.webview.postMessage.mock.calls.map(([message]) => message as Record<string, unknown>)
      .find(message => message.command === 'voiceState' && message.state === 'starting')!;
    h.receive({ command: 'voiceVisible', generation: h.generation, sessionId: state.sessionId });
    await vi.waitFor(() => expect(h.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ state: 'recording' })));
    h.receive({ command: 'voiceStop', generation: h.generation, sessionId: state.sessionId });
    await vi.waitFor(() => expect(workbench.webview.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      command: 'voiceAvailability', generation, disclosure: expect.any(String),
    })));
    expect(workbench.webview.postMessage.mock.lastCall?.[0]).not.toHaveProperty('reason');
    expect(h.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult', text: 'fixture draft' }));
  });

  it('paints the generated composer in Chromium and preserves native undo on cancel', async ctx => {
    const browser = process.env.UNODE_PREVIEW_BROWSER;
    if (!browser) return ctx.skip('UNODE_PREVIEW_BROWSER is unset');
    await checkVoicePreviewChromium(browser, container => {
      const h = harness(container, syntheticVoice().voice);
      return { html: h.html, generation: h.generation, projection: projectionFixture(h.page, (h.provider as any).currentState()) };
    });
  }, 60_000);

  it('reports an empty final outside the composer without changing the draft', async () => {
    const v = syntheticVoice();
    const h = harness('workbench', v.voice);
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    const input = h.page.elements.get('input')!;
    input.value = 'existing draft';
    h.page.dispatchElementEvent(h.page.elements.get('voiceStart')!, 'click');
    h.receive(h.page.postedMessages.findLast((m: any) => m.command === 'voiceStart'));
    const state = { generation: h.generation, sessionId, elapsedMs: 1000, limitMs: 60000 };
    v.composer().update({ ...state, state: 'starting', status: 'Connecting' });
    v.composer().update({ ...state, state: 'complete', status: 'No speech transcribed.' });
    expect(h.deps.voiceNotice).toHaveBeenCalledExactlyOnceWith('information', 'No speech transcribed.');
    expect(input.value).toBe('existing draft');
    expect(h.page.elements.get('voiceStart')!.dataset.state).toBe('idle');
    expect(h.deps.send).not.toHaveBeenCalled();
  });
  it.each(['sidebar', 'workbench'] as const)('inserts only the matching complete result in %s', async container => {
    const v = syntheticVoice();
    const h = harness(container, v.voice);
    const el = (id: string) => h.page.elements.get(id)!;
    const click = (id: string) => h.page.dispatchElementEvent(el(id), 'click');
    const receive = (message: object) => h.receive({ generation: h.generation, ...message });
    receive({ command: 'voiceVisible' });
    await promiseTicks();
    expect(el('voiceDescription').textContent).toContain('Estimated price');
    expect(el('voiceStart').disabled).toBe(false);
    expect(h.html).not.toMatch(/getUserMedia|MediaRecorder|new WebSocket/);
    const input = el('input');
    input.value = 'typed draft';
    h.page.dispatchElementEvent(input, 'input');
    (input.setSelectionRange as Function)(0, 5, 'forward');
    click('voiceStart');
    const start = h.page.postedMessages.findLast((message: any) => message.command === 'voiceStart');
    h.receive(start);
    const composer = v.composer();
    const state = { generation: h.generation, sessionId, status: 'Listening', elapsedMs: 1000, limitMs: 60000 };
    composer.update({ ...state, state: 'starting' });
    const ack = h.page.postedMessages.findLast((message: any) => message.command === 'voiceVisible' && message.sessionId);
    h.receive(ack);
    expect(v.fixture.visible).toHaveBeenCalledWith(h.generation, sessionId);
    composer.update({ ...state, state: 'recording' });
    expect(el('voiceElapsed').textContent).toBe('1 / 60 s');
    expect(el('voiceStart').dataset.state).toBe('recording');
    expect(el('voiceStart').title).toContain('Stop dictation (Esc to cancel)');
    expect(el('voiceStart').title).toContain('1 / 60 s');
    expect(h.html).toMatch(/<button class="voice-icon" id="voiceStart"[^>]*>\s*<svg/);
    expect(h.html).toMatch(/\.voice-accessible \{[^}]*position: absolute;[^}]*clip-path: inset\(50%\)/);
    expect(h.html).toMatch(/<div class="composer-actions">[\s\S]*?<button class="voice-icon" id="voiceStart"[\s\S]*?<button class="send"/);
    expect(h.html).not.toMatch(/id="voiceControls"|id="voiceStop"|id="voiceCancel"|>Start dictation<|>Stop dictation</);
    composer.preview?.(sessionId, '<b>partial</b>');
    composer.preview?.(sessionId, 'rapid second preview');
    composer.preview?.('wrong', 'wrong session');
    expect(el('voicePreview').textContent).toBe('Provisional - not in draft: <b>partial</b>');
    expect(el('voiceDraftPreview').hidden).toBe(false);
    expect(el('voiceDraftBefore').textContent).toBe('typed');
    expect(el('voiceDraftWords').textContent).toBe(' <b>partial</b>');
    expect(el('voiceDraftAfter').textContent).toBe(' draft');
    expect(el('voiceDraftWords').innerHTML).toBe('');
    expect(input.value).toBe('typed draft');
    expect(JSON.stringify(h.page.savedStates)).not.toContain('partial');
    composer.update({ ...state, state: 'recording', text: 'not a final' });
    expect(h.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult', text: 'not a final' }));
    const saved = structuredClone(h.page.savedStates.at(-1));
    h.deliver({ command: 'voiceResult', ...state, agentId: 'other', attempt: 1, state: 'complete', text: 'wrong member' });
    h.deliver({ command: 'voiceResult', ...state, agentId: 'member', attempt: 2, state: 'complete', text: 'wrong attempt' });
    h.deliver({ command: 'voiceResult', ...state, agentId: 'member', attempt: 1, sessionId: 'wrong', state: 'complete', text: 'wrong session' });
    h.deliver({ command: 'voiceResult', ...state, agentId: 'member', attempt: 1, generation: 'wrong', state: 'complete', text: 'wrong generation' });
    expect(h.page.savedStates.at(-1)).toEqual(saved);
    click('voiceStart');
    h.receive(h.page.postedMessages.findLast((message: any) => message.command === 'voiceStop'));
    expect(v.fixture.stop).toHaveBeenCalledWith(h.generation, sessionId);
    expect(el('voiceStart').dataset.state).toBe('stopping');
    expect(el('voiceStart').title).toContain('Cancel dictation');
    composer.update({ ...state, state: 'transcribing', status: 'Finishing' });
    expect(el('voiceDraftPreview').hidden).toBe(false);
    composer.update({ ...state, state: 'complete', text: 'final' });
    expect(input.value).toBe('typed final draft');
    expect(el('voiceStart').dataset.state).toBe('idle');
    expect(h.deps.voiceNotice).not.toHaveBeenCalled();
    expect(h.page.activeElement()).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(5);
    expect(input.selectionDirection).toBe('forward');
    expect(el('voicePreview').textContent).toBe('');
    expect(el('voiceDraftPreview').hidden).toBe(true);
    composer.update({ ...state, state: 'complete', text: 'late' });
    expect(input.value).toBe('typed final draft');
    expect(h.deps.send).not.toHaveBeenCalled();
  });

  it.each(['typed draft', ''])('keeps preview out of saved, mirrored and sent text with draft %j', async draft => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const h = await beginPreview('workbench', draft, true);
    const before = h.page.savedStates.length;
    const since = h.page.postedMessages.length;
    h.preview('unfinished words');
    expect(h.input.value).toBe(draft);
    expect(h.page.savedStates).toHaveLength(before);
    expect(h.page.postedMessages).toHaveLength(since);
    vi.advanceTimersByTime(2000);
    h.page.dispatchElementEvent(h.input, 'input');
    h.page.dispatchElementEvent(h.el('send'), 'click');
    const messages = h.page.postedMessages.slice(since) as Array<{ command: string; text?: string }>;
    expect(messages.some(m => m.command === 'voiceCancel')).toBe(true);
    expect(messages.filter(m => m.command === 'draftEdit').map(m => m.text)).toEqual(draft ? [draft] : []);
    expect(messages.filter(m => m.command === 'send').map(m => m.text)).toEqual(draft ? [draft] : []);
    expect(JSON.stringify(messages)).not.toContain('unfinished words');
    expect(JSON.stringify(h.page.savedStates)).not.toContain('unfinished words');
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    h.composer.update({ ...h.state, state: 'complete', text: 'racing final' });
    expect(h.input.value).toBe(draft);
  });

  it('shows the latest preview one second after editing or moving the caret, and only outside composition', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const h = await beginPreview('sidebar', 'A B');
    h.preview('first');
    expect(h.el('voiceDraftPreview').hidden).toBe(false);
    h.page.dispatchElementEvent(h.input, 'pointerdown');
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    h.input.value = 'A B edited';
    h.page.dispatchElementEvent(h.input, 'input');
    h.preview('newest');
    vi.advanceTimersByTime(999);
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    (h.input.setSelectionRange as Function)(0, 1);
    h.page.dispatchElementEvent(h.input, 'selectionchange');
    vi.advanceTimersByTime(1000);
    expect(h.el('voiceDraftPreview').hidden).toBe(false);
    expect(h.el('voiceDraftWords').textContent).toBe(' newest');
    expect(h.el('voiceDraftAfter').textContent).toBe(' B edited');
    h.page.dispatchElementEvent(h.input, 'compositionstart');
    vi.advanceTimersByTime(1500);
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    h.page.dispatchElementEvent(h.input, 'compositionend');
    vi.advanceTimersByTime(999);
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    vi.advanceTimersByTime(1);
    expect(h.el('voiceDraftPreview').hidden).toBe(false);
    expect(h.input.value).toBe('A B edited');
  });

  it.each(['following input', 'input before compositionend', 'disabled', 'switched', 'sibling focus'] as const)('settles the matching final once with %s', async mode => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const h = await beginPreview('sidebar', 'typed');
    h.preview('preview');
    if (mode !== 'disabled') h.page.dispatchElementEvent(h.input, 'compositionstart');
    else h.input.disabled = true;
    h.composer.update({ ...h.state, state: 'complete', text: 'dictated' });
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    if (mode !== 'disabled') {
      expect(h.input.value).toBe('typed');
      if (mode === 'switched') {
        h.provider.selectAgent('other');
        h.deliver(projectionFixture(h.page, (h.provider as any).currentState()));
      }
      if (mode === 'sibling focus') h.receive({ command: 'accessibilityFocus', focused: true }, 'workbench');
      if (mode !== 'following input') {
        h.input.value = 'typed 中文';
        h.page.dispatchElementEvent(h.input, 'input', { isComposing: true });
      }
      h.page.dispatchElementEvent(h.input, 'compositionend');
      (h.input.setSelectionRange as Function)('typed 中文'.length, 'typed 中文'.length);
      if (mode === 'following input') {
        h.input.value = 'typed 中文';
        h.page.dispatchElementEvent(h.input, 'input', { isComposing: false });
      }
    }
    vi.runOnlyPendingTimers();
    h.deliver({ ...h.state, command: 'voiceResult', agentId: 'member', attempt: 1, state: 'complete', text: 'replayed' });
    const expected = { disabled: 'typed dictated', switched: 'typed 中文', 'sibling focus': 'typed 中文 dictated',
      'following input': 'typed 中文 dictated', 'input before compositionend': 'typed 中文 dictated' };
    expect(h.input.value).toBe(expected[mode]);
  });

  it('posts the newest trailing preview, including empty, and clears the pending timer before cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const h = await beginPreview();
    const previews = () => h.view.webview.postMessage.mock.calls.map(([m]) => m as { command: string; text?: string })
      .filter(m => m.command === 'voicePreview').map(m => m.text);
    h.preview('first');
    vi.advanceTimersByTime(100);
    h.preview('middle');
    h.preview('latest');
    vi.advanceTimersByTime(149);
    expect(previews()).toEqual(['first']);
    vi.advanceTimersByTime(1);
    expect(previews()).toEqual(['first', 'latest']);
    h.preview('discarded');
    h.preview('');
    vi.advanceTimersByTime(250);
    expect(previews()).toEqual(['first', 'latest', '']);
    expect(h.el('voiceDraftPreview').hidden).toBe(true);
    const timers = vi.getTimerCount();
    h.preview('pending');
    expect(vi.getTimerCount()).toBe(timers + 1);
    h.composer.update({ ...h.state, state: 'error', status: 'Voice input cancelled.' });
    expect(vi.getTimerCount()).toBe(timers);
    vi.advanceTimersByTime(250);
    expect(previews()).toHaveLength(3);
  });

  it('keeps the preview and final in the original composer when the other visible chat surface gains focus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const h = await beginPreview('sidebar', 'sidebar draft');
    const workbench = harness('workbench', syntheticVoice().voice);
    (h.provider as any).workbenchPanel = workbench.view;
    const workbenchInput = workbench.page.elements.get('input')!;
    workbenchInput.value = 'workbench draft';
    h.v.fixture.cancel.mockClear(); // Ignore cancellation during initial member selection.
    h.preview('first');
    h.preview('pending');
    h.receive({ command: 'accessibilityFocus', focused: false });
    h.receive({ command: 'accessibilityFocus', focused: true }, 'workbench');
    expect(h.v.fixture.cancel).not.toHaveBeenCalled();
    expect(h.el('voiceDraftPreview').hidden).toBe(false);
    expect(h.el('voiceDraftWords').textContent).toBe(' first');
    vi.advanceTimersByTime(250);
    expect(h.el('voiceDraftWords').textContent).toBe(' pending');
    h.page.dispatchElementEvent(h.el('voiceStart'), 'click');
    h.receive(h.page.postedMessages.findLast((message: any) => message.command === 'voiceStop'));
    expect(h.v.fixture.stop).toHaveBeenCalledWith(h.generation, sessionId);
    const result = { ...h.state, state: 'complete' as const, text: 'dictated' };
    h.composer.update(result);
    h.composer.update(result);
    expect(h.input.value).toBe('sidebar draft dictated');
    expect(workbenchInput.value).toBe('workbench draft');
    expect(workbench.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' }));
  });

  it.each(['sidebar', 'workbench'] as const)('rejects wrong surface and invalidates the owner after a member switch in %s', async container => {
    const v = syntheticVoice();
    const h = harness(container, v.voice);
    const start = { command: 'voiceStart', generation: h.generation, attempt: 1, agentId: 'member' };
    h.receive(start, container === 'sidebar' ? 'workbench' : 'sidebar');
    h.receive({ ...start, generation: sessionId });
    h.receive({ ...start, agentId: 'other' });
    expect(v.fixture.start).not.toHaveBeenCalled();
    v.fixture.cancel.mockClear(); // Ignore cancellation during initial member selection.
    h.receive(start);
    const composer = v.composer();
    composer.update({ generation: h.generation, sessionId, state: 'recording', status: 'Listening', elapsedMs: 1000, limitMs: 60000 });
    expect(composer.current()).toBe(true);
    expect(v.fixture.cancel).not.toHaveBeenCalled();
    h.provider.selectAgent('other');
    expect(v.fixture.cancel).toHaveBeenCalledExactlyOnceWith();
    h.provider.selectAgent('member');
    expect(composer.current()).toBe(false);
    composer.update({ generation: h.generation, sessionId, state: 'complete', status: 'Review', text: 'late', elapsedMs: 0, limitMs: 60000 });
    expect(h.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' }));
  });

  it.each([
    { command: 'send', agentId: 'member', text: 'Send this', attachments: [] },
    { command: 'sendWaiting', agentId: 'member', intentId: 'waiting-1', stopSeen: 0 },
    { command: 'interrupt', agentId: 'member' },
  ])('cancels active dictation on $command', message => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    if (message.command === 'interrupt') (h.provider as any).markRunning('member');
    v.fixture.cancel.mockClear(); // Ignore cancellation during initial member selection.
    h.receive({ command: 'voiceStart', generation: h.generation, attempt: 1, agentId: 'member' });
    const composer = v.composer();
    const state = { generation: h.generation, sessionId, elapsedMs: 1000, limitMs: 60000 };
    composer.update({ ...state, state: 'recording', status: 'Listening' });
    expect(composer.current()).toBe(true);
    expect(v.fixture.cancel).not.toHaveBeenCalled();

    h.receive(message);

    expect(v.fixture.cancel).toHaveBeenCalledExactlyOnceWith();
    expect(composer.current()).toBe(false);
    composer.update({ ...state, state: 'complete', status: 'Review', text: 'late' });
    expect(h.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' }));
  });


  it.each(['sidebar', 'workbench'] as const)('cancels the current session and refuses late final or replay in %s', async container => {
    const v = syntheticVoice();
    const h = harness(container, v.voice);
    const el = (id: string) => h.page.elements.get(id)!;
    const click = (id: string) => h.page.dispatchElementEvent(el(id), 'click');
    const last = (command: string) => h.page.postedMessages.findLast((m: any) => m.command === command);
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    click('voiceStart');
    const start = last('voiceStart');
    h.receive(start);
    const composer = v.composer();
    const state = { generation: h.generation, sessionId, elapsedMs: 0, limitMs: 60000 };
    composer.update({ ...state, state: 'starting', status: 'Connecting' });
    composer.update({ ...state, state: 'recording', status: 'Listening' });
    composer.preview?.(sessionId, 'temporary');
    h.receive({ command: 'voiceStop', generation: h.generation, sessionId: '00000000-0000-0000-0000-000000000000' });
    expect(v.fixture.stop).not.toHaveBeenCalled();
    h.page.dispatchElementEvent(el('input'), 'keydown', { key: 'Escape', preventDefault: () => {}, stopPropagation: () => {} });
    h.receive(last('voiceCancel'));
    expect(v.fixture.cancel).toHaveBeenCalledWith(h.generation, sessionId, 'user');
    composer.update({ ...state, state: 'error', status: 'Microphone release not yet confirmed.' });
    expect(h.deps.voiceNotice).toHaveBeenCalledExactlyOnceWith('warning', 'Microphone release not yet confirmed.');
    expect(el('voiceStatus').textContent).toBe('Microphone release not yet confirmed.');
    expect(el('voicePreview').hidden).toBe(true);
    expect(el('voicePreview').textContent).toBe('');
    h.receive(start);
    expect(v.fixture.start).toHaveBeenCalledOnce();
    composer.update({ ...state, state: 'complete', status: 'late', text: 'late' });
    expect(el('input').value).toBe('');
    expect(h.deps.send).not.toHaveBeenCalled();
  });

  it('invalidates capture on a hidden or replaced view', async () => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    h.receive({ command: 'voiceStart', generation: h.generation, attempt: 1, agentId: 'member' });
    const composer = v.composer();
    expect(composer.current()).toBe(true);
    h.view.visible = false;
    (h.provider as any).cancelVoiceSurface('sidebar');
    expect(v.fixture.cancel).toHaveBeenCalledWith(h.generation);
    expect(composer.current()).toBe(false);
    h.view.visible = true;
    expect(composer.current()).toBe(false);
    (h.provider as any).getHtml({ cspSource: 'test:' }, 'sidebar');
    expect(composer.current()).toBe(false);
    composer.update({ generation: h.generation, sessionId, state: 'complete', status: 'late', elapsedMs: 0, limitMs: 60000, text: 'discarded' });
    expect(h.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' }));
  });


  it('waits for the rendered disclosure and sends a session-bound visible acknowledgement', async () => {
    const v = syntheticVoice();
    const frames: Array<() => void> = [];
    const h = harness('sidebar', v.voice, 'win32', cb => { frames.push(cb); });
    const el = (id: string) => h.page.elements.get(id)!;
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    h.page.dispatchElementEvent(el('voiceStart'), 'click');
    h.receive(h.page.postedMessages.findLast((m: any) => m.command === 'voiceStart'));
    const composer = v.composer();
    const ack = () => h.page.postedMessages.findLast((m: any) => m.command === 'voiceVisible' && m.sessionId);
    composer.update({ generation: h.generation, sessionId, elapsedMs: 0, limitMs: 60000, state: 'starting', status: 'Visible disclosure' });
    expect(el('voiceStatus').textContent).toBe('Visible disclosure');
    expect(ack()).toBeUndefined();
    frames.shift()?.();
    expect(ack()).toBeUndefined();
    frames.shift()?.();
    h.receive(ack());
    expect(v.fixture.visible).toHaveBeenCalledWith(h.generation, sessionId);
    composer.update({ generation: h.generation, sessionId, elapsedMs: 0, limitMs: 60000, state: 'error', status: 'Cancelled' });
  });

  it('refuses a final callback for a replaced draft epoch', () => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    let epoch = 1;
    h.deps.draftMirror = { epochsFor: () => ({ member: epoch }) } as any;
    h.receive({ command: 'voiceStart', generation: h.generation, attempt: 1, agentId: 'member' });
    const composer = v.composer();
    expect(composer.current()).toBe(true);
    epoch++;
    expect(composer.current()).toBe(false);
    composer.update({ generation: h.generation, sessionId, state: 'complete', status: 'late', elapsedMs: 0, limitMs: 60000, text: 'discarded' });
    expect(h.view.webview.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceResult' }));
  });

  it('describes Voice input setup and preserves real availability reasons', async () => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    for (const reason of ['Set up in Settings > Providers > Voice input.', 'OS dictation selected.']) {
      v.fixture.availability.mockResolvedValue({ reason });
      h.receive({ command: 'voiceVisible', generation: h.generation });
      await promiseTicks();
      expect(h.page.elements.get('voiceDescription')!.textContent).toBe(reason);
      expect(h.page.elements.get('voiceStart')!.title).toContain(reason);
    }
  });

  it('cancels a preparation before any session is acknowledged', async () => {
    const v = syntheticVoice();
    const h = harness('sidebar', v.voice);
    v.fixture.availability.mockResolvedValue({ disclosure: 'Price estimate unavailable' });
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    const el = (id: string) => h.page.elements.get(id)!;
    expect(el('voiceDescription').textContent).toBe('Price estimate unavailable');
    h.page.dispatchElementEvent(el('voiceStart'), 'click');
    h.receive(h.page.postedMessages.findLast((m: any) => m.command === 'voiceStart'));
    h.page.dispatchElementEvent(el('voiceStart'), 'click');
    h.receive(h.page.postedMessages.findLast((m: any) => m.command === 'voiceCancel'));
    expect(v.fixture.cancel).toHaveBeenCalledWith(h.generation, undefined, 'user');
    expect(v.composer().current()).toBe(false);
    expect(v.fixture.visible).not.toHaveBeenCalled();
  });

  it.each(['needs-setup', 'off', 'os-dictation'] as const)('guides the explicit %s choice on Windows', async outcome => {
    const v = syntheticVoice();
    v.fixture.start.mockResolvedValue(outcome);
    const h = harness('sidebar', v.voice, 'win32');
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    h.page.dispatchElementEvent(h.page.elements.get('voiceStart')!, 'click');
    h.receive(h.page.postedMessages.findLast((message: any) => message.command === 'voiceStart'));
    await promiseTicks();
    expect(h.deps.openVoiceSettings).toHaveBeenCalledTimes(outcome === 'os-dictation' ? 0 : 1);
    if (outcome === 'os-dictation') {
      expect(h.page.elements.get('voiceStatus')!.textContent).toBe('Press Win+H to dictate');
      expect(h.deps.voiceNotice).toHaveBeenCalledExactlyOnceWith('information', 'Press Win+H to dictate');
      expect(h.page.activeElement()).toBe(h.page.elements.get('input'));
    } else expect(h.deps.voiceNotice).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'linux'] as const)('reports OS dictation unsupported on %s', async platform => {
    const v = syntheticVoice();
    v.fixture.start.mockResolvedValue('os-dictation');
    const h = harness('sidebar', v.voice, platform);
    h.receive({ command: 'voiceVisible', generation: h.generation });
    await promiseTicks();
    h.page.dispatchElementEvent(h.page.elements.get('voiceStart')!, 'click');
    h.receive(h.page.postedMessages.findLast((message: any) => message.command === 'voiceStart'));
    await promiseTicks();
    expect(h.page.elements.get('voiceStatus')!.textContent).toBe('OS dictation not supported on this platform.');
    expect(h.deps.openVoiceSettings).toHaveBeenCalledOnce();
  });
});

import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));


const liveFixture = vi.hoisted(() => ({
  events: [] as string[], samples: 0, socketCalls: 0, captureCalls: 0, pcm: (_pcm: Buffer) => {},
  loopback: undefined as string | undefined,
}));
vi.mock('../media/voice/platform/VoiceCapturePlatform', async importOriginal => {
  const original = await importOriginal<typeof import('../media/voice/platform/VoiceCapturePlatform')>();
  return { ...original, createVoiceCaptureAdapter: () => ({
    availability: async () => ({ supported: true }),
    start: () => { throw new Error('Batch capture is not allowed in this fixture'); },
    startStream: async (_spec: unknown, events: import('../media/voice/VoiceCaptureAdapter').VoiceStreamCaptureEvents) => {
      liveFixture.captureCalls++;
      liveFixture.events.push('capture');
      liveFixture.pcm = pcm => { liveFixture.samples += pcm.length / 2; events.pcm(pcm); };
      events.ready();
      return { stop: async () => { liveFixture.events.push('released'); return { samples: liveFixture.samples }; }, cancel: async () => {} };
    },
  }) };
});
const proxyFixture = vi.hoisted(() => {
  const adapter = { readFailureReason: 'Could not read the system proxy', read: async () => () => 'direct' as const };
  return {
    adapter, select: vi.fn(() => adapter),
    policy: vi.fn((_ports: unknown) => ({ proxy: () => 'direct', refreshProxy: async () => {} })),
  };
});
vi.mock('../media/voice/platform/LiveProxyPlatform', () => ({ createPlatformLiveProxy: proxyFixture.select }));
vi.mock('../media/LiveProxyPolicy', () => ({ createLiveProxyPolicy: proxyFixture.policy }));
vi.mock('../media/LiveTranscriptionClient', async importOriginal => {
  const original = await importOriginal<typeof import('../media/LiveTranscriptionClient')>();
  const { EventEmitter } = await import('node:events');
  return { ...original, LiveTranscriptionClient: class extends original.LiveTranscriptionClient {
    constructor(options: ConstructorParameters<typeof original.LiveTranscriptionClient>[0]) {
      if (liveFixture.loopback) {
        super({ ...options, baseUrl: liveFixture.loopback, factory: undefined });
        return;
      }
      super({ ...options, factory: () => {
        liveFixture.socketCalls++;
        const message = (event: unknown) => socket.emit('message', Buffer.from(JSON.stringify(event)), false);
        const socket = Object.assign(new EventEmitter(), { readyState: 1, protocol: '', bufferedAmount: 0,
          send: (data: string, callback: () => void) => {
            const { type } = JSON.parse(data); liveFixture.events.push(type); callback();
            if (type === 'session.update') queueMicrotask(() => message({ type: 'session.updated' }));
            if (type === 'input_audio_buffer.commit') queueMicrotask(() => {
              message({ type: 'input_audio_buffer.committed', item_id: 'fixture' });
              message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'fixture', transcript: 'synthetic final' });
            });
          },
          close: () => { socket.readyState = 3; socket.emit('close', 1000); },
          terminate: () => { socket.readyState = 3; socket.emit('close', 1006); },
        });
        queueMicrotask(() => { socket.emit('open'); message({ type: 'session.created' }); });
        return socket as unknown as import('../media/LiveTranscriptionTransport').LiveSocket;
      } });
    }
  } };
});

import { ChatViewProvider } from '../views/ChatViewProvider';
import { chatScreen, context, installActivatedExtension, requests } from './support/activatedHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const runtimeSentinel = randomUUID();
context.secrets.get = async () => runtimeSentinel;
let screen: ReturnType<typeof chatScreen>;
let provider: ChatViewProvider;
installActivatedExtension(host, ready => { screen = ready.screen; provider = ready.chatProvider; });

it('passes the selected system proxy adapter from activation to live proxy policy', () => {
  expect(proxyFixture.select).toHaveBeenCalledWith(process.platform, process.arch, context.extensionUri.fsPath);
  expect(proxyFixture.policy.mock.calls.some(([ports]) =>
    (ports as { platformProxy?: unknown }).platformProxy === proxyFixture.adapter)).toBe(true);
});

it('activation exposes setup controls in both composers without sending or changing the draft', async () => {
  await screen.select('dev');
  await screen.pump();
  const workbench = chatScreen({
    resolveWebviewView(view: any) {
      host.overrides['vscode.window.createWebviewPanel'] = (viewType: string) => {
        expect(viewType).toBe(ChatViewProvider.workbenchViewType);
        return { visible: true, viewColumn: 1, webview: view.webview,
          onDidChangeViewState: view.onDidChangeVisibility, onDidDispose: () => ({ dispose() {} }), reveal() {} };
      };
      try { provider.openWorkbench(false); }
      finally { delete host.overrides['vscode.window.createWebviewPanel']; }
    },
  });
  const before = requests.length;
  for (const [container, surface] of [['sidebar', screen], ['workbench', workbench]] as const) {
    await surface.pump();
    const page = surface.page();
    const input = page.elements.get('input')!;
    input.value = 'unsent draft';
    page.dispatchElementEvent(input, 'input');
    await surface.pump();
    for (const id of ['voiceStart', 'voiceStatus', 'voiceDescription']) {
      expect(page.elements.has(id)).toBe(true);
    }
    expect(page.elements.get('voiceDescription')!.textContent).toBe('Set up in Settings > Providers > Voice input.');
    expect(page.elements.get('voiceStart')!.title).toContain('Set up in Settings > Providers > Voice input.');
    const received: unknown[] = [];
    page.listeners.message.push((event: any) => received.push(event.data));
    const generation = (provider as any).voiceGenerations.get(container);
    page.postedMessages.push({ command: 'voiceVisible', generation }, { command: 'voiceStart', generation, attempt: 1, agentId: 'dev' });
    await surface.pump();
    expect(received).toContainEqual(expect.objectContaining({ command: 'voiceAvailability', generation, reason: 'Set up in Settings > Providers > Voice input.' }));
    expect(received).toContainEqual(expect.objectContaining({ command: 'voiceGuide', generation, status: 'Choose Voice input: Unode realtime, OS dictation, or Off.' }));
    expect(input.value).toBe('unsent draft');
  }
  expect(requests).toHaveLength(before);
});

it('Environment-only key explains saved-key requirement for live voice', async () => {
  const config = host.overrides['vscode.workspace.getConfiguration']('unode');
  const originalGet = context.secrets.get;
  const originalExecute = host.overrides['vscode.commands.executeCommand'];
  const execute = vi.fn((name: string, ...args: unknown[]) => host.commands.get(name)?.(...args));
  const before = [requests.length, liveFixture.socketCalls, liveFixture.captureCalls];
  const voice = (provider as any).deps.voiceInput as import('../media/voice/VoiceInputHost').VoiceInputHost;
  const page = screen.page();
  try {
    context.secrets.get = async () => undefined as never;
    host.overrides['vscode.commands.executeCommand'] = execute;
    await config.update('voiceDictation', 'unode-realtime');
    vi.stubEnv('UNODE_API_KEY', undefined);
    vi.stubEnv('OPENAI_API_KEY', 'other-provider-fixture');
    expect(await voice.availability('dev')).not.toHaveProperty('keySettingsConnection');
    vi.stubEnv('UNODE_API_KEY', 'environment-voice-fixture');
    provider.refreshVoiceAvailability();
    await vi.waitFor(async () => {
      await screen.pump();
      expect(page.elements.get('voiceKeyRepairText')?.textContent).toBe('Voice needs an API key saved in UnodeAi.');
      expect(page.elements.get('voiceKeyRepair')?.hidden).toBe(false);
    }, { timeout: 10_000 });
    page.dispatchElementEvent(page.elements.get('voiceKeySettings')!, 'click');
    await vi.waitFor(async () => {
      await screen.pump();
      expect(execute).toHaveBeenCalledWith('unode.openSettings', 'providers', 'unode');
    }, { timeout: 10_000 });
    expect([requests.length, liveFixture.socketCalls, liveFixture.captureCalls]).toEqual(before);
  } finally {
    await config.update('voiceDictation', undefined);
    context.secrets.get = originalGet;
    if (originalExecute === undefined) delete host.overrides['vscode.commands.executeCommand'];
    else host.overrides['vscode.commands.executeCommand'] = originalExecute;
    vi.unstubAllEnvs();
  }
});

it('wires the activated live host to authority selection, standby capture and the standalone gated request', async () => {
  const config = host.overrides['vscode.workspace.getConfiguration']('unode');
  const voice = (provider as unknown as { deps: { voiceInput: import('../media/voice/VoiceInputHost').VoiceInputHost } }).deps.voiceInput;
  const updates: import('../media/voice/VoiceInputHost').VoiceUpdate[] = [];
  const composer = { generation: 'synthetic-host-only', agentId: 'dev', current: () => true, update: (u: import('../media/voice/VoiceInputHost').VoiceUpdate) => updates.push(u) };
  const before = requests.length;
  try {
    expect(await voice.start(composer)).toBe('needs-setup');
    await config.update('voiceDictation', 'unode-realtime');
    expect(await voice.start(composer)).toBe('starting');
    expect(updates.at(-1)?.status).toContain('gpt-live-transcribe');
    expect(liveFixture.socketCalls).toBe(0);
    const id = updates.at(-1)!.sessionId;
    voice.visible(composer.generation, id);
    await vi.waitFor(() => expect(liveFixture.captureCalls).toBe(1));
    liveFixture.pcm(Buffer.alloc(3202));
    voice.stop(composer.generation, id);
    await vi.waitFor(() => expect(updates.filter(u => u.text !== undefined)).toHaveLength(1));
    expect(updates.at(-1)?.text).toBe('synthetic final');
    expect(liveFixture.events[0]).toBe('session.update');
    expect(liveFixture.events.filter(e => e === 'input_audio_buffer.append')).toHaveLength(2);
    expect(liveFixture.events.indexOf('released')).toBeLessThan(liveFixture.events.indexOf('input_audio_buffer.commit'));
    expect(requests).toHaveLength(before);
  } finally {
    voice.cancel(); await config.update('voiceDictation', undefined);
  }
});

it('delivers a localhost delta to the active webview before Stop and inserts one final after commit', async () => {
  const config = host.overrides['vscode.workspace.getConfiguration']('unode');
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const events: string[] = [];
  const received: Array<{ command: string; state?: string; sessionId?: string; text?: string }> = [];
  let detach: (() => void) | undefined;
  const before = requests.length;
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    liveFixture.loopback = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    liveFixture.samples = 0;
    wss.on('connection', peer => {
      const send = (event: object) => peer.send(JSON.stringify(event));
      send({ type: 'session.created' });
      peer.on('message', data => {
        const { type } = JSON.parse(data.toString());
        events.push(type);
        if (type === 'session.update') send({ type: 'session.updated' });
        if (type === 'input_audio_buffer.append' && events.filter(e => e === type).length === 1) {
          send({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'fixture', delta: 'pre-stop words' });
        }
        if (type === 'input_audio_buffer.commit') {
          send({ type: 'input_audio_buffer.committed', item_id: 'fixture' });
          send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'fixture', transcript: 'localhost final' });
        }
      });
    });
    screen = chatScreen(provider);
    await screen.select('dev');
    const page = screen.page();
    const listener = (event: any) => received.push(event.data);
    page.listeners.message.push(listener);
    detach = () => page.listeners.message.splice(page.listeners.message.indexOf(listener), 1);
    await config.update('voiceDictation', 'unode-realtime');
    const generation = (provider as any).voiceGenerations.get('sidebar') as string;
    page.postedMessages.push({ command: 'voiceVisible', generation });
    await vi.waitFor(async () => {
      await screen.pump();
      expect(page.elements.get('voiceStart')!.disabled).toBe(false);
    });
    const input = page.elements.get('input')!;
    input.value = '';
    page.dispatchElementEvent(input, 'input');
    page.dispatchElementEvent(page.elements.get('voiceStart')!, 'click');
    await screen.pump();
    const starting = received.find(m => m.command === 'voiceState' && m.state === 'starting');
    expect(starting?.sessionId).toBeTruthy();
    page.postedMessages.push({ command: 'voiceVisible', generation, sessionId: starting!.sessionId });
    await screen.pump();
    await vi.waitFor(() => expect(page.elements.get('voiceStart')!.dataset.state).toBe('recording'));
    liveFixture.pcm(Buffer.alloc(6400));
    await vi.waitFor(() => expect(received).toContainEqual(expect.objectContaining({
      command: 'voicePreview', generation, agentId: 'dev', sessionId: starting!.sessionId, text: 'pre-stop words',
    })));
    expect(page.elements.get('voiceStart')!.dataset.state).toBe('recording');
    expect(page.elements.get('voiceDraftWords')!.textContent).toBe('pre-stop words');
    expect(input.value).toBe('');
    expect(events).not.toContain('input_audio_buffer.commit');
    page.dispatchElementEvent(page.elements.get('voiceStart')!, 'click');
    await screen.pump();
    await vi.waitFor(() => expect(input.value).toBe('localhost final'));
    expect(events.filter(e => e === 'input_audio_buffer.commit')).toHaveLength(1);
    expect(received.filter(m => m.command === 'voiceResult')).toHaveLength(1);
    expect(requests).toHaveLength(before);
  } finally {
    detach?.();
    await config.update('voiceDictation', undefined);
    liveFixture.loopback = undefined;
    for (const peer of wss.clients) peer.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

import { projectionFixture } from './support/transcriptFixture';
import { describe, expect, it, vi } from 'vitest';
import { ChatViewProvider, type ChatViewDeps } from '../ChatViewProvider';
import { bootWebviewScript } from './support/webviewBoot';
import { VoiceInputHost } from '../../media/voice/VoiceInputHost';
import { createVoiceCaptureAdapter } from '../../media/voice/platform/VoiceCapturePlatform';

vi.mock('vscode', () => ({}));

function harness(container: 'sidebar' | 'workbench', fakeVoice?: VoiceInputHost, platform = process.platform) {
  const voice = fakeVoice ?? new VoiceInputHost({
    capture: createVoiceCaptureAdapter(), transcription: { voicePreflight: vi.fn(), transcribe: vi.fn() },
    beginRequest: vi.fn(),
  });
  const deps: ChatViewDeps = {
    listAgents: () => [{ id: 'member', name: 'Member', role: 'developer' }, { id: 'other', name: 'Other', role: 'developer' }],
    send: vi.fn(), interrupt: vi.fn(), interject: vi.fn(), onReply: () => () => {},
    state: { get: () => undefined, update: async () => {} },
    getApprovals: () => ({ command: 'all', write: 'none' }), setApproval: vi.fn(), voiceInput: voice,
  };
  const provider = new ChatViewProvider({} as never, deps);
  provider.selectAgent('member');
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let html: string;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try { html = (provider as any).getHtml({ cspSource: 'test:' }, container); }
  finally { Object.defineProperty(process, 'platform', original); }
  const page = bootWebviewScript(html, { focusModel: {} });
  const deliver = (message: unknown) => { for (const listener of page.listeners.message ?? []) listener({ data: message }); };
  const view = { visible: true, webview: { postMessage: vi.fn(async (message: unknown) => { deliver(message); return true; }) } };
  if (container === 'sidebar') (provider as any).sidebarView = view;
  else (provider as any).workbenchPanel = view;
  const generation = (provider as any).voiceGenerations.get(container) as string;
  return { provider, page, deps, html, generation, deliver, view };
}

describe('voice composer', () => {
  it.each(['sidebar', 'workbench'] as const)('omits all voice controls and ignores stale results in %s', container => {
    const h = harness(container);
    for (const id of ['voiceStart', 'voiceDescription', 'voiceStatus', 'voiceStop', 'voiceTranscribe', 'voiceCancel']) {
      expect(h.html).not.toContain('id="' + id + '"');
      expect(h.page.elements.has(id)).toBe(false);
    }
    const input = h.page.elements.get('input')!;
    input.value = 'typed draft';
    h.page.dispatchElementEvent(input, 'input');
    const saved = structuredClone(h.page.savedStates.at(-1));
    h.deliver({ command: 'voiceResult', generation: h.generation, sessionId: 'fixture', state: 'complete', text: 'late', status: 'Review' });
    for (const listener of h.page.listeners.visibilitychange ?? []) listener();
    h.deliver(projectionFixture(h.page, (h.provider as any).currentState()));
    expect(input.value).toBe('typed draft');
    expect(h.page.savedStates.at(-1)).toEqual(saved);
    expect(h.page.postedMessages.filter((message: any) => message.command.startsWith('voice'))).toEqual([]);
    expect(h.deps.send).not.toHaveBeenCalled();
  });

  it.each(['sidebar', 'workbench'] as const)('refuses forged start and availability before adapter use in %s', async container => {
    const capture = { availability: vi.fn(async () => ({ supported: true as const })), start: vi.fn() };
    const voicePreflight = vi.fn();
    const voice = new VoiceInputHost({ capture, transcription: { voicePreflight, transcribe: vi.fn() }, beginRequest: vi.fn(), schedule: () => () => {} });
    const h = harness(container, voice);
    const receive = (command: string, generation = h.generation) => (h.provider as any).onMessage({ command, generation }, container);
    receive('voiceVisible');
    receive('voiceStart');
    receive('voiceStart', '12345678-1234-1234-1234-123456789abc');
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(capture.availability).not.toHaveBeenCalled();
    expect(capture.start).not.toHaveBeenCalled();
    expect(voicePreflight).not.toHaveBeenCalled();
    expect(h.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceAvailability', reason: expect.any(String) }));
    expect(h.view.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'voiceState', state: 'error' }));
    voice.dispose();
  });

  it.each(['win32', 'darwin', 'linux'] as const)('shows only appropriate composer placeholders on %s', platform => {
    const h = harness('sidebar', undefined, platform);
    const state = (h.provider as any).currentState();
    const input = h.page.elements.get('input')!;
    const suffix = platform === 'win32' ? ' · Win+H to dictate' : '';
    const render = (overrides: Record<string, unknown>) => h.deliver(projectionFixture(h.page, { ...state, ...overrides }));
    render({ mode: 'act' });
    expect(input.placeholder).toBe('Message the selected agent — @path to attach a file' + suffix);
    render({ mode: 'plan' });
    expect(input.placeholder).toBe('[PLAN] Discuss, analyze, and plan only — @file to attach' + suffix);
    render({ repair: { message: 'Repair required' } });
    expect(input.placeholder).toBe('Complete setup to message an agent');
    render({ firstUse: { active: true, text: '', revision: 1, phase: 'idle', suggestions: [] } });
    expect(input.placeholder).toBe('Describe what you want to get done');
  });
});

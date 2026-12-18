/**
 * v0.9.111 (presence-only design of 2026-11-28): the Codex native image tool's presence, per turn, and the collection of
 * its images. Through the real Codex backend, member tools and image registry: features.image_generation is true on a
 * thread start or resume only when the member chose native, may generate now and runs a qualified binary; otherwise
 * false. Images are taken only from App Server imageGeneration events that name this thread and turn. The binary's
 * identity and the qualification lookup are the only stand-ins (a fixture binary cannot be in the shipped record).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveHost } from './attachmentSaveFixtures';
import { removeTemporaryFolders } from './pathSafetyFixtures';
import { managedCodexTransport } from './managedNativeFixtures';
import { fixedCodexProgram } from './codexProgramFixture';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { ImageConnectionRegistry } from '../../image/ImageConnectionRegistry';
import { ImageGenerationHost } from '../../image/ImageGenerationHost';
import { CODEX_NATIVE_IMAGE_BINDING, type MediaSelection } from '../../models/MediaModelSelection';
import { solidScreenshotPng } from './presentationImageFixtures';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeImageAvailability } from '../../image/NativeImageQualification';
import type { AgentConfig } from '../../types';
import type { RequestBoundary } from '../requestBoundary';
import { RequestCeilingGate } from '../../host/RequestCeiling';
import { agentRequestBoundary } from '../../host/RequestLimitBinding';

const runtime = { version: '0.171.0-alpha.13.2', platform: 'win32-x64', sha256: 'a'.repeat(64) };
const identity = vi.hoisted(() => ({ value: undefined as undefined | { version: string; platform: string; sha256: string }, calls: 0 }));
const qualified = vi.hoisted(() => ({ value: true }));
vi.mock('../codexRuntimeIdentity', () => ({ codexRuntimeIdentity: async () => { identity.calls += 1; return identity.value; } }));
vi.mock('../../image/NativeImageQualification', async original => ({
  ...(await original<typeof import('../../image/NativeImageQualification')>()),
  nativeImageAvailability: () => (qualified.value ? { available: true, exposures: ['direct', 'code-mode'] } : { available: false, reason: 'not-qualified' }),
}));
const { CodexBackend, CODEX_CLI_DEFAULT_MODEL, NATIVE_NARROWING_CHECK_MS, NATIVE_IMAGE_USE_BUILT_IN, nativeImageItemFacts } = await import('../CodexBackend');
const { CODEX_REDIRECT_NOTE, CODEX_STEER_FAILED_LINE } = await import('../codexCrossing');

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const remove of cleanup.splice(0).reverse()) await remove(); });
afterAll(removeTemporaryFolders);
beforeEach(() => { identity.value = runtime; identity.calls = 0; qualified.value = true; });

async function member(options: { selection?: MediaSelection; capabilities?: string[]; steerRefused?: boolean; rolloutRequired?: boolean;
  pidForGeneration?: (generation: number) => number | undefined;
  onLoad?: (method: string, generation: number, setSelection: (next: MediaSelection | undefined) => void) => void;
  /** v0.9.111 (S-A/Q3 design §3.1): the member's qualification reader, as the Test-mode activation supplies it. */
  qualification?: (runtime: { version: string; platform: string; sha256: string }) => NativeImageAvailability;
  /** v0.9.111 (presence-only design §3.3): the agent's request boundary, as the host binds it. */
  requestBoundary?: RequestBoundary;
  /** v0.9.111 (presence-only design §3.1): Workspace Trust, read at every use. */
  trusted?: () => boolean;
  /** Codex's audit of 4a114bb6, F1: the member's Codex permission profile, and the person's answer to a card. */
  profile?: AgentConfig['codexPermissionProfile'];
  requestApproval?: (request: unknown) => Promise<{ allow: boolean; note?: string }> } = {}) {
  const h = await saveHost({ ...(options.capabilities ? { capabilities: options.capabilities } : {}), ...(options.trusted ? { trusted: options.trusted } : {}) });
  const tools = h.tools('native-member');
  let selection: MediaSelection | undefined = options.selection ?? CODEX_NATIVE_IMAGE_BINDING;
  const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [] });
  const connections = new ImageConnectionRegistry(() => registry, () => undefined, () => selection);
  const setSelection = (next: MediaSelection | undefined) => { selection = next; connections.invalidateMember('native-member'); };
  const previews: unknown[] = [];
  const images = new ImageGenerationHost(h.assets, { connections, secret: async () => undefined, egress: async () => {}, egressCurrent: () => true,
    fetch: async () => { throw new Error('no API image call is expected'); }, preview: receipt => { previews.push(receipt); } });
  // As the activation gives a Codex member: generate_image stays among the thread's tools whatever the member chose.
  tools.setImageGeneration(images, true);
  const config: AgentConfig = { id: 'native-member', name: 'Native member', role: 'developer', backend: 'codex', skill: '',
    provider: { providerId: 'codex', apiKeySecretName: 'unused' }, model: CODEX_CLI_DEFAULT_MODEL, workingDirectory: h.root,
    allowedTools: ['read', 'write', 'execute'], autoApprove: true, systemPrompt: 'Work.', ...(options.profile ? { codexPermissionProfile: options.profile } : {}) };
  const transport = managedCodexTransport({ ...(options.steerRefused ? { steerRefused: true } : {}),
    ...(options.rolloutRequired ? { rolloutRequired: true } : {}), ...(options.pidForGeneration ? { pidForGeneration: options.pidForGeneration } : {}),
    ...(options.onLoad ? { onLoad: (method: string, generation: number) => options.onLoad!(method, generation, setSelection) } : {}) });
  let treeStops = 0;
  const backend = new CodexBackend(config, undefined, { spawn: transport.spawn, launchProgram: fixedCodexProgram('C:/tools/codex.exe'),
    hostFileTools: tools,
    ...(options.qualification ? { nativeImageQualification: options.qualification } : {}),
    ...(options.requestBoundary ? { requestBoundary: options.requestBoundary } : {}),
    ...(options.requestApproval ? { requestApproval: options.requestApproval as never } : {}),
    access: () => ({ trusted: true, restricted: false, readRoots: [h.root], writeRoots: [h.root] }),
    killProcessTree: async () => { treeStops += 1; await transport.stop(); } });
  cleanup.push(() => h.assets.dispose(), () => { tools.retire(); images.dispose(); connections.dispose(); }, () => backend.stop());
  const features = (method: 'thread/start' | 'thread/resume', index = 0) =>
    transport.messages.filter(m => m.method === method)[index]?.params.config.features;
  const turn = async (text: string, expectedTurns: number, mode?: 'plan') => {
    backend.sendUserTurn(text, mode ? { mode } : undefined);
    await vi.waitFor(() => expect(transport.messages.filter(m => m.method === 'turn/start')).toHaveLength(expectedTurns));
  };
  const finish = async () => {
    // A turn with nothing visible is retried once on the same thread; a reply makes it an ordinary completed turn.
    transport.notify('item/completed', { threadId: 'thread-native', turnId: 'turn-native', item: { type: 'agentMessage', id: `reply-${Date.now()}`, text: 'Done.' } });
    transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: 'turn-native', status: 'completed' } });
    await vi.waitFor(() => expect((backend as unknown as { turnId?: string }).turnId).toBeUndefined());
  };
  const events: Array<{ kind: string; text?: string; line?: string }> = [];
  backend.onEvent(event => events.push(event as { kind: string; text?: string }));
  return { backend, transport, features, turn, finish, images, previews, events, root: h.root, setSelection, treeStops: () => treeStops };
}

const loads = (m: Awaited<ReturnType<typeof member>>) => m.transport.messages.filter(x => x.method === 'thread/start' || x.method === 'thread/resume');
const replacements = (m: Awaited<ReturnType<typeof member>>) =>
  m.events.filter(e => e.kind === 'log' && /native image generation for this agent changed/.test(String(e.line))).length;

it('is present only when the member chose native, may generate and runs a qualified binary, with no hook or discovery', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  expect(m.features('thread/start')).toEqual({ image_generation: true });
  expect(m.backend.nativeImagePresence()).toMatchObject({ enabled: true, exposures: ['direct', 'code-mode'] });
  // Presence-only: one load, no ephemeral discovery thread, no hook overlay, no hook inventory, no environment policy.
  expect(loads(m).map(x => [x.method, x.params.ephemeral === true])).toEqual([['thread/start', false]]);
  expect(loads(m)[0].params.config).not.toHaveProperty('hooks');
  expect(loads(m)[0].params.config).not.toHaveProperty('shell_environment_policy');
  expect(m.transport.messages.some(x => x.method === 'hooks/list')).toBe(false);
});

it.each([
  ['the member did not choose native', { selection: 'off' as const }, 'not-selected'],
  ['the member’s tools grant no write access', { capabilities: ['read'] }, 'generation-not-allowed'],
])('is absent when %s', async (_name, options, reason) => {
  const m = await member(options);
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  expect(m.features('thread/start')).toEqual({ image_generation: false });
  expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason });
});

// Codex's audit of a1f90731, N1: an offered tool carries, in its presence, the binary it was offered for.
it('records, on a load that offers the tool, the binary the tool was offered for', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  const loaded = () => (m.backend as unknown as { loadedNative?: { presence: { enabled: boolean; runtime?: unknown } } }).loadedNative;
  m.backend.sendUserTurn('Draw.');
  await vi.waitFor(() => expect(loaded()?.presence.enabled).toBe(true));
  expect(loaded()!.presence.runtime).toEqual(runtime);
});

it('is absent for an unknown or unqualified binary, and hashes the binary only for a member that chose native', async () => {
  identity.value = undefined;
  const unknown = await member();
  await unknown.backend.start({}, { pin: 'take' }); await unknown.turn('Draw.', 1);
  expect(unknown.features('thread/start')).toEqual({ image_generation: false });
  expect(unknown.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-unknown' });
  identity.value = runtime; qualified.value = false;
  const unqualified = await member();
  await unqualified.backend.start({}, { pin: 'take' }); await unqualified.turn('Draw.', 1);
  expect(unqualified.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-not-qualified' });
  identity.calls = 0;
  const apiMember = await member({ selection: { connectionId: 'custom:images', modelId: 'gpt-image-2' } });
  await apiMember.backend.start({}, { pin: 'take' }); await apiMember.turn('Draw.', 1);
  expect(identity.calls).toBe(0);
});

it('is recomputed for every turn: Off and On again each load the same conversation in a new App Server process', async () => {
  // N-S1: the fake holds a thread's configuration from its first load in each process, as 0.171 does, so only what the
  // turn actually runs with counts: a resume in the old process would be accepted and change nothing.
  const m = await member({ rolloutRequired: true });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  await m.finish();
  m.setSelection('off');
  await m.turn('Write text only.', 2);
  await m.finish();
  m.setSelection(CODEX_NATIVE_IMAGE_BINDING);
  await m.turn('Draw again.', 3);
  expect(m.transport.installed.map(x => [x.generation, x.threadId, x.features]))
    .toEqual([[1, 'thread-native', { image_generation: true }], [2, 'thread-native', { image_generation: false }], [3, 'thread-native', { image_generation: true }]]);
  expect(replacements(m)).toBe(2);
  expect(m.backend.nativeImagePresence()).toMatchObject({ enabled: true });
});

it('keeps the same App Server process, and stops no process tree, over continuations whose presence does not change', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1); await m.finish();
  await m.turn('And now?', 2); await m.finish();
  await m.turn('Once more.', 3);
  expect(m.transport.generations()).toBe(1);
  expect(m.treeStops()).toBe(0);
  expect(m.transport.installed.map(x => x.features)).toEqual([{ image_generation: true }, { image_generation: true }, { image_generation: true }]);
  expect(replacements(m)).toBe(0);
});

it('enables native for a conversation that ran without it by resuming that conversation in a new process', async () => {
  const m = await member({ selection: 'off', rolloutRequired: true });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Write text.', 1);
  await m.finish();
  m.setSelection(CODEX_NATIVE_IMAGE_BINDING);
  await m.turn('Now draw.', 2);
  expect(m.transport.installed.map(x => [x.generation, x.threadId, x.features])).toEqual([[1, 'thread-native', { image_generation: false }],
    [2, 'thread-native', { image_generation: true }]]);
  expect(loads(m).map(x => x.method)).toEqual(['thread/start', 'thread/resume']);
});

it('is absent on a Plan turn, even for a member that may otherwise generate', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Plan the image.', 1, 'plan');
  expect(m.features('thread/start')).toEqual({ image_generation: false });
  expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'generation-not-allowed' });
});

it('applies native taken away while the thread was being loaded before the turn is sent', async () => {
  // The person turns native off while the conversation's first load is answered: the last check before turn/start
  // replaces the process and loads the tool off, and a never-used conversation is started again, not resumed.
  const m = await member({ rolloutRequired: true, onLoad: (method, generation, setSelection) => { if (generation === 1) setSelection('off'); } });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  expect(m.transport.installed).toEqual([expect.objectContaining({ generation: 2, threadId: 'thread-native', features: { image_generation: false } })]);
  expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'not-selected' });
  expect(loads(m).map(x => [x.method, x.params.config?.features])).toEqual([
    ['thread/start', { image_generation: true }], ['thread/start', { image_generation: false }]]);
  expect(m.events.filter(e => e.kind === 'ready' && (e as { backendSessionId?: string }).backendSessionId === 'thread-native')).toHaveLength(1);
});

it('keeps native off on the turn whose own App Server replacement did not see the old tree stop', async () => {
  // Codex's audit of 7eed5e89, F1: the process that held the tool has a number and the injected stop is not observed, so
  // the replacement made for this very turn must load the tool off, and so must later turns.
  const m = await member({ pidForGeneration: g => (g === 1 ? 4242 : undefined) });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1); await m.finish();
  m.setSelection('off');
  await m.turn('Text.', 2); await m.finish();
  m.setSelection(CODEX_NATIVE_IMAGE_BINDING);
  await m.turn('Draw again.', 3);
  expect(m.transport.installed.map(x => [x.generation, x.features])).toEqual([[1, { image_generation: true }], [2, { image_generation: false }],
    [2, { image_generation: false }]]);
  expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'stop-unconfirmed' });
});

const png = solidScreenshotPng(64, 48);
const imageItem = (id: string, completed: boolean, result = png.toString('base64')) => ({ threadId: 'thread-native', turnId: 'turn-native',
  item: { type: 'imageGeneration', id, status: completed ? 'completed' : 'in_progress', result: completed ? result : '', revisedPrompt: completed ? 'a square' : null,
    savedPath: completed ? 'C:\\no-such-cache\\generated_images\\' + id + '.png' : undefined, failure: null } });
const steers = (m: Awaited<ReturnType<typeof member>>) => m.transport.messages.filter(x => x.method === 'turn/steer');
const interrupts = (m: Awaited<ReturnType<typeof member>>) => m.transport.messages.filter(x => x.method === 'turn/interrupt');

it('accepts a correlated call’s inline PNG as a generated asset, tells the model in the same turn, and saves it', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw and save.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(steers(m)).toHaveLength(1));
  const text = steers(m)[0].params.input[0].text as string;
  const assetId = /generated asset (\S+) \(64x48 PNG\)/.exec(text)?.[1];
  expect(assetId, text).toBeDefined();
  expect(steers(m)[0].params).toMatchObject({ threadId: 'thread-native', expectedTurnId: 'turn-native' });
  expect(m.images.generatedAsset(assetId!)?.receipt).toMatchObject({ model: 'codex-native', native_call_id: 'exec-call-1', requested_size: 'auto',
    width: 64, height: 48, may_have_cost: true, pricing: { status: 'unavailable' } });
  await vi.waitFor(() => expect(m.previews).toHaveLength(1));
  const saved = await m.transport.call('save_generated_asset', { asset_id: assetId, path: 'native.png' }, 'save');
  expect(saved.result.success, JSON.stringify(saved)).toBe(true);
  expect(await readFile(join(m.root, 'native.png'))).toEqual(png);
  expect(interrupts(m)).toEqual([]);
});

it('accepts a completion whose start it did not see, once', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(m.previews).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(m.previews).toHaveLength(1);
  expect(steers(m)).toHaveLength(1);
});

it('contains an image call on a load that did not offer the tool: one stop request, nothing added, presence unchanged', async () => {
  const m = await member({ selection: 'off' });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Write text.', 1);
  m.transport.notify('item/started', imageItem('exec-unexpected', false));
  await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
  expect(interrupts(m)[0].params).toEqual({ threadId: 'thread-native', turnId: 'turn-native' });
  expect(m.events.some(e => e.kind === 'runtime_notice' && /not offered in this turn.*plan quota/.test(e.text ?? ''))).toBe(true);
  m.transport.notify('item/completed', imageItem('exec-unexpected', true));
  m.transport.notify('item/started', imageItem('exec-unexpected', false));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
  expect(interrupts(m)).toHaveLength(1);
  expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'not-selected' });
});

it.each([
  ['no thread id', { threadId: undefined }], ['no turn id', { turnId: undefined }], ['another thread', { threadId: 'thread-other' }],
])('takes nothing from an image event with %s', async (_name, change) => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  const event = (completed: boolean) => { const e: Record<string, unknown> = { ...imageItem('exec-call-1', completed), ...change };
    for (const key of Object.keys(change)) if ((change as Record<string, unknown>)[key] === undefined) delete e[key]; return e; };
  m.transport.notify('item/started', event(false));
  m.transport.notify('item/completed', event(true));
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  // The same id, correctly identified, is still taken: nothing was recorded for it.
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(m.previews).toHaveLength(1));
});

it('takes nothing from an image event with no turn id that arrives between turns', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  await m.finish();
  const { turnId: _turnId, ...noTurn } = imageItem('exec-late', true);
  const before = m.events.length;
  m.transport.notify('item/completed', noTurn);
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
  expect(interrupts(m)).toEqual([]);
  // Not even an attempt to add it: no image notice of any kind.
  expect(m.events.slice(before).filter(e => e.kind === 'runtime_notice' && /image/i.test(e.text ?? ''))).toEqual([]);
});

it('adds nothing for a correlated result that is not a valid PNG, and says so', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  m.transport.notify('item/completed', imageItem('exec-call-1', true, Buffer.from('not a png at all').toString('base64')));
  await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /could not be added.*image-png-invalid/.test(e.text ?? ''))).toBe(true));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
  expect(interrupts(m)).toEqual([]);
});

it('adds nothing for a failed or empty completion', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  m.transport.notify('item/completed', { ...imageItem('exec-call-1', true), item: { ...imageItem('exec-call-1', true).item, status: 'failed', result: '' } });
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
});

// Codex's audit of 94d194e5: F1 (Stop), F2 (delivery after the turn ends), R1 (repeated events of a settled call).
it('mints no asset and tells the model nothing for an image that arrives after the person stopped the request', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  await new Promise(resolve => setTimeout(resolve, 20));
  m.backend.abort();
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /after the request was stopped.*plan quota/.test(e.text ?? ''))).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(m.previews).toEqual([]);
  expect(steers(m)).toEqual([]);
});

it('tells the model about the asset exactly once even when the turn ends before the image is stored', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  // The completion, the final reply and the turn's end arrive back to back.
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  m.transport.notify('item/completed', { threadId: 'thread-native', turnId: 'turn-native', item: { type: 'agentMessage', id: 'reply-1', text: 'Here it is.' } });
  m.transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: 'turn-native', status: 'completed' } });
  await vi.waitFor(() => expect(m.previews).toHaveLength(1));
  await vi.waitFor(() => expect((m.backend as unknown as { turnId?: string }).turnId).toBeUndefined());
  await new Promise(resolve => setTimeout(resolve, 50));
  const sameTurn = steers(m).length;
  await m.turn('Save it.', 2);
  const nextInput = JSON.stringify(m.transport.messages.filter(x => x.method === 'turn/start')[1].params.input);
  const nextTurn = /generated asset \S+ \(64x48 PNG\)/.test(nextInput) ? 1 : 0;
  // Exactly one delivery: in its own turn, or at the next one, with the person told when it waits.
  expect(sameTurn + nextTurn).toBe(1);
  if (nextTurn) expect(m.events.some(e => e.kind === 'runtime_notice' && /in the preview as asset .* next turn/.test(e.text ?? ''))).toBe(true);
  // A third turn does not repeat it.
  await m.finish();
  await m.turn('Thanks.', 3);
  expect(JSON.stringify(m.transport.messages.filter(x => x.method === 'turn/start')[2].params.input)).not.toMatch(/generated asset/);
});

it('ignores a repeated completion and a repeated start of a settled call', async () => {
  const m = await member();
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(steers(m)).toHaveLength(1));
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(interrupts(m)).toEqual([]);
  expect(steers(m)).toHaveLength(1);
  expect(m.previews).toHaveLength(1);
  expect(m.backend.nativeImagePresence()).toMatchObject({ enabled: true });
});

it('gives the asset to the model at its next turn, once, and tells the person, when the same-turn message is refused', async () => {
  const m = await member({ steerRefused: true });
  await m.backend.start({}, { pin: 'take' });
  await m.turn('Draw.', 1);
  m.transport.notify('item/started', imageItem('exec-call-1', false));
  m.transport.notify('item/completed', imageItem('exec-call-1', true));
  await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /in the preview as asset \S+\. The agent will be told at its next turn/.test(e.text ?? ''))).toBe(true));
  expect(steers(m)).toHaveLength(1);
  await m.finish();
  await m.turn('Save it.', 2);
  const inputs = m.transport.messages.filter(x => x.method === 'turn/start').map(x => JSON.stringify(x.params.input));
  expect(inputs[1]).toMatch(/generated asset \S+ \(64x48 PNG\).*save_generated_asset/);
  await m.finish();
  await m.turn('Thanks.', 3);
  expect(inputs.length).toBe(2);
  expect(JSON.stringify(m.transport.messages.filter(x => x.method === 'turn/start')[2].params.input)).not.toMatch(/generated asset/);
});

// The installed one-image smoke, 2026-11-28: on a native turn the model is told which tool makes images.
describe('UnodeAi\u2019s API image tool beside the native one', () => {
  const inputs = (m: Awaited<ReturnType<typeof member>>) =>
    m.transport.messages.filter(x => x.method === 'turn/start').map(x => JSON.stringify(x.params.input));
  const answerText = (answer: unknown) => JSON.stringify((answer as { result?: unknown }).result);

  it('tells a turn that has the built-in tool to use it, and answers generate_image the same way without any API request', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    expect(inputs(m)[0]).toContain('[host images]');
    const answer = answerText(await m.transport.call('generate_image', { prompt: 'A blue square.' }, 'gen-1'));
    expect(answer).toContain(NATIVE_IMAGE_USE_BUILT_IN.slice(0, 60));
    expect(answer).not.toMatch(/image-native-unavailable|not available to it now|turn native image generation on/);
  });

  it('keeps the unavailable answer, and adds no note, on a turn without the built-in tool', async () => {
    qualified.value = false;
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    expect(inputs(m)[0]).not.toContain('[host images]');
    const answer = answerText(await m.transport.call('generate_image', { prompt: 'A blue square.' }, 'gen-1'));
    expect(answer).toContain('image-native-unavailable');
    expect(answer).not.toContain('so generate_image sent no request');
  });

  it('stops redirecting once the built-in tool is taken away during the turn', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    const answer = answerText(await m.transport.call('generate_image', { prompt: 'A blue square.' }, 'gen-1'));
    expect(answer).not.toContain('so generate_image sent no request');
  });
});

// v0.9.111 (S-A/Q3 design §3; presence-only §3.6): the test-host scope changes only the qualification answer.
describe('the S-A synthetic qualification reader', () => {
  const synthetic = { version: '0.171.0-alpha.13.2', platform: 'win32-x64', sha256: '3b0b6d91b32a43b6e708a200445a7dff190b0116009ca29c3bca3623a1bbb69e' };
  const scopeFor = async (live = true) => {
    const { createSyntheticQualificationScope } = await import('../../image/NativeImageTestQualification');
    return createSyntheticQualificationScope({ runId: 'sa-1', memberId: 'native-member', candidate: 'b'.repeat(40) }, () => live);
  };
  it('offers the tool, Code Mode only, when the shipped record does not', async () => {
    qualified.value = false; identity.value = synthetic;
    const scope = await scopeFor();
    const m = await member({ qualification: runtime => scope.reader(runtime) });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    expect(m.backend.nativeImagePresence()).toMatchObject({ enabled: true, exposures: ['code-mode'] });
    expect(m.features('thread/start')).toEqual({ image_generation: true });
    expect(scope.syntheticAnswers).toBeGreaterThan(0);
  });
  it('gives no tool for another binary, a disposed scope, or without the reader, and Plan still forbids it', async () => {
    qualified.value = false;
    identity.value = { ...synthetic, sha256: 'c'.repeat(64) };
    const other = await scopeFor();
    const a = await member({ qualification: runtime => other.reader(runtime) });
    await a.backend.start({}, { pin: 'take' }); await a.turn('Draw.', 1);
    expect(a.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-not-qualified' });
    identity.value = synthetic;
    const gone = await scopeFor(); gone.dispose();
    const b = await member({ qualification: runtime => gone.reader(runtime) });
    await b.backend.start({}, { pin: 'take' }); await b.turn('Draw.', 1);
    expect(b.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-not-qualified' });
    const c = await member();
    await c.backend.start({}, { pin: 'take' }); await c.turn('Draw.', 1);
    expect(c.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-not-qualified' });
    const live = await scopeFor();
    const d = await member({ qualification: runtime => live.reader(runtime) });
    await d.backend.start({}, { pin: 'take' }); await d.turn('Plan it.', 1, 'plan');
    expect(d.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'generation-not-allowed' });
  });
});

/*
 * v0.9.111 (presence-only design §3.3): the member's attempts counted under a request's limits, through the real gate and
 * agent boundary. The full flow through the session manager is src/session/__tests__/nativeImageLimits.flow.test.ts.
 */
describe('native image attempts and the request’s limits', () => {
  function limited(providerTurns: number) {
    const gate = new RequestCeilingGate({ readLimits: () => ({ providerTurns }), decide: () => new Promise(() => {}), stopRequest: () => undefined,
      reachableRequests: () => new Set(), timers: { set: () => 0, clear: () => undefined } });
    gate.begin('r1');
    const boundary = agentRequestBoundary('native-member', { gate: () => gate, currentRequestId: () => 'r1', personWait: (_id, wait) => wait() });
    return { gate, boundary, observed: () => gate.facts('r1')?.providerTurns?.observed };
  }
  const limitNotices = (m: Awaited<ReturnType<typeof member>>) =>
    m.events.filter(e => e.kind === 'runtime_notice' && /could not be admitted under this request's current limits/.test(e.text ?? ''));

  it('counts an attempt at its start, once, and not again at its completion', async () => {
    const l = limited(5);
    const m = await member({ requestBoundary: l.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await vi.waitFor(() => expect(l.observed()).toBe(1));
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    await vi.waitFor(() => expect(steers(m)).toHaveLength(1));
    expect(l.observed()).toBe(1);
  });

  it('counts a completion whose start it did not see, once', async () => {
    const l = limited(5);
    const m = await member({ requestBoundary: l.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    await vi.waitFor(() => expect(m.previews).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(l.observed()).toBe(1);
  });

  it('counts an image call on a load that did not offer the tool, with its own notice and no limit notice', async () => {
    const l = limited(1);
    const m = await member({ selection: 'off', requestBoundary: l.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Write text.', 1);
    l.gate.noteProviderRequest('r1', 'native-member', 'turn');
    m.transport.notify('item/started', imageItem('exec-unexpected', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    await vi.waitFor(() => expect(l.observed()).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(interrupts(m)).toHaveLength(1);
    expect(limitNotices(m)).toEqual([]);
  });

  it('at the limit: one stop, one notice, the image kept and told later; the next load has no tool', async () => {
    const l = limited(1);
    const m = await member({ requestBoundary: l.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    l.gate.noteProviderRequest('r1', 'native-member', 'turn');
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    m.transport.notify('item/started', imageItem('exec-call-2', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(limitNotices(m)).toHaveLength(1);
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    await vi.waitFor(() => expect(m.previews).toHaveLength(1));
    await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /agent will be told at its next turn/.test(e.text ?? ''))).toBe(true));
    expect(steers(m)).toEqual([]);
    expect(l.observed()).toBe(3);
    expect(limitNotices(m)).toHaveLength(1);
    await m.finish();
    await m.turn('Go on.', 2);
    expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'request-limit' });
    expect(m.transport.installed.map(i => (i.features as { image_generation?: boolean }).image_generation)).toEqual([true, false]);
  });

  it('offers no tool when the request boundary cannot answer, and counts the unexpected attempt as not admitted', async () => {
    const asked: string[] = [];
    const m = await member({ requestBoundary: (_kind, detail) => { asked.push(String(detail?.observedAttempt)); throw new Error('no answer'); } });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'request-limit' });
    expect(m.features('thread/start')).toEqual({ image_generation: false });
    m.transport.notify('item/started', imageItem('exec-unexpected', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(asked).toEqual(['check', 'record']);
  });

  it('mints no asset for an image that arrives after the person stopped a turn the limit had already stopped', async () => {
    const l = limited(1);
    const m = await member({ requestBoundary: l.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    l.gate.noteProviderRequest('r1', 'native-member', 'turn');
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    m.backend.abort();
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /after the request was stopped.*plan quota/.test(e.text ?? ''))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(m.previews).toEqual([]);
    expect(steers(m)).toEqual([]);
    expect(l.observed()).toBe(2);
  });
});

/*
 * v0.9.111 (presence-only design §3.1): a turn that has the tool, whose permission is taken away while it runs. It is
 * stopped once, nothing more of it is added, and the next turn is loaded without the tool.
 */
describe('a native permission taken away during a turn', () => {
  const narrowedNotices = (m: Awaited<ReturnType<typeof member>>) =>
    m.events.filter(e => e.kind === 'runtime_notice' && /turned off or restricted for this agent while it was working/.test(e.text ?? ''));
  const installedFeatures = (m: Awaited<ReturnType<typeof member>>) =>
    m.transport.installed.map(i => (i.features as { image_generation?: boolean }).image_generation);

  it('leaves a turn alone while nothing changes', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 3));
    expect(interrupts(m)).toEqual([]);
    expect(narrowedNotices(m)).toEqual([]);
  });

  it('stops the turn once when the member’s image model is turned Off, adds nothing more, and loads the next turn without the tool', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await new Promise(resolve => setTimeout(resolve, 20));
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(interrupts(m)[0].params).toEqual({ threadId: 'thread-native', turnId: 'turn-native' });
    expect(narrowedNotices(m)).toHaveLength(1);
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    m.transport.notify('item/started', imageItem('exec-call-2', false));
    m.transport.notify('item/completed', imageItem('exec-call-2', true));
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 2));
    expect(m.previews).toEqual([]);
    expect(steers(m)).toEqual([]);
    expect(interrupts(m)).toHaveLength(1);
    expect(narrowedNotices(m)).toHaveLength(1);
    await m.finish();
    await m.turn('Go on.', 2);
    expect(installedFeatures(m)).toEqual([true, false]);
    expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'not-selected' });
  });

  // The Owner, 2026-11-28: the machine-wide native image switch turned Off during a turn is a narrowing too.
  it('stops the turn once when the native image switch is turned Off, and loads the next turn without the tool', async () => {
    qualified.value = false;
    const switchOn = { value: true, reads: 0 };
    const m = await member({ qualification: (): NativeImageAvailability => {
      switchOn.reads += 1;
      return switchOn.value ? { available: true, exposures: ['direct', 'code-mode'] } : { available: false, reason: 'unverified-version' };
    } });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    const readsAtStart = switchOn.reads;
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 2));
    // Read again while the turn runs, and nothing is stopped while it stays On.
    expect(switchOn.reads).toBeGreaterThan(readsAtStart);
    expect(interrupts(m)).toEqual([]);
    switchOn.value = false;
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(interrupts(m)[0].params).toEqual({ threadId: 'thread-native', turnId: 'turn-native' });
    expect(narrowedNotices(m)).toHaveLength(1);
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 2));
    expect(m.previews).toEqual([]);
    expect(interrupts(m)).toHaveLength(1);
    await m.finish();
    await m.turn('Go on.', 2);
    expect(installedFeatures(m)).toEqual([true, false]);
    expect(m.backend.nativeImagePresence()).toEqual({ enabled: false, reason: 'runtime-not-qualified' });
  });

  it('stops the turn once when the qualification reader fails while the turn runs', async () => {
    qualified.value = false;
    let failing = false;
    const m = await member({ qualification: (): NativeImageAvailability => {
      if (failing) throw new Error('fixture reader failed');
      return { available: true, exposures: ['direct', 'code-mode'] };
    } });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 2));
    expect(interrupts(m)).toEqual([]);
    failing = true;
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(narrowedNotices(m)).toHaveLength(1);
  });

  /** Codex's audit of 4a114bb6, N1: the narrowing check's interval never fires, so only the image event can see a change. */
  function freezeNarrowingInterval() {
    const real = globalThis.setInterval;
    return vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
      ms === NATIVE_NARROWING_CHECK_MS ? ({ unref() {}, ref() {}, hasRef: () => false, refresh() { return this; }, [Symbol.toPrimitive]: () => 0 } as never)
        : real(handler, ms, ...rest)) as typeof setInterval);
  }

  it('stops the turn at the image event itself when trust was taken away just before it, with no check tick at all', async () => {
    const frozen = freezeNarrowingInterval();
    try {
      let trusted = true;
      const m = await member({ trusted: () => trusted });
      await m.backend.start({}, { pin: 'take' });
      await m.turn('Draw.', 1);
      expect(frozen.mock.calls.some(call => call[1] === NATIVE_NARROWING_CHECK_MS)).toBe(true);
      trusted = false;
      m.transport.notify('item/started', imageItem('exec-call-1', false));
      await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
      expect(narrowedNotices(m)).toHaveLength(1);
      m.transport.notify('item/completed', imageItem('exec-call-1', true));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(m.previews).toEqual([]);
      expect(interrupts(m)).toHaveLength(1);
    } finally { frozen.mockRestore(); }
  });

  // Codex's audit of 4a114bb6, F1: a turn being stopped for native reasons takes no more input.
  it('refuses a chat interjection and a host notice into a narrowed turn, so the caller keeps them for the next turn', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(m.backend.interject('Continue with the requested work.')).toBe(false);
    expect(await m.backend.steerNotice('A teammate has answered your question.')).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(steers(m)).toEqual([]);
  });

  it('refuses an interjection at once when the permission was taken away since the last check, and stops the turn then', async () => {
    const frozen = freezeNarrowingInterval();
    try {
      const m = await member();
      await m.backend.start({}, { pin: 'take' });
      await m.turn('Draw.', 1);
      m.setSelection('off');
      expect(m.backend.interject('And another thing.')).toBe(false);
      await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
      expect(narrowedNotices(m)).toHaveLength(1);
      expect(steers(m)).toEqual([]);
    } finally { frozen.mockRestore(); }
  });

  it('refuses input into a turn whose request-limit stop was requested', async () => {
    const gate = new RequestCeilingGate({ readLimits: () => ({ providerTurns: 1 }), decide: () => new Promise(() => {}), stopRequest: () => undefined,
      reachableRequests: () => new Set(), timers: { set: () => 0, clear: () => undefined } });
    gate.begin('r1');
    const m = await member({ requestBoundary: agentRequestBoundary('native-member', { gate: () => gate, currentRequestId: () => 'r1', personWait: (_id, wait) => wait() }) });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    gate.noteProviderRequest('r1', 'native-member', 'turn');
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    expect(m.backend.interject('More, please.')).toBe(false);
    expect(await m.backend.steerNotice('A note.')).toBe(false);
    expect(steers(m)).toEqual([]);
  });

  const escape = (m: Awaited<ReturnType<typeof member>>, id: string) => m.transport.serverRequest('item/commandExecution/requestApproval',
    { threadId: 'thread-native', turnId: 'turn-native', itemId: `item-${id}`, startedAtMs: 1, command: 'Set-Content -LiteralPath outside.txt -Value hi' }, id);

  it('sends no sandbox-first note into a narrowed turn, and says the note could not be sent', async () => {
    const m = await member({ profile: 'approve-for-me' });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    const answer = await escape(m, 'first');
    expect(answer.result).toEqual({ decision: 'decline' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(steers(m)).toEqual([]);
    expect(m.events.some(e => e.kind === 'runtime_notice' && e.text === CODEX_STEER_FAILED_LINE)).toBe(true);
  });

  it('sends the sandbox-first note into a turn whose permission is unchanged', async () => {
    const m = await member({ profile: 'approve-for-me' });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    await escape(m, 'first');
    await vi.waitFor(() => expect(steers(m)).toHaveLength(1));
    expect(steers(m)[0].params.input[0].text).toBe(CODEX_REDIRECT_NOTE);
  });

  it('sends no typed decline note into a narrowed turn, and tells the person it was not delivered', async () => {
    let release!: () => void;
    const decided = new Promise<void>(resolve => { release = resolve; });
    const m = await member({ profile: 'ask-for-approval', requestApproval: async () => { await decided; return { allow: false, note: 'Use the dev folder instead.' }; } });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    const answered = escape(m, 'asked');
    await new Promise(resolve => setTimeout(resolve, 30));
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    release();
    expect((await answered).result).toMatchObject({ decision: 'decline' });
    await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /decline note could not be delivered/.test(e.text ?? ''))).toBe(true));
    expect(steers(m)).toEqual([]);
  });

  it('still takes an interjection into a turn whose permission is unchanged', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    expect(m.backend.interject('Make it blue.')).toBe(true);
    await vi.waitFor(() => expect(steers(m)).toHaveLength(1));
    expect(interrupts(m)).toEqual([]);
  });

  // Codex's audit of 4a114bb6, F2: a blank completion that wins the race with the stop starts nothing again.
  it('does not start a blank retry on the process that holds the tool after Off was observed; the next turn loads false', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    m.transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: 'turn-native', status: 'completed' } });
    await vi.waitFor(() => expect((m.backend as unknown as { turnId?: string }).turnId).toBeUndefined());
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(m.transport.messages.filter(x => x.method === 'turn/start')).toHaveLength(1);
    await m.turn('Go on.', 2);
    expect(installedFeatures(m)).toEqual([true, false]);
  });

  it('still retries a blank completion once when the permission is unchanged', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: 'turn-native', status: 'completed' } });
    await vi.waitFor(() => expect(m.transport.messages.filter(x => x.method === 'turn/start')).toHaveLength(2));
    expect(installedFeatures(m)).toEqual([true, true]);
    expect(interrupts(m)).toEqual([]);
  });

  it('sends one stop for a turn that both hit the request limit and lost its permission', async () => {
    const gate = new RequestCeilingGate({ readLimits: () => ({ providerTurns: 1 }), decide: () => new Promise(() => {}), stopRequest: () => undefined,
      reachableRequests: () => new Set(), timers: { set: () => 0, clear: () => undefined } });
    gate.begin('r1');
    const boundary = agentRequestBoundary('native-member', { gate: () => gate, currentRequestId: () => 'r1', personWait: (_id, wait) => wait() });
    const m = await member({ requestBoundary: boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    gate.noteProviderRequest('r1', 'native-member', 'turn');
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    m.setSelection('off');
    await vi.waitFor(() => expect(narrowedNotices(m)).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 2));
    expect(interrupts(m)).toHaveLength(1);
  });

  /** A boundary whose answer to a recorded attempt is given by the test; a room check always has room. */
  function heldBoundary() {
    const answers: Array<(outcome: 'proceed' | 'stopped') => void> = [];
    const boundary: RequestBoundary = (_kind, detail) => detail?.observedAttempt === 'record'
      ? new Promise(resolve => { answers.push(resolve); }) : Promise.resolve('proceed');
    return { boundary, answer: (outcome: 'proceed' | 'stopped') => answers.shift()!(outcome), pending: () => answers.length };
  }

  it('keeps an image accepted before the narrowing, and tells the agent at its next turn instead of steering it', async () => {
    const held = heldBoundary();
    const m = await member({ requestBoundary: held.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    m.transport.notify('item/completed', imageItem('exec-call-1', true));
    // The image is accepted while the member still may generate; its note waits for the attempt's admission.
    await vi.waitFor(() => expect(m.previews).toHaveLength(1));
    m.setSelection('off');
    await vi.waitFor(() => expect(interrupts(m)).toHaveLength(1));
    held.answer('proceed');
    await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /agent will be told at its next turn/.test(e.text ?? ''))).toBe(true));
    expect(steers(m)).toEqual([]);
  });

  it('sends no stop for a turn that has already ended when a late limit answer arrives', async () => {
    const held = heldBoundary();
    const m = await member({ requestBoundary: held.boundary });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    await vi.waitFor(() => expect(held.pending()).toBe(1));
    await m.finish();
    held.answer('stopped');
    await vi.waitFor(() => expect(m.events.some(e => e.kind === 'runtime_notice' && /could not be admitted/.test(e.text ?? ''))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(interrupts(m)).toEqual([]);
  });

  it('stops checking once the turn has ended', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    await m.finish();
    m.setSelection('off');
    await new Promise(resolve => setTimeout(resolve, NATIVE_NARROWING_CHECK_MS * 3));
    expect(interrupts(m)).toEqual([]);
    expect(narrowedNotices(m)).toEqual([]);
  });

  it('never watches a turn loaded without the tool', async () => {
    const m = await member({ selection: 'off' });
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Write.', 1);
    expect((m.backend as unknown as { nativeNarrowingWatch?: unknown }).nativeNarrowingWatch).toBeUndefined();
  });
});

describe('the receipt of a native image', () => {
  it('keeps only the bounded facts of the item: no prompt text, reference or path', async () => {
    const m = await member();
    await m.backend.start({}, { pin: 'take' });
    await m.turn('Draw.', 1);
    m.transport.notify('item/started', imageItem('exec-call-1', false));
    const completed = imageItem('exec-call-1', true);
    m.transport.notify('item/completed', { ...completed, item: { ...completed.item, transparentBackground: true, inputImages: ['C:\\refs\\secret-ref.png', 'b'] } });
    await vi.waitFor(() => expect(m.previews).toHaveLength(1));
    const receipt = m.previews[0] as Record<string, unknown>;
    expect(receipt.native_item).toEqual({ status: 'completed', transparent_background: true, revised_prompt_present: true, input_images: 2, saved_path_present: true });
    const text = JSON.stringify(receipt);
    for (const raw of ['a square', 'secret-ref', 'no-such-cache', 'generated_images']) expect(text).not.toContain(raw);
  });

  it('says when references were not reported, and keeps an unknown status bounded', () => {
    expect(nativeImageItemFacts({ status: 'completed' })).toEqual({ status: 'completed', revised_prompt_present: false, input_images: 'not-reported', saved_path_present: false });
    expect(nativeImageItemFacts({ status: 'x'.repeat(40), revisedPrompt: '', savedPath: '' }).status).toBe('other');
    expect(nativeImageItemFacts({ status: 'done; rm -rf' }).status).toBe('other');
    expect(nativeImageItemFacts({ status: 7, transparentBackground: 'yes' } as never)).toEqual({ status: 'other', revised_prompt_present: false, input_images: 'not-reported', saved_path_present: false });
  });
});

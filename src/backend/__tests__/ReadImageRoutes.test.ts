/**
 * v0.9.111 (slice A): read_image through each route's real entry. HTTP: the model loop calls the tool and the next
 * request carries the image after the existing media-upload choice. Codex: the dynamic tool returns an input image.
 * Claude: the private files MCP server returns MCP image content. The image is a real workspace PNG read and checked
 * by the host; the preview worker and decoder are the real ones, built or pointed to as the other image tests do.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { WorkspaceTools } from '../WorkspaceTools';
import { CommandPolicy } from '../CommandPolicy';
import { CodexBackend, CODEX_CLI_DEFAULT_MODEL } from '../CodexBackend';
import { TranscriptClaudeBackend as ClaudeHeadlessBackend } from './TranscriptClaudeBackend';
import { OpenAICompatBackend, type FetchFn } from '../OpenAICompatBackend';
import { managedCodexTransport, managedClaudeTransport } from './managedNativeFixtures';
import { fixedCodexProgram } from './codexProgramFixture';
import { solidScreenshotPng } from './presentationImageFixtures';
import { removeTemporaryFolders } from './pathSafetyFixtures';
import { OfficeVisualDelivery } from '../../office/OfficeVisualDelivery';
import { OfficeRenderPureHost } from '../../office/OfficeRenderPureHost';
import type { AgentConfig } from '../../types';
import { readFileSync } from 'node:fs';
import { decodePng } from '../../office/PngDecode';

const REPO = join(__dirname, '..', '..', '..');
const DEV_WASM = join(REPO, 'node_modules', '@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm');
const PNG = solidScreenshotPng(6, 4);
let previewWorker: string;
const roots: string[] = [];
const backends: Array<{ stop(): Promise<unknown> }> = [];
beforeAll(async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'unode-read-image-route-worker-'));
  roots.push(dir);
  previewWorker = join(dir, 'OfficeRenderPureWorker.cjs');
  await build({ entryPoints: [join(REPO, 'src', 'office', 'OfficeRenderPureWorker.ts')], outfile: previewWorker, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
});
afterEach(async () => { for (const backend of backends.splice(0)) await backend.stop(); });
afterAll(async () => { for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true }); await removeTemporaryFolders(); });

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'unode-read-image-route-'));
  roots.push(root);
  await fs.mkdir(join(root, 'shots'), { recursive: true });
  await fs.writeFile(join(root, 'shots', 'screen.png'), PNG);
  return root;
}
function prepare(tools: WorkspaceTools): WorkspaceTools {
  tools.useOfficeVisualDelivery(new OfficeVisualDelivery((tools as unknown as { contentAssets: never }).contentAssets, new OfficeRenderPureHost(previewWorker)));
  tools.useImageDecoder({ wasmFile: DEV_WASM });
  return tools;
}
function config(root: string, backend: AgentConfig['backend']): AgentConfig {
  return { id: 'viewer', name: 'Viewer', role: 'developer', backend, workingDirectory: root, allowedTools: ['read'],
    provider: { providerId: backend === 'claude' ? 'anthropic' : backend === 'codex' ? 'codex' : 'roam', apiKeySecretName: 'ROAM_API_KEY' },
    model: backend === 'codex' ? CODEX_CLI_DEFAULT_MODEL : backend === 'claude' ? 'sonnet' : 'deepseek-chat', autoApprove: true, systemPrompt: 'Work.', toolProtocol: 'native' };
}

it.each(['allow', 'decline'] as const)('HTTP: the model calls read_image and the next request carries the PNG after the media-upload choice (%s)', async (choice) => {
  const root = await workspace();
  let requests = 0; let lastBody: any;
  const mediaGate = vi.fn(async () => { if (choice === 'decline') throw new Error('declined'); });
  const fetchFn: FetchFn = async (_url, init) => {
    const body = JSON.parse(init.body); requests++; if (requests > 3) throw Error('read_image HTTP fixture did not converge');
    const results = body.messages.filter((m: any) => m.role === 'tool');
    const call = results.length === 0 ? { name: 'read_image', args: { path: 'shots/screen.png' } } : undefined;
    if (!call) lastBody = body;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: call
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'read-image-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: 'Image received.' } }] }) };
  };
  const backend = new OpenAICompatBackend(config(root, 'openai-compat'), fetchFn, undefined, undefined, new CommandPolicy('all'),
    { declaredMediaCapability: () => true, onBeforeMediaEgress: mediaGate });
  backends.push(backend);
  prepare((backend as any).tools);
  const complete = new Promise<void>(resolve => backend.onEvent(event => { if (event.kind === 'turn_complete') resolve(); }));
  await backend.start({ ROAM_API_KEY: 'fixture-only-chat-key' }); backend.sendUserTurn('Look at the screenshot.'); await complete;
  expect(requests).toBe(2);
  expect((lastBody.tools ?? []).map((tool: any) => tool.function.name)).toContain('read_image');
  const legacy = (lastBody.tools ?? []).find((tool: any) => tool.function.name === 'send_image_asset_to_model').function;
  expect(legacy.description).toContain('Prefer read_image with asset_id');
  expect(legacy.description).toContain('next request');
  expect(legacy.description).toContain('Catalog marks are hints');
  expect(legacy.description).toContain('separate media-upload approval');
  expect(legacy.parameters.required).toEqual(['assetId']);
  const images = lastBody.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'image_url') : []);
  expect(images).toHaveLength(choice === 'allow' ? 1 : 0);
  if (images.length) expect(images[0].image_url.url).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
  expect(mediaGate).toHaveBeenCalledTimes(1);
  expect(mediaGate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'vision', mediaClass: 'image', byteCount: PNG.length }));
  const toolResult = lastBody.messages.find((m: any) => m.role === 'tool');
  const text = typeof toolResult.content === 'string' ? toolResult.content : toolResult.content.map((b: any) => b.text ?? '').join('\n');
  const receipt = JSON.parse(text);
  expect(receipt.read).toMatchObject({ path: 'shots/screen.png', format: 'png', representation: { kind: 'original' } });
  expect(receipt.deliveries[0]).toMatchObject({ state: choice === 'allow' ? 'prepared' : 'omitted', route: 'http' });
  expect(JSON.stringify((backend as any).history)).not.toContain(PNG.toString('base64'));
});

it('HTTP: read_image with an asset_id and send_image_asset_to_model are one delivery, with the media-upload choice', async () => {
  const root = await workspace();
  const mediaGate = vi.fn(async () => {});
  const backend = new OpenAICompatBackend(config(root, 'openai-compat'), undefined, undefined, undefined, new CommandPolicy('all'),
    { declaredMediaCapability: () => true, onBeforeMediaEgress: mediaGate });
  backends.push(backend); await backend.start({ ROAM_API_KEY: 'fixture-only-chat-key' });
  const tools = prepare((backend as any).tools);
  const store = (tools as any).contentAssets;
  const held = await store.storeImage(PNG, 'tool-result', 'image/png', 'viewer');
  const viaNew = await (backend as any).routeToolCall('read_image', { asset_id: held.assetId });
  expect(viaNew.ok, viaNew.output).toBe(true);
  expect(viaNew.output).toMatch(/accepted for the next request to the selected vision route/);
  expect((backend as any).pendingRoutedImages).toHaveLength(1);
  expect((backend as any).pendingRoutedImages[0].dataUrl).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
  const viaOld = await (backend as any).routeToolCall('send_image_asset_to_model', { assetId: held.assetId });
  expect(viaOld.output).toBe(viaNew.output);
  expect(mediaGate).toHaveBeenCalledTimes(2);
  expect(mediaGate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'vision', mediaClass: 'image', byteCount: PNG.length }));
  const missing = await (backend as any).routeToolCall('read_image', { asset_id: 'content-999' });
  expect(missing.ok).toBe(false);
});

// Codex's audit of 4ac90b31: F1 the HTTP asset read sends what read_image admits, with its receipt; F2 Read Off sends nothing.
const MEDIA = (name: string) => readFileSync(join(REPO, 'src', 'media', '__tests__', 'fixtures', name));
async function httpAssetRun(fixtureName: string, mime: string, tool: 'read_image' | 'send_image_asset_to_model', read = true) {
  return httpAssetRunBytes(await workspace(), MEDIA(fixtureName), mime, tool, read);
}
async function httpAssetRunBytes(root: string, bytes: Uint8Array, mime: string, tool: 'read_image' | 'send_image_asset_to_model', read = true) {
  let requests = 0; let lastBody: any; let assetId = '';
  const mediaGate = vi.fn(async () => {});
  const fetchFn: FetchFn = async (_url, init) => {
    const body = JSON.parse(init.body); requests++; if (requests > 3) throw Error('asset read HTTP fixture did not converge');
    const results = body.messages.filter((m: any) => m.role === 'tool');
    const args = tool === 'read_image' ? { asset_id: assetId } : { assetId };
    const call = results.length === 0 ? { name: tool, args } : undefined;
    if (!call) lastBody = body;
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: call
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'asset-read-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: 'Done.' } }] }) };
  };
  const backend = new OpenAICompatBackend({ ...config(root, 'openai-compat'), allowedTools: read ? ['read'] : [] }, fetchFn, undefined, undefined,
    new CommandPolicy('all'), { declaredMediaCapability: () => true, onBeforeMediaEgress: mediaGate });
  backends.push(backend);
  const tools = prepare((backend as any).tools);
  assetId = (await (tools as any).contentAssets.storeImage(bytes, 'tool-result', mime, 'viewer')).assetId;
  const complete = new Promise<void>(resolve => backend.onEvent(event => { if (event.kind === 'turn_complete') resolve(); }));
  await backend.start({ ROAM_API_KEY: 'fixture-only-chat-key' }); backend.sendUserTurn('Look at it.'); await complete;
  const images = lastBody.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'image_url') : []);
  const toolResult = lastBody.messages.find((m: any) => m.role === 'tool');
  const text = typeof toolResult.content === 'string' ? toolResult.content : toolResult.content.map((b: any) => b.text ?? '').join('\n');
  return { images, text, mediaGate };
}

it.each(['read_image', 'send_image_asset_to_model'] as const)('HTTP %s sends a GIF original and labels its representation', async tool => {
  const name = 'two-frame-red-blue.gif';
  const { images, text, mediaGate } = await httpAssetRun(name, 'image/gif', tool);
  expect(images[0]?.image_url.url).toBe('data:image/gif;base64,' + MEDIA(name).toString('base64'));
  const receipt = JSON.parse(text.slice(text.indexOf('{')));
  expect(receipt.read).toMatchObject({ file: { animated: true }, representation: { kind: 'original', locally_decoded: false } });
  expect(mediaGate).toHaveBeenCalledTimes(1);
});

it.each(['read_image', 'send_image_asset_to_model'] as const)('HTTP %s does not send a PNG with no image data (audit of 7802649d, F3)', async (tool) => {
  const whole = Buffer.from(solidScreenshotPng(2, 2));
  const noData = Buffer.concat([whole.subarray(0, 8 + 12 + 13), whole.subarray(whole.length - 12)]);
  const root = await workspace();
  const { images, text, mediaGate } = await httpAssetRunBytes(root, noData, 'image/png', tool);
  expect(images).toEqual([]);
  expect(text).toMatch(/damaged or incomplete/);
  expect(mediaGate).not.toHaveBeenCalled();
});

it('HTTP tries a bounded animated WebP original', async () => {
  const { images, text, mediaGate } = await httpAssetRun('animated.webp', 'image/webp', 'read_image');
  expect(images[0]?.image_url.url).toBe('data:image/webp;base64,' + MEDIA('animated.webp').toString('base64'));
  expect(JSON.parse(text.slice(text.indexOf('{'))).read.file.animated).toBe(true);
  expect(mediaGate).toHaveBeenCalledTimes(1);
});

it.each(['read_image', 'send_image_asset_to_model'] as const)('HTTP %s with Read off sends no image and asks nothing', async (tool) => {
  const { images, text, mediaGate } = await httpAssetRun('plain-lossless.webp', 'image/webp', tool, false);
  expect(images).toEqual([]);
  expect(text).toMatch(/Read is off for this agent/);
  expect(mediaGate).not.toHaveBeenCalled();
});

it('Codex: the read_image dynamic tool returns the image as an input image', async () => {
  const root = await workspace();
  const tools = prepare(new WorkspaceTools(root, new Set(['read']), 'viewer'));
  const transport = managedCodexTransport({ imageModels: ['fixture-vision'] });
  const backend = new CodexBackend({ ...config(root, 'codex'), model: 'fixture-vision' }, undefined, { hostFileTools: tools, spawn: transport.spawn,
    launchProgram: fixedCodexProgram('C:/tools/codex.exe'), hostReadFile: true,
    access: () => ({ trusted: true, restricted: false, readRoots: [root], writeRoots: [root] }),
    sessionNetwork: () => ({ allowed: false, revision: 1 }), killProcessTree: transport.stop });
  backends.push(backend); await backend.start({}, { pin: 'take' }); backend.sendUserTurn('Look at the screenshot.');
  await vi.waitFor(() => expect((backend as any).turnId).toBe('turn-native'));
  expect(transport.messages.find((m: any) => m.method === 'thread/start').params.dynamicTools.map((t: any) => t.name)).toContain('read_image');
  const viewed = await transport.call('read_image', { path: 'shots/screen.png' }, 'read-image');
  expect(viewed.result.success).toBe(true);
  expect(viewed.result.contentItems[1]).toMatchObject({ type: 'inputImage', imageUrl: `data:image/png;base64,${PNG.toString('base64')}` });
  const facts = JSON.parse(viewed.result.contentItems[0].text.split('\n')[0]);
  expect(facts.read).toMatchObject({ path: 'shots/screen.png', format: 'png' });
  expect(facts.deliveries[0]).toMatchObject({ route: 'codex', connection_id: 'codex-cli', model: 'fixture-vision' });
});

it('Claude: the private files MCP server returns the image as MCP image content', async () => {
  const root = await workspace();
  const transport = managedClaudeTransport();
  const backend = new ClaudeHeadlessBackend(config(root, 'claude'), undefined, undefined, { hostFileTools: prepare(new WorkspaceTools(root, new Set(['read']), 'viewer')),
    spawn: transport.spawn, officeVisionCapability: model => model === 'sonnet',
    writeRoots: [root], terminateProcessTree: async child => { child.kill(); return { status: 'confirmed-stopped' }; } });
  backends.push(backend); await backend.start({}, { pin: 'take' }); backend.sendUserTurn('Look at the screenshot.');
  prepare((backend as any).filesBridgeTools);
  const settings = JSON.parse(await fs.readFile((backend as any).mcpConfigPath, 'utf8'));
  const server = settings.mcpServers[Object.keys(settings.mcpServers).find(name => name.startsWith('unode_files_'))!];
  const call = async (id: number, method: string, params: unknown = {}) => (await fetch(server.url, { method: 'POST',
    headers: { 'content-type': 'application/json', ...server.headers }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })).json() as Promise<any>;
  const names = (await call(1, 'tools/list')).result.tools.map((t: any) => t.name);
  expect(names).toContain('read_image');
  const viewed = await call(2, 'tools/call', { name: 'read_image', arguments: { path: 'shots/screen.png' } });
  expect(viewed.result.isError, JSON.stringify(viewed)).not.toBe(true);
  expect(viewed.result.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
  expect(JSON.stringify(viewed)).not.toContain(root);
  const facts = JSON.parse(viewed.result.content[0].text);
  expect(facts.read).toMatchObject({ path: 'shots/screen.png', format: 'png' });
  expect(facts.deliveries[0]).toMatchObject({ route: 'claude', connection_id: 'claude-cli', model: 'sonnet' });
});

import { EventEmitter } from 'events';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it } from 'vitest';
import { TranscriptClaudeBackend as ClaudeHeadlessBackend } from './TranscriptClaudeBackend';
import type { AgentConfig } from '../../types';
import type { LocalJsonEndpoint, LocalMcpServer } from '../../mcp/LocalMcpServer';
import { MessageBus } from '../../bus/MessageBus';
import { CommandPolicy } from '../CommandPolicy';

/* v0.9.111 (Codex's card of 2026-11-28): when the host's own decision fails after the gate acknowledged, the hook can only
   report that the check ended without a decision. The host's log names that failure by its error class alone. */

type FakeServer = LocalMcpServer & { jsonEndpoints: LocalJsonEndpoint[] };
function fakeLocalServer(): FakeServer {
  return {
    port: 48123, token: 'test-token', jsonEndpoints: [],
    addLocalTool() { /* none */ }, addJsonEndpoint(endpoint: LocalJsonEndpoint) { this.jsonEndpoints.push(endpoint); },
    observeToolOutcomes() { /* none */ }, async start() { /* nothing listens */ }, async stop() { /* nothing to close */ },
  } as unknown as FakeServer;
}
function fakeSpawn() {
  return () => {
    const proc = new EventEmitter() as any;
    proc.pid = 1234; proc.exitCode = null;
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdout.setEncoding = () => undefined; proc.stderr.setEncoding = () => undefined;
    proc.stdin = { write: () => true, end: () => undefined };
    proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0); return true; };
    setTimeout(() => proc.emit('spawn'), 0);
    return proc;
  };
}

const stopping: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stopping.splice(0)) await stop(); });

it('logs a failed host decision by its error class only, and still fails the hook call', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-claude-gate-diag-'));
  const gate = fakeLocalServer();
  const config: AgentConfig = { id: 'claude-1', name: 'Claude Dev', role: 'pm', skill: '', provider: { providerId: 'anthropic', apiKeySecretName: 'K' },
    model: 'claude-sonnet-4-5', systemPrompt: 'Work.', autoApprove: true, allowedTools: ['read', 'write'], backend: 'claude', workingDirectory: dir };
  const backend = new ClaudeHeadlessBackend(config, undefined, undefined, {
    spawn: fakeSpawn() as any, toolGateServerFactory: () => gate, toolBridgeServerFactory: () => fakeLocalServer(),
    localMcpServerFactory: () => fakeLocalServer(), messageBus: new MessageBus(), commandPermission: { policy: new CommandPolicy('all') },
  });
  stopping.push(async () => { await backend.stop(50); await fs.rm(dir, { recursive: true, force: true }); });
  const events: Array<{ kind: string; line?: string }> = [];
  backend.onEvent(event => events.push(event as { kind: string; line?: string }));
  await backend.start({} as NodeJS.ProcessEnv, { pin: 'take' });
  (backend as unknown as { handlePreToolUse: () => Promise<never> }).handlePreToolUse = async () => { throw new TypeError('SECRET-MARKER C:\\private\\path'); };
  const route = gate.jsonEndpoints.find(endpoint => endpoint.path === '/gate')!;
  const written: string[] = [];
  const response = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, writeHead() { return this; }, flushHeaders() { /* none */ },
    write(chunk: string) { written.push(chunk); return true; }, end() { this.writableEnded = true; } });
  await expect(route.streamHandler!({ tool_name: 'Write', tool_input: { file_path: 'x' } }, response as never)).rejects.toThrow(TypeError);
  expect(written[0]).toBe('{"type":"ack"}\n');
  const logged = events.filter(event => event.kind === 'log').map(event => event.line ?? '');
  expect(logged).toContain('Claude tool check: the decision failed (TypeError); the tool call was not run.');
  expect(logged.join('\n')).not.toMatch(/SECRET-MARKER|private/);
});

it('logs how long the host was too busy to send heartbeats while it decided, and nothing when it was not', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-claude-gate-stall-'));
  const gate = fakeLocalServer();
  const config: AgentConfig = { id: 'claude-1', name: 'Claude Dev', role: 'pm', skill: '', provider: { providerId: 'anthropic', apiKeySecretName: 'K' },
    model: 'claude-sonnet-4-5', systemPrompt: 'Work.', autoApprove: true, allowedTools: ['read', 'write'], backend: 'claude', workingDirectory: dir };
  const backend = new ClaudeHeadlessBackend(config, undefined, undefined, {
    spawn: fakeSpawn() as any, toolGateServerFactory: () => gate, toolBridgeServerFactory: () => fakeLocalServer(),
    localMcpServerFactory: () => fakeLocalServer(), messageBus: new MessageBus(), commandPermission: { policy: new CommandPolicy('all') },
  });
  stopping.push(async () => { await backend.stop(50); await fs.rm(dir, { recursive: true, force: true }); });
  const events: Array<{ kind: string; line?: string }> = [];
  backend.onEvent(event => events.push(event as { kind: string; line?: string }));
  await backend.start({} as NodeJS.ProcessEnv, { pin: 'take' });
  const route = gate.jsonEndpoints.find(endpoint => endpoint.path === '/gate')!;
  const response = () => Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, writeHead() { return this; }, flushHeaders() { /* none */ },
    write() { return true; }, end() { this.writableEnded = true; } });
  const busyLines = () => events.filter(event => event.kind === 'log' && /was busy for/.test(event.line ?? ''));
  // Blocks the event loop for 2.6 s, as a synchronous step in a decision would.
  (backend as unknown as { handlePreToolUse: () => Promise<unknown> }).handlePreToolUse = async () => {
    const until = Date.now() + 2_600; while (Date.now() < until) { /* busy */ }
    return { allow: true };
  };
  await route.streamHandler!({ tool_name: 'Write', tool_input: {} }, response() as never);
  expect(busyLines()).toHaveLength(1);
  expect(busyLines()[0].line).toMatch(/^Claude tool check: UnodeAi was busy for 2\.\d s while deciding, so its heartbeats were late\.$/);
  (backend as unknown as { handlePreToolUse: () => Promise<unknown> }).handlePreToolUse = async () => ({ allow: true });
  await route.streamHandler!({ tool_name: 'Write', tool_input: {} }, response() as never);
  expect(busyLines()).toHaveLength(1);
}, 15_000);

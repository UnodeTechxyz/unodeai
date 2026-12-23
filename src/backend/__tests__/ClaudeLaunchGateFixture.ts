import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { EventEmitter } from 'node:events';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { ClaudeHeadlessBackend, type ClaudeHeadlessBackendDeps } from '../ClaudeHeadlessBackend';
import type { AgentConfig } from '../../types';
import type { BackendEvent } from '../AgentBackend';
import { createLocalMcpServer, type LocalJsonEndpoint, type LocalMcpServer } from '../../mcp/LocalMcpServer';

const roots: string[] = [];
const stops: Array<() => Promise<unknown>> = [];
const childCloses: Promise<unknown>[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  await Promise.all(childCloses.splice(0));
  // Windows can hold a stopped child's working folder for a moment. A child that still runs fails after the retries.
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
function harness(mode: string, overrides: Partial<ClaudeHeadlessBackendDeps> = {}, extra: Record<string, unknown> = {},
  options: { config?: AgentConfig; tools?: string[]; intercept?: NonNullable<LocalJsonEndpoint['streamHandler']> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unode-launch-'));
  roots.push(root);
  const cwd = path.join(root, "space $ ` % '");
  fs.mkdirSync(cwd);
  const log = path.join(root, 'log.txt');
  const control = path.join(root, 'control.json');
  fs.writeFileSync(control, JSON.stringify({ mode, log, ...extra }));
  const events: BackendEvent[] = [];
  const terminate = vi.fn(async (proc: import('node:child_process').ChildProcess) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return { status: 'already-stopped' as const };
    const done = new Promise<void>(resolve => proc.once('exit', () => resolve()));
    proc.kill();
    await done;
    return { status: 'confirmed-stopped' as const };
  });
  const routes: LocalJsonEndpoint[] = [];
  const servers: LocalMcpServer[] = [];
  const spawnFake = vi.fn((_cmd: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'fakeClaudeLaunch.cjs'), control, ...args], { ...options, shell: false });
    childCloses.push(new Promise(resolve => child.once('close', resolve)));
    return child;
  });
  const config: AgentConfig = options.config ?? { id: 'claude', name: 'Claude', role: 'developer', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'K' }, model: 'claude-sonnet-4-5', systemPrompt: 'Fixture',
    autoApprove: true, allowedTools: options.tools ?? ['read'], backend: 'claude', workingDirectory: cwd };
  const backend = new ClaudeHeadlessBackend(config, undefined, undefined, {
    spawn: spawnFake as never, toolGateTempRoot: root, terminateProcessTree: terminate,
    resolveClaudeLaunch: async () => ({ executable: process.execPath, shell: false }),
    toolGateServerFactory: () => {
      const server = createLocalMcpServer();
      servers.push(server);
      const add = server.addJsonEndpoint.bind(server);
      server.addJsonEndpoint = endpoint => {
        routes.push(endpoint);
        const stream = endpoint.streamHandler;
        add({ ...endpoint, streamHandler: options.intercept && stream
          ? async (body, response) => body.hook_event_name === 'SessionStart' || !String(body.tool_use_id).includes('_failure_')
            ? stream(body, response) : options.intercept!(body, response)
          : stream });
      };
      return server;
    }, ...overrides,
  });
  backend.onEvent(e => events.push(e));
  stops.push(() => backend.stop(100));
  return { root, cwd, backend, events, terminate, spawnFake, routes, servers,
    proc: () => spawnFake.mock.results.at(-1)!.value,
    setMode: (mode: string) => fs.writeFileSync(control, JSON.stringify({ mode, log })),
    log: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
    start: () => backend.start({}, { pin: 'take' }),
  };
}

type Harness = ReturnType<typeof harness>;
const fixtureSession = '74db4531-fd99-4cc2-b426-52b8a4bf5c61';
const copiedError = 'UnodeAi could not check this tool call: UnodeAi did not acknowledge the check in time (gate-silent, after 10.0 s). The call was not run; it can be tried again.';

const fixtureId = 'toolu_r4';
const fixtureTool = 'mcp__fixture__read_fixture';
const permission = (name: string, decision: 'accept' | 'reject' = 'reject') => ({
  decision, source: 'hook', reason_type: 'hook',
  ...(decision === 'reject' ? { hook_framing: { lead: `PreToolUse:${name} hook error: ` } } : {}),
});
const fixtureMeta = (value = permission(fixtureTool), id = fixtureId) => [{ id, permission_decision: value }];
function fixtureUse(h: Harness, name = fixtureTool, id = fixtureId, input = {}) {
  feed(h, { type: 'assistant', session_id: fixtureSession, parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name, input, caller: { type: 'direct' } }] } });
}
function fixtureResult(h: Harness, options: { meta?: unknown; error?: boolean; content?: string; replay?: boolean; session?: string } = {}) {
  feed(h, { type: 'user', session_id: options.session ?? fixtureSession, parent_tool_use_id: null,
    ...(options.replay ? { isReplay: true } : {}), tool_result_meta: options.meta,
    message: { content: [{ type: 'tool_result', tool_use_id: fixtureId, is_error: options.error ?? true, content: options.content ?? 'fixture error' }] } });
}
async function fixtureLaunch(overrides: Partial<ClaudeHeadlessBackendDeps> = {}, tools?: string[]) {
  const h = harness('idle', overrides, {}, { tools });
  await h.start();
  h.backend.sendUserTurn('fixture');
  feed(h, { type: 'system', subtype: 'init', session_id: fixtureSession, tools: ['Read', 'Bash', fixtureTool] });
  return h;
}

function fixtureResponse() {
  return Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableFinished: false,
    socket: { destroyed: false }, writeHead: vi.fn(), flushHeaders: vi.fn(), write: vi.fn(), end: vi.fn(),
  });
}

const noStop = (h: Harness) => {
  expect(h.terminate).not.toHaveBeenCalled();
  expect(h.events.some(e => e.kind === 'runtime_notice' || e.kind === 'tool_coverage_gap' || e.kind === 'exit')).toBe(false);
};
const feed = (h: Harness, event: unknown) => h.proc().stdout!.emit('data', JSON.stringify(event) + '\n');

async function hostedCall(server: LocalMcpServer, name: string, args: Record<string, unknown>, id?: string) {
  const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
    method: 'POST', headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args,
      ...(id ? { _meta: { 'claudecode/toolUseId': id } } : {}) } }),
  });
  expect(response.status).toBe(200);
  const { result } = await response.json() as { result: { content: Array<{ type: string; text: string }>; isError?: true } };
  return result;
}

export { harness, stops, roots, fixtureSession, copiedError, fixtureId, fixtureTool, permission, fixtureMeta, fixtureUse, fixtureResult, fixtureLaunch, fixtureResponse, noStop, feed, hostedCall };
export type { Harness };

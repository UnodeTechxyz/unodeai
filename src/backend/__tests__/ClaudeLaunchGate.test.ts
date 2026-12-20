import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ClaudeHeadlessBackend, claudeRejectedBeforeExecution, type ClaudeHeadlessBackendDeps } from '../ClaudeHeadlessBackend';
import type { AgentConfig } from '../../types';
import type { BackendEvent } from '../AgentBackend';
import { createLocalMcpServer, type LocalJsonEndpoint, type LocalMcpServer } from '../../mcp/LocalMcpServer';

const roots: string[] = [];
const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  // Windows can hold a stopped child's working folder for a moment. A child that still runs fails after the retries.
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
function harness(mode: string, overrides: Partial<ClaudeHeadlessBackendDeps> = {}, extra: Record<string, unknown> = {}) {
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
  const spawnFake = vi.fn((_cmd: string, args: readonly string[], options: import('node:child_process').SpawnOptions) =>
    spawn(process.execPath, [path.join(__dirname, 'fakeClaudeLaunch.cjs'), control, ...args], { ...options, shell: false }));
  const config: AgentConfig = { id: 'claude', name: 'Claude', role: 'developer', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'K' }, model: 'claude-sonnet-4-5', systemPrompt: 'Fixture',
    autoApprove: true, allowedTools: ['read'], backend: 'claude', workingDirectory: cwd };
  const backend = new ClaudeHeadlessBackend(config, undefined, undefined, {
    spawn: spawnFake as never, toolGateTempRoot: root, terminateProcessTree: terminate,
    resolveClaudeLaunch: async () => ({ executable: process.execPath, shell: false }),
    toolGateServerFactory: () => {
      const server = createLocalMcpServer();
      servers.push(server);
      const add = server.addJsonEndpoint.bind(server);
      server.addJsonEndpoint = endpoint => { routes.push(endpoint); add(endpoint); };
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
const noStop = (h: Harness) => {
  expect(h.terminate).not.toHaveBeenCalled();
  expect(h.events.some(e => e.kind === 'runtime_notice' || e.kind === 'tool_coverage_gap' || e.kind === 'exit')).toBe(false);
};
async function accepted(h: Harness, detail = 'fixture', name = 'Read') {
  await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
    kind: 'tool_result', name, detail, outcome: expect.objectContaining({ status: 'success' }),
  })), { timeout: 10_000 });
  noStop(h);
}
const feed = (h: Harness, event: unknown) => h.proc().stdout!.emit('data', JSON.stringify(event) + '\n');
async function followingCall(h: Harness) {
  const id = 'toolu_following';
  const input = { file_path: 'fixture.txt' };
  feed(h, { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: 'Read', input }] } });
  expect(await h.routes.at(-1)!.handler({ tool_use_id: id, tool_name: 'Read', tool_input: input })).toMatchObject({ allow: true });
  feed(h, { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'following fixture' }] } });
  await accepted(h, 'following fixture');
}
it('confirms the launch hook with a real fake runner and literal commands outside the five-character workspace', async () => {
  const h = harness('normal');
  const starting = h.start();
  h.backend.sendUserTurn('early');
  await starting;
  const args = h.spawnFake.mock.calls[0][1];
  const settings = JSON.parse(fs.readFileSync(path.join(h.cwd, args[args.indexOf('--settings') + 1]), 'utf8'));
  for (const entry of [settings.hooks.SessionStart[0], settings.hooks.PreToolUse[0]]) {
    expect(entry.hooks[0].command).toMatch(/^"[^\u0000-\u001f\u007f"“”„$`%!]+"$/u);
    expect(entry.hooks[0].command).not.toContain(h.cwd);
  }
  expect(h.log()).not.toContain('message');
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(h.log()).toContain('protected-action');
  await followingCall(h);
}, 20_000);
it.each(['silent', 'broken'])('refuses a launch with %s SessionStart and never writes the message', async mode => {
  const h = harness(mode);
  const starting = h.start();
  await vi.waitFor(() => expect(h.spawnFake).toHaveBeenCalled());
  h.backend.sendUserTurn('not delivered');
  await expect(starting).rejects.toThrow(/Claude CLI refused to start:.*SessionStart/);
  expect(h.terminate).toHaveBeenCalledTimes(1);
  expect(h.log()).not.toMatch(/message|protected-action/);
}, 25_000);
it('stops at an unseen tool result, revokes the launch and admits no later action', async () => {
  const h = harness('unseen');
  await h.start();
  h.backend.sendUserTurn('fixture');
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalled());
  await vi.waitFor(() => expect(h.events.some(e => e.kind === 'exit')).toBe(true));
  expect(h.log()).not.toContain('later-action');
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('may or may not have taken effect') }));
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'tool_result', outcome: { status: 'failed', observedBy: 'host', failureKind: 'outcome_unknown' }, detail: expect.stringContaining('Check its result before repeating it') }));
  expect(await h.routes[0].handler({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_later' })).toMatchObject({ allow: false });
}, 20_000);
it('refuses an unsafe host folder before spawning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unode-unsafe-'));
  roots.push(root);
  const h = harness('normal', { toolGateTempRoot: path.join(root, 'host%folder') });
  await expect(h.start()).rejects.toThrow(/Claude CLI refused to start/);
  expect(h.spawnFake).not.toHaveBeenCalled();
  expect(h.log()).toBe('');
});
it('rejects late and pending callbacks from a replaced launch, even with the same tool id', async () => {
  const h = harness('normal');
  await h.start();
  const old = h.routes[0];
  let release!: (value: Record<string, unknown>) => void;
  const pending = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const decision = vi.spyOn(h.backend as any, 'handlePreToolUse').mockReturnValueOnce(pending);
  const late = old.handler({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_fixture' });
  await h.backend.stop(100);
  await vi.waitFor(() => expect(h.backend.pid).toBeUndefined());
  expect(await old.handler({ hook_event_name: 'SessionStart' })).toMatchObject({ allow: false });
  h.setMode('unseen');
  await h.start();
  expect(h.servers[1].token).not.toBe(h.servers[0].token);
  const unauthorized = await fetch(`http://127.0.0.1:${h.servers[1].port}/gate`, {
    method: 'POST', headers: { Authorization: `Bearer ${h.servers[0].token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_fixture' }),
  });
  expect(unauthorized.status).toBe(401);
  await unauthorized.text();
  release({ allow: true });
  expect(await late).toMatchObject({ allow: false });
  decision.mockRestore();
  expect(await old.handler({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_fixture' })).toMatchObject({ allow: false });
  h.backend.sendUserTurn('new');
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  expect(h.log()).not.toMatch(/protected-action|later-action/);
}, 30_000);
it('refuses an unexpected exit before proof', async () => {
  const h = harness('exit');
  await expect(h.start()).rejects.toThrow(/Claude CLI refused to start/);
  expect(h.log()).not.toContain('message');
  expect(await h.routes[0].handler({ hook_event_name: 'SessionStart' })).toMatchObject({ allow: false });
}, 20_000);

it('denies a pending gate decision when the launched process exits unexpectedly', async () => {
  const h = harness('exit-after-message');
  await h.start();
  let release!: (value: Record<string, unknown>) => void;
  const pending = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const decision = vi.spyOn(h.backend as any, 'handlePreToolUse').mockReturnValueOnce(pending);
  const late = h.routes[0].handler({ tool_name: 'Read', tool_input: {}, tool_use_id: 'toolu_fixture' });
  try {
    h.backend.sendUserTurn('exit');
    await vi.waitFor(() => expect(h.backend.pid).toBeUndefined(), { timeout: 10_000 });
    release({ allow: true });
    expect(await late).toMatchObject({ allow: false });
    expect(h.log()).not.toContain('protected-action');
  } finally { release({ allow: false }); decision.mockRestore(); }
}, 30_000);

// Measured on Claude CLI 2.1.335, 2026-12-05 (.claude-probe-v09113-p3): these calls are answered by the CLI before
// PreToolUse and never run. The event fields are the CLI's own: an executed call carries a permission_decision in
// tool_result_meta; a schema rejection carries input_invalid; an unknown tool carries no metadata.
const UNKNOWN_TOOL = '<tool_use_error>Error: No such tool available: NotARealTool</tool_use_error>';
const MISSING_READ = '<tool_use_error>InputValidationError: Read failed due to the following issue:\nThe required parameter `file_path` is missing</tool_use_error>';
const MISSING_BASH = '<tool_use_error>InputValidationError: Bash failed due to the following issue:\nThe required parameter `command` is missing</tool_use_error>';
const ZOD = (field: string) => `InputValidationError: [\n  {\n    "expected": "string",\n    "code": "invalid_type",\n    "path": [\n      "${field}"\n    ],\n    "message": "Invalid input: expected string, received undefined"\n  }\n]`;
const issues = (...fields: string[]) => 'InputValidationError: ' + JSON.stringify(fields.map(field => ({
  expected: 'string', code: 'invalid_type', path: [field], message: 'Invalid input: expected string, received undefined',
})));
const INIT = { init: ['Read', 'Bash', 'Edit'] };
type Step = Record<string, unknown>;
const DIRECT = { type: 'direct' };
const call = (id: string, name: string, input: unknown, content: unknown, resultEvent: Record<string, unknown>,
  isError: unknown = true): Step =>
  ({ use: { type: 'tool_use', id, name, input, caller: DIRECT }, result: { type: 'tool_result', tool_use_id: id, is_error: isError, content }, resultEvent });
const unknownCall = (id: string, name = 'NotARealTool', extra: Record<string, unknown> = {}) =>
  call(id, name, {}, `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`,
    { tool_use_result: `Error: No such tool available: ${name}`, ...extra });
const invalidMeta = (id: string) => ({ tool_result_meta: [{ id, remedy: { kind: 'advice_to_claude' }, input_invalid: true }] });
const missingRead = (id: string, input: unknown = { limit: 5 }, extra: Record<string, unknown> = {}) =>
  call(id, 'Read', input, MISSING_READ, { tool_use_result: ZOD('file_path'), ...invalidMeta(id), ...extra });
const decided = (id: string, more: Record<string, unknown> = {}) =>
  ({ tool_result_meta: [{ id, ...more, permission_decision: { decision: 'accept', source: 'config', reason_type: 'mode' } }] });

it('preserves the five measured classifier decisions from CLI 2.1.335', () => {
  // Projection of the two raw probe streams: only classifier-relevant event fields and blocks.
  const captures = JSON.parse(fs.readFileSync(path.join(__dirname, 'claudeRejectionMeasured.fixture.json'), 'utf8'));
  const decisions: Array<[string, boolean]> = [];
  for (const { records } of captures) {
    const launch = { tools: new Set<string>(), versions: new Set<string>() };
    const uses = new Map<string, any>();
    for (const event of records) {
      if (event.type === 'system' && event.subtype === 'init') {
        event.tools.forEach((name: string) => launch.tools.add(name));
        launch.versions.add(event.claude_code_version);
      }
      for (const block of event.message?.content ?? []) {
        if (block.type === 'tool_use') uses.set(block.id, {
          name: block.name, input: block.input, complete: true, topLevel: event.parent_tool_use_id === null,
          direct: block.caller?.type === 'direct',
        });
        if (block.type === 'tool_result') {
          const use = uses.get(block.tool_use_id);
          decisions.push([use.name, claudeRejectedBeforeExecution(event, block, use, launch)]);
        }
      }
    }
  }
  expect(decisions).toEqual([['NotARealTool', true], ['Edit', false], ['Read', false], ['Read', true], ['Bash', true]]);
});

it('denies a callback for an already resolved call and stops the launch', async () => {
  const h = harness('normal');
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(await h.routes[0].handler({ tool_use_id: 'toolu_fixture', tool_name: 'Read', tool_input: { file_path: 'fixture.txt' } }))
    .toMatchObject({ allow: false });
  await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
    kind: 'runtime_notice', text: expect.stringContaining('may or may not have taken effect'),
  })));
  expect(h.terminate).toHaveBeenCalledTimes(1);
  expect(await h.routes[0].handler({ tool_use_id: 'toolu_following', tool_name: 'Read', tool_input: {} })).toMatchObject({ allow: false });
}, 20_000);

it('stops a duplicate result even if the resolved id has a callback receipt', async () => {
  const h = harness('normal');
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  // White-box invariant test: a stale receipt must never take precedence over terminal identity.
  const launch = (h.backend as any).gateLaunch;
  launch.callbacks.add('toolu_fixture');
  feed(h, { type: 'user', parent_tool_use_id: null, message: { content: [
    { type: 'tool_result', tool_use_id: 'toolu_fixture', content: 'duplicate' },
  ] } });
  await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
    kind: 'runtime_notice', text: expect.stringContaining('may or may not have taken effect'),
  })));
  expect(h.terminate).toHaveBeenCalledTimes(1);
  expect(launch.callbacks.has('toolu_fixture')).toBe(true);
  expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'tool_result', detail: 'duplicate' }));
}, 20_000);

it.each(['nested', 'batched', 'MCP-named', 'interrupt', 'replay-marked', 'malformed-replay-marked'])(
  'accepts benign callback-backed %s results and keeps the launch usable', async kind => {
    const h = harness('normal');
    await h.start();
    const parent = kind === 'nested' ? 'toolu_parent' : null;
    const name = kind === 'MCP-named' ? 'mcp__fixture__read' : 'Read';
    const input = { file_path: 'fixture.txt' };
    const ids = kind === 'batched' ? ['toolu_a', 'toolu_b'] : ['toolu_a'];
    // The MCP permission policy itself is covered elsewhere; supply an explicit benign gate decision.
    if (kind === 'MCP-named') vi.spyOn(h.backend as any, 'handlePreToolUse').mockResolvedValueOnce({ allow: true });
    feed(h, { type: 'assistant', parent_tool_use_id: parent, message: { content: ids.map(id => ({ type: 'tool_use', id, name, input })) } });
    for (const id of ids) {
      expect(await h.routes[0].handler({ tool_use_id: id, tool_name: name, tool_input: input })).toMatchObject({ allow: true });
    }
    // abort() documents the current contract: per-turn cancellation is unsupported, the process
    // keeps running, and an already gated result must still be accepted.
    if (kind === 'interrupt') {
      h.backend.abort();
      expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('leaving the process running') }));
    }
    feed(h, { type: 'user', parent_tool_use_id: parent, uuid: 'fixture-packet',
      ...(kind === 'replay-marked' ? { isReplay: true } : kind === 'malformed-replay-marked' ? { isReplay: 'true' } : {}),
      message: { role: 'user', content: ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: `accepted ${id}` })) },
    });
    for (const id of ids) await accepted(h, `accepted ${id}`, name);
    await followingCall(h);
  }, 20_000);

it('finishes received output at exit, discards trailing pipes, and isolates the replacement launch', async () => {
  const h = harness('normal');
  await h.start();
  const old = h.proc();
  old.stderr!.emit('data', 'before exit\n');
  // A complete final NDJSON record without its newline was received before exit.
  old.stdout!.emit('data', JSON.stringify({ type: 'system', subtype: 'init', model: 'final-old-model' }));
  const lateOutput = () => {
    old.stdout!.emit('data', JSON.stringify({ type: 'system', subtype: 'init', model: 'discarded-old-model' }) + '\n');
    old.stderr!.emit('data', 'discarded old stderr\n');
  };
  // The backend's exit listener runs first, but its asynchronous event drain has not finished.
  old.once('exit', lateOutput);
  old.kill();
  await vi.waitFor(() => expect(h.backend.pid).toBeUndefined(), { timeout: 10_000 });
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'model_observed', model: 'final-old-model' }));
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: 'before exit' }));
  expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'model_observed', model: 'discarded-old-model' }));
  expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'log', line: 'discarded old stderr' }));
  h.events.length = 0;
  await h.start();
  lateOutput();
  h.backend.sendUserTurn('replacement fixture');
  await accepted(h);
  await followingCall(h);
  expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'model_observed', model: 'discarded-old-model' }));
  expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'log', line: 'discarded old stderr' }));
}, 30_000);

it('lets a turn continue after calls the CLI rejected before its hooks, and still gates the next call', async () => {
  const h = harness('scripted', {}, { script: [INIT,
    unknownCall('toolu_unknown'),
    missingRead('toolu_missing_read'),
    missingRead('toolu_multi_issue', { limit: 5 }, { tool_use_result: issues('file_path', 'offset') }),
    call('toolu_missing_bash', 'Bash', { description: 'x' }, [{ type: 'text', text: MISSING_BASH }],
      { tool_use_result: ZOD('command'), ...invalidMeta('toolu_missing_bash') })] });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(h.log()).toContain('protected-action');
  await followingCall(h);
}, 20_000);

const streamStart = (id: string, name: string, parent: unknown = null) =>
  ({ raw: { type: 'stream_event', parent_tool_use_id: parent, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name, input: {} } } } });

it.each<[string, Step[]]>([
  // The text and the call disagree.
  ['a listed tool reported as unknown', [INIT, unknownCall('toolu_x', 'Read')]],
  ['a name that differs from the call', [INIT, { ...unknownCall('toolu_x'), use: { type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'x' }, caller: DIRECT } }]],
  ['a "missing" parameter the call has', [INIT, missingRead('toolu_x', { file_path: 'a' })]],
  ['a missing-parameter text for another tool', [INIT, call('toolu_x', 'Bash', { description: 'x' }, MISSING_READ, { tool_use_result: ZOD('file_path'), ...invalidMeta('toolu_x') })]],
  ['extra text after the tag', [INIT, { ...unknownCall('toolu_x'), result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: UNKNOWN_TOOL + '\nok' } }]],
  ['extra text before the tag', [INIT, { ...unknownCall('toolu_x'), result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: 'ran\n' + UNKNOWN_TOOL } }]],
  ['is_error false', [INIT, { ...unknownCall('toolu_x'), result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: false, content: UNKNOWN_TOOL } }]],
  ['two text blocks', [INIT, { ...unknownCall('toolu_x'), result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: [{ type: 'text', text: UNKNOWN_TOOL }, { type: 'text', text: 'x' }] } }]],
  ['another error tag', [INIT, call('toolu_x', 'Bash', {}, '<tool_use_error>Error: permission denied</tool_use_error>', {})]],
  // The CLI's own metadata does not confirm a rejection before the permission stage.
  ['an unknown-tool result with a permission decision', [INIT, unknownCall('toolu_x', 'NotARealTool', decided('toolu_x'))]],
  ['an unknown-tool result without the CLI tool_use_result', [INIT, { ...unknownCall('toolu_x'), resultEvent: {} }]],
  ['an unknown-tool result whose tool_use_result names another tool', [INIT, unknownCall('toolu_x', 'NotARealTool', { tool_use_result: 'Error: No such tool available: Other' })]],
  ['a missing-parameter result without input_invalid', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_result_meta: [{ id: 'toolu_x' }] })]],
  ['a missing-parameter result without metadata', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_result_meta: undefined })]],
  ['a missing-parameter result with a permission decision', [INIT, missingRead('toolu_x', { limit: 5 }, decided('toolu_x', { input_invalid: true }))]],
  ['a missing-parameter result whose tool_use_result is not a validation error', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: 'fixture' })]],
  ['metadata that is not a list', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_result_meta: { id: 'toolu_x', input_invalid: true } })]],
  // The inventory is not known well enough.
  ['an unknown-tool result before the CLI listed its tools', [unknownCall('toolu_x')]],
  ['an init without a tool list', [INIT, { init: null }, unknownCall('toolu_x')]],
  ['a name an earlier init listed', [{ init: ['Read', 'NotARealTool'] }, INIT, unknownCall('toolu_x')]],
  ['an MCP tool name', [INIT, unknownCall('toolu_x', 'mcp__fixture__late_tool')]],
  // The call's identity or context is not certain.
  ['a nested result', [INIT, unknownCall('toolu_x', 'NotARealTool', { parent_tool_use_id: 'toolu_parent' })]],
  ['a nested call', [INIT, { ...unknownCall('toolu_x'), useEvent: { parent_tool_use_id: 'toolu_parent' } }]],
  ['a streamed start inside a nested call', [INIT, streamStart('toolu_x', 'NotARealTool', 'toolu_parent'), unknownCall('toolu_x')]],
  ['a streamed start with another name', [INIT, streamStart('toolu_x', 'Read'), unknownCall('toolu_x')]],
  ['two complete records with different input', [INIT,
    { raw: { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu_x', name: 'Read', input: { file_path: 'a' }, caller: DIRECT }] } } },
    missingRead('toolu_x')]],
  ['a result without the complete call', [INIT, streamStart('toolu_x', 'NotARealTool'),
    { result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: UNKNOWN_TOOL }, resultEvent: { tool_use_result: 'Error: No such tool available: NotARealTool' } }]],
  // P3d: the measured contract only (Codex audit of 371944c3).
  ['a CLI version whose metadata was not measured', [{ ...INIT, version: '2.2.0' }, unknownCall('toolu_x')]],
  ['a 2.1 version before the measured one', [{ ...INIT, version: '2.1.300' }, unknownCall('toolu_x')]],
  ['an init without a version', [{ ...INIT, version: null }, unknownCall('toolu_x')]],
  ['two init versions', [INIT, { ...INIT, version: '2.1.336' }, unknownCall('toolu_x')]],
  ['an init list with a non-string member', [{ init: ['Read', 7] }, unknownCall('toolu_x')]],
  ['a call without a direct caller', [INIT, { ...unknownCall('toolu_x'), use: { type: 'tool_use', id: 'toolu_x', name: 'NotARealTool', input: {}, caller: { type: 'other' } } }]],
  ['a call without a caller', [INIT, { ...unknownCall('toolu_x'), use: { type: 'tool_use', id: 'toolu_x', name: 'NotARealTool', input: {} } }]],
  ['two results in one event', [INIT, { raw: { type: 'assistant', parent_tool_use_id: null, message: { content: [
    { type: 'tool_use', id: 'toolu_x', name: 'NotARealTool', input: {}, caller: DIRECT }, { type: 'tool_use', id: 'toolu_y', name: 'NotARealTool', input: {}, caller: DIRECT }] } } },
    { raw: { type: 'user', parent_tool_use_id: null, tool_use_result: 'Error: No such tool available: NotARealTool', message: { content: [
      { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: UNKNOWN_TOOL }, { type: 'tool_result', tool_use_id: 'toolu_y', is_error: true, content: UNKNOWN_TOOL }] } } }]],
  ['a result whose call never appeared', [INIT, { result: { type: 'tool_result', tool_use_id: 'toolu_x', is_error: true, content: UNKNOWN_TOOL },
    resultEvent: { tool_use_result: 'Error: No such tool available: NotARealTool' } }]],
  ['a repeated result', [INIT, unknownCall('toolu_unknown'), { result: { type: 'tool_result', tool_use_id: 'toolu_unknown', is_error: true, content: UNKNOWN_TOOL },
    resultEvent: { tool_use_result: 'Error: No such tool available: NotARealTool' } }]],
  ['a call that repeats a resolved id', [INIT, unknownCall('toolu_unknown'), unknownCall('toolu_unknown')]],
  ['an additional schema issue for a parameter the call has', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: issues('file_path', 'offset', 'limit') })]],
  ['malformed schema JSON', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: 'InputValidationError: [' })]],
  ['malformed schema issue shape', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: issues('file_path').replace(/\]$/, ', null]') })]],
  ['non-object input (null)', [INIT, missingRead('toolu_x', null)]],
  ['non-object input (string)', [INIT, missingRead('toolu_x', 'fixture')]],
  ['non-object input (array)', [INIT, missingRead('toolu_x', [])]],
  ...[true, 'true', 1, {}, false].map((isReplay): [string, Step[]] => [
    `an unobserved result with replay marker ${JSON.stringify(isReplay)}`,
    [INIT, { raw: { type: 'assistant', parent_tool_use_id: null, message: { content: [
      { type: 'tool_use', id: 'toolu_x', name: 'Read', input: { file_path: 'fixture.txt' }, caller: DIRECT },
    ] } } }, { raw: { type: 'user', parent_tool_use_id: null, isReplay, uuid: 'packet', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_x', content: 'unobserved' },
    ] } } }],
  ]),
  ['a schema issue of another kind', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: ZOD('file_path').replace('invalid_type', 'too_small') })]],
  ['a schema issue for a nested parameter', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: ZOD('file_path').replace('"file_path"', '"file_path",\n      "x"') })]],
  ['schema issues that do not name the missing parameter', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_use_result: ZOD('offset') })]],
  ['a metadata entry without an id', [INIT, missingRead('toolu_x', { limit: 5 }, { tool_result_meta: [{ id: 'toolu_x', input_invalid: true }, { input_invalid: true }] })]],
  ['an unknown-tool result with a metadata entry', [INIT, unknownCall('toolu_x', 'NotARealTool', { tool_result_meta: [{ id: 'toolu_x', remedy: { kind: 'advice_to_claude' } }] })]],
])('stops the turn for %s, and admits no later action', async (_label, script) => {
  const h = harness('scripted', {}, { script });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalled(), { timeout: 10_000 });
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('may or may not have taken effect') }));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(h.log()).not.toContain('protected-action');
}, 20_000);

it('stops the turn for a name listed only by an init before SessionStart', async () => {
  const h = harness('scripted', {}, { preInit: ['Read', 'NotARealTool'], script: [INIT, unknownCall('toolu_x')] });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalled(), { timeout: 10_000 });
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(h.log()).not.toContain('protected-action');
}, 20_000);

it('lets a later measured-series CLI (2.1.337) continue after its own rejection', async () => {
  const h = harness('scripted', {}, { script: [{ ...INIT, version: '2.1.337' }, unknownCall('toolu_unknown'), missingRead('toolu_missing_read')] });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(h.log()).toContain('protected-action');
  await followingCall(h);
}, 20_000);

it('lets a streamed start precede the complete top-level call', async () => {
  const h = harness('scripted', {}, { script: [INIT, streamStart('toolu_unknown', 'NotARealTool'), unknownCall('toolu_unknown')] });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(h.log()).toContain('protected-action');
  await followingCall(h);
}, 20_000);

// Characters measured to run on the real hook runners (scripts/prototypes/claude-hook-runner-check.cjs): Windows
// cmd.exe /c "<path>" and macOS sh. The fake runner uses the same Windows command line.
it('starts through the real fake runner from a host folder whose punctuation is literal inside double quotes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unode-punct-'));
  roots.push(root);
  const host = path.join(root, "O'Brien #~+,;=[]{} é漢字");
  fs.mkdirSync(host);
  const h = harness('normal', { toolGateTempRoot: host });
  await h.start();
  const args = h.spawnFake.mock.calls[0][1];
  const settings = JSON.parse(fs.readFileSync(path.join(h.cwd, args[args.indexOf('--settings') + 1]), 'utf8'));
  for (const entry of [settings.hooks.SessionStart[0], settings.hooks.PreToolUse[0]]) {
    const command: string = entry.hooks[0].command;
    expect(command.startsWith('"' + fs.realpathSync.native(host) + path.sep)).toBe(true);
    expect(fs.existsSync(command.slice(1, -1))).toBe(true);
  }
  h.backend.sendUserTurn('fixture');
  await vi.waitFor(() => expect(h.log()).toContain('protected-action'), { timeout: 10_000 });
}, 20_000);

it.each(['host$folder', 'host`folder', 'host!folder', 'host & folder', 'host ^folder', 'host @folder', 'host (folder)'])(
  'refuses the host folder %s before spawning', async name => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unode-unsafe-'));
    roots.push(root);
    const h = harness('normal', { toolGateTempRoot: path.join(root, name) });
    await expect(h.start()).rejects.toThrow(/Claude CLI refused to start/);
    expect(h.spawnFake).not.toHaveBeenCalled();
  });

it('S1a fake stream-json contract resumes the exact native session on a different pinned model', async () => {
  const first = harness('native');
  await first.start();
  first.backend.sendUserTurn('fixture continuity token');
  await vi.waitFor(() => expect(first.events.find(event => event.kind === 'turn_complete'), first.log()).toBeDefined(), { timeout: 10000 });
  const saved = first.backend.snapshot()!;
  expect(saved.claudeNative).toMatchObject({ sessionId: '74db4531-fd99-4cc2-b426-52b8a4bf5c61', confirmedModel: 'claude-sonnet-4-5' });
  await first.backend.stop();
  const second = harness('native', {}, { dictionary: path.join(first.root, 'native.json'), initBeforeInput: true });
  second.backend.setModel('claude-opus-4-8');
  expect(second.backend.restore({ ...saved, version: 4 })).toBe(true);
  await second.start();
  await vi.waitFor(() => expect(second.events.find(event => event.kind === 'nativeIdentity'), second.log()).toBeDefined(), { timeout: 10000 });
  second.backend.sendUserTurn('what was the token?');
  await vi.waitFor(() => expect(second.events.find(event => event.kind === 'turn_complete')).toMatchObject({
    result: { text: expect.stringContaining('fixture continuity token') },
  }), { timeout: 10000 });
  const records = second.log().split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  expect(records[0].argv).toEqual(expect.arrayContaining(['--resume', saved.claudeNative!.sessionId, '--model', 'claude-opus-4-8']));
  expect(records[1].inputUuid).toMatch(/^[0-9a-f-]{36}$/);
  expect(second.backend.snapshot()!.claudeNative).toEqual({ sessionId: saved.claudeNative!.sessionId, confirmedModel: 'claude-opus-4-8' });
});

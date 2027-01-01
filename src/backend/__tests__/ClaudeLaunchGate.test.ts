import { harness, stops, roots, fixtureSession, copiedError, fixtureId, fixtureTool, permission, fixtureMeta, fixtureUse, fixtureResult, fixtureLaunch, fixtureResponse, noStop, feed, type Harness } from './ClaudeLaunchGateFixture';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ClaudeHeadlessBackend, claudeRejectedBeforeExecution } from '../ClaudeHeadlessBackend';
import { TeamMcpBridge } from '../../mcp/TeamMcpBridge';
import { createLocalMcpServer } from '../../mcp/LocalMcpServer';
import { TeamTools } from '../TeamTools';
import { CommandPolicy } from '../CommandPolicy';
import { MessageBus } from '../../bus/MessageBus';

it('projects the real wrapper outcomes from the offline native and MCP fixture', async () => {
  const mcp = createLocalMcpServer();
  const handler = vi.fn(async () => 'fixture success');
  mcp.addLocalTool({ name: 'read_fixture', description: 'A synthetic local result', inputSchema: { type: 'object' }, handler });
  await mcp.start();
  stops.push(() => mcp.stop());
  const cases: Array<{ id: string; name: string; input: Record<string, unknown>; mode: string; content?: string }> =
    ['Read', 'mcp__fixture__read_fixture'].flatMap((name, group) =>
    ['silent', 'ack', 'connection', 'deny', 'allow'].map(mode => ({
      id: `toolu_${group}_${['silent', 'ack', 'connection'].includes(mode) ? 'failure_' : ''}${mode}`,
      name: group === 0 && mode === 'deny' ? 'WebSearch' : name, input: { fixtureMode: mode }, mode,
    })));
  for (const mode of ['shell-ok', 'shell-error']) {
    cases.push({ id: `toolu_${mode}`, name: 'Bash', input: { command: 'echo fixture' }, mode, content: copiedError });
  }
  let ackWritten: number | undefined;
  const h = harness('contract', { commandPermission: { policy: new CommandPolicy('all') },
    requestToolApproval: async request => ({
      allow: request.input.fixtureMode === 'allow', note: 'Fixture approval declined.',
    }),
  }, { sessionId: fixtureSession, cases, mcp: { url: `http://127.0.0.1:${mcp.port}/mcp`, token: mcp.token } }, {
    tools: ['read', 'write', 'execute'],
    intercept: async (body, response) => {
      const id = String(body.tool_use_id);
      if (id.endsWith('connection')) response.destroy();
      if (id.endsWith('ack')) {
        const timer = setTimeout(() => {
          ackWritten = Date.now();
          response.writeHead(200);
          response.write('{"type":"ack"}\n');
        }, 1_500);
        response.once('close', () => clearTimeout(timer));
      }
    },
  });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'The turn continued.' })), { timeout: 16_000 });
  expect(ackWritten).toBeDefined();
  const records = h.log().split(/\r?\n/).filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const tools = h.events.filter(event => event.kind === 'tool_result');
  expect(tools.map(event => event.name)).toEqual(cases.map(entry => entry.name));
  for (const [index, entry] of cases.entries()) {
    const record = records.find(item => item.id === entry.id);
    const result = tools[index];
    if (entry.id.includes('_failure_')) {
      expect(record.exit).toBe(2);
      expect(record.permission).toEqual({ decision: 'reject', source: 'hook', reason_type: 'hook',
        hook_framing: { lead: `PreToolUse:${entry.name} hook error: ` } });
      const stage = { silent: 'gate-silent', ack: 'heartbeat-lost', connection: 'connection-failed' }[entry.mode];
      expect(record.stderr).toContain(stage);
      if (entry.mode !== 'connection') {
        const seconds = Number(/after (\d+\.\d) s/.exec(record.stderr)?.[1]);
        expect(seconds).toBeGreaterThanOrEqual(entry.mode === 'ack' ? 11.4 : 9.9);
        expect(result.detail).toContain(stage);
      } else expect(result.detail).toContain('The call did not run. You can try it again if it is still needed and permitted.');
      expect(result.outcome).toEqual({ status: 'refused', observedBy: 'host', reason: 'tool-check' });
    } else if (entry.mode === 'deny') {
      expect(record).toMatchObject({ exit: 0, permission: { decision: 'reject', source: 'hook', reason_type: 'hook' } });
      expect(record.permission.hook_framing).toBeUndefined();
      expect(result.outcome).toMatchObject({ status: 'refused', observedBy: 'host',
        reason: entry.name === 'WebSearch' ? 'capability' : 'consent' });
      expect(result.detail).toMatch(/host policy gate is not configured|Fixture approval declined/);
    } else {
      expect(record).toMatchObject({ exit: 0, permission: { decision: 'accept', source: 'hook', reason_type: 'hook' } });
      expect(result.outcome.status).toBe(entry.mode === 'shell-error' ? 'failed' : 'success');
      if (entry.name === 'Bash') expect(result.detail).toBe(copiedError);
    }
  }
  expect(handler).toHaveBeenCalledOnce();
  expect(h.log().split(/\r?\n/).filter(line => line.startsWith('native-handler:')).sort())
    .toEqual(['native-handler:toolu_0_allow', 'native-handler:toolu_shell-error', 'native-handler:toolu_shell-ok']);
  noStop(h);
}, 22_000);

it.each([
  ['wrong tool-use id', fixtureMeta(permission(fixtureTool), 'toolu_sibling')],
  ['wrong framing', fixtureMeta(permission('Read'))],
  ['wrong source', fixtureMeta({ ...permission(fixtureTool), source: 'config' })],
  ['ambiguous metadata', [...fixtureMeta(), ...fixtureMeta()]],
])('stops on a purported rejection with %s', async (_name, meta) => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  fixtureResult(h, { meta, content: copiedError });
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledOnce());
  expect(h.events).not.toContainEqual(expect.objectContaining({ outcome: { status: 'refused', observedBy: 'host', reason: 'tool-check' } }));
});

it.each([
  ['replayed tool result', { replay: true }],
  ['stale session', { session: 'stale' }],
])('rejects exact-looking proof on a %s', async (_name, options) => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  fixtureResult(h, { ...options, meta: fixtureMeta() });
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledOnce());
});

it.each([false, true])('stops on unjoined success or errored accept (is_error=%s)', async error => {
  const h = await fixtureLaunch();
  fixtureUse(h, error ? 'Bash' : fixtureTool);
  fixtureResult(h, { error, ...(error ? { meta: fixtureMeta(permission('Bash', 'accept')) } : {}) });
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledOnce());
});

it('stops when a positive bridge admission contradicts exact-looking rejection', async () => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  const launch = (h.backend as any).gateLaunch;
  launch.admissions.set(fixtureId, new Set([fixtureTool]));
  fixtureResult(h, { meta: fixtureMeta() });
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledOnce());
});

it('keeps independent PM delegations on an enforcement Stop with unknown attribution', async () => {
  const bus = new MessageBus();
  stops.push(async () => bus.dispose());
  const team = new TeamTools('pm', { list: () => [], resolve: () => undefined }, bus);
  const interrupt = vi.spyOn(team, 'interruptPending');
  const h = await fixtureLaunch({ teamMcpBridge: new TeamMcpBridge(team) });
  fixtureUse(h);
  fixtureResult(h, { error: false });
  await vi.waitFor(() => {
    expect(h.terminate).toHaveBeenCalledOnce();
    expect(interrupt).not.toHaveBeenCalled();
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice',
      text: 'The PM stopped. Teammates can finish work already assigned.\nSend the PM a message to review saved results.' }));
  });
});

it('starts no policy or callback contact on a dead socket', async () => {
  const h = await fixtureLaunch({}, ['read', 'write']);
  const decide = vi.spyOn(h.backend as any, 'handlePreToolUse');
  const response = fixtureResponse();
  response.socket.destroyed = true;
  await h.routes[0].streamHandler!({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: fixtureTool, tool_input: {} }, response as never);
  expect(decide).not.toHaveBeenCalled();
  expect(response.write).not.toHaveBeenCalled();
  expect((h.backend as any).gateLaunch.callbacks.has(fixtureId)).toBe(false);
});

it.each(['close first', 'result first'])('ends only the pending check and ignores a late remembered approval (%s)', async order => {
  const remember = vi.fn();
  let approve!: (decision: { allow: boolean; remember: boolean }) => void;
  const requestToolApproval = vi.fn(() => new Promise<{ allow: boolean; remember: boolean }>(resolve => { approve = resolve; }));
  const h = await fixtureLaunch({ requestToolApproval, toolAlwaysAllow: { has: () => false, remember } }, ['read', 'write']);
  const staged = vi.spyOn(h.backend as any, 'stageGatePermission');
  fixtureUse(h);
  const response = fixtureResponse();
  const pending = h.routes[0].streamHandler!({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: fixtureTool, tool_input: {} }, response as never);
  await vi.waitFor(() => expect(requestToolApproval).toHaveBeenCalledOnce());
  const close = () => { response.socket.destroyed = true; response.emit('close'); };
  // Let the approval promise resolve before its consumer resumes, so the final liveness check is exercised.
  approve({ allow: true, remember: true });
  if (order === 'close first') {
    queueMicrotask(close);
    await pending;
    fixtureResult(h, { meta: fixtureMeta() });
  } else {
    queueMicrotask(() => fixtureResult(h, { meta: fixtureMeta() }));
    await pending;
    close();
  }
  await (h.backend as any).eventChain;
  expect(remember).not.toHaveBeenCalled();
  expect(staged).not.toHaveBeenCalled();
  expect(response.write).not.toHaveBeenCalledWith(expect.stringContaining('"allow":true'));
  expect(h.events).toContainEqual(expect.objectContaining({ outcome: { status: 'refused', observedBy: 'host', reason: 'tool-check' } }));
  noStop(h);
});

it.each(['start first', 'result first', 'completion only'])('projects authorized native background launch (%s)', async order => {
  const h = await fixtureLaunch({}, ['read', 'write', 'execute']);
  const input = { run_in_background: true };
  fixtureUse(h, 'Bash', fixtureId, input);
  expect(await h.routes[0].handler({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: 'Bash', tool_input: input }))
    .toMatchObject({ allow: true });
  const background = () => feed(h, { type: 'system', subtype: order === 'completion only' ? 'task_notification' : 'task_started',
    session_id: fixtureSession, task_type: 'local_bash', is_backgrounded: true, task_id: 'fixture', tool_use_id: fixtureId });
  if (order === 'start first') background();
  fixtureResult(h, { error: false, meta: fixtureMeta(permission('Bash', 'accept')) });
  if (order !== 'start first') background();
  feed(h, { type: 'result', subtype: 'success', result: 'done', session_id: fixtureSession });
  await (h.backend as any).eventChain;
  const result = h.events.find(event => event.kind === 'tool_result');
  if (order === 'completion only') expect(result?.outcome).not.toHaveProperty('commandStartedInBackground');
  else expect(result).toMatchObject({ outcome: { commandStartedInBackground: true },
    detail: 'The command started in the background. Check its status for the result.' });
  noStop(h);
});
it('shows later assistant text live when a background result has no task_started', async () => {
  const h = await fixtureLaunch({}, ['read', 'write', 'execute']);
  const input = { run_in_background: true };
  fixtureUse(h, 'Bash', fixtureId, input);
  expect(await h.routes[0].handler({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: 'Bash', tool_input: input }))
    .toMatchObject({ allow: true });
  fixtureResult(h, { error: false, meta: fixtureMeta(permission('Bash', 'accept')) });
  feed(h, { type: 'assistant', session_id: fixtureSession, message: { content: [{ type: 'text', text: 'Still working.' }] } });
  await (h.backend as any).eventChain;
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'Still working.' }));
  expect(h.events.find(event => event.kind === 'tool_result')?.outcome).toMatchObject({ status: 'success' });
  expect(h.events.find(event => event.kind === 'tool_result')?.outcome).not.toHaveProperty('commandStartedInBackground');
  noStop(h);
});

async function accepted(h: Harness, detail = 'fixture', name = 'Read') {
  await vi.waitFor(() => expect(h.events).toContainEqual(expect.objectContaining({
    kind: 'tool_result', name, detail, outcome: expect.objectContaining({ status: 'success' }),
  })), { timeout: 10_000 });
  noStop(h);
}

it('reads one large Claude tool result with framing work proportional to its size', async () => {
  for (const size of [1024 * 1024, 4 * 1024 * 1024]) {
    const h = await fixtureLaunch({ commandPermission: { policy: new CommandPolicy('all') } }, ['read', 'write', 'execute']);
    const input = { command: 'echo fixture' };
    fixtureUse(h, 'Bash', fixtureId, input);
    expect(await h.routes.at(-1)!.handler({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: 'Bash', tool_input: input }))
      .toMatchObject({ allow: true });
    const detail = 'x'.repeat(size - 1) + '終';
    const line = JSON.stringify({
      type: 'user', session_id: fixtureSession, parent_tool_use_id: null, tool_result_meta: fixtureMeta(permission('Bash', 'accept')),
      message: { content: [{ type: 'tool_result', tool_use_id: fixtureId, content: detail }] },
    });
    const indexOf = String.prototype.indexOf;
    const parse = JSON.parse;
    let searched = 0;
    let decoded = 0;
    String.prototype.indexOf = function (needle: string, start = 0) {
      if (needle === '\n') searched += this.length - start;
      return indexOf.call(this, needle, start);
    };
    JSON.parse = function (source, reviver) {
      if (source.length >= size) decoded += source.length;
      return parse(source, reviver);
    };
    try {
      for (let at = 0; at < line.length; at += 4096) {
        h.proc().stdout!.emit('data', line.slice(at, at + 4096));
      }
      h.proc().stdout!.emit('data', '\n');
    } finally {
      String.prototype.indexOf = indexOf;
      JSON.parse = parse;
    }
    expect(searched).toBe(line.length + 1);
    expect(decoded).toBe(line.length);
    await (h.backend as any).eventChain;
    const results = h.events.filter(event => event.kind === 'tool_result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: 'Bash', detail, outcome: { status: 'success' } });
    noStop(h);
  }
});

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

it('denies a callback for an already resolved call and keeps the launch usable', async () => {
  const h = harness('normal');
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(await h.routes[0].handler({ tool_use_id: 'toolu_fixture', tool_name: 'Read', tool_input: { file_path: 'fixture.txt' } }))
    .toMatchObject({ allow: false });
  await followingCall(h);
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

// In these old validation fixtures the call still pairs with an error. Without the validation proof
// R4 records an unknown result. The rest of the fixtures have conflicting identity, metadata or execution.
const unknownValidationOutcomes = new Set([
  'a listed tool reported as unknown', 'a name that differs from the call', 'a "missing" parameter the call has',
  'a missing-parameter text for another tool', 'extra text after the tag', 'extra text before the tag',
  'two text blocks', 'another error tag', 'an unknown-tool result without the CLI tool_use_result',
  'an unknown-tool result whose tool_use_result names another tool', 'a missing-parameter result without input_invalid',
  'a missing-parameter result without metadata', 'a missing-parameter result whose tool_use_result is not a validation error',
  'an unknown-tool result before the CLI listed its tools',
  'an init without a tool list', 'a name an earlier init listed', 'an MCP tool name',
  'a CLI version whose metadata was not measured', 'a 2.1 version before the measured one', 'an init without a version',
  'two init versions', 'an init list with a non-string member', 'a call without a direct caller', 'a call without a caller',
  'two results in one event', 'an additional schema issue for a parameter the call has',
  'malformed schema JSON', 'malformed schema issue shape', 'a schema issue of another kind',
  'a schema issue for a nested parameter', 'schema issues that do not name the missing parameter',
  'an unknown-tool result with a metadata entry',
]);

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
])('handles unproved CLI validation for %s', async (label, script) => {
  const h = harness('scripted', {}, { script });
  await h.start();
  h.backend.sendUserTurn('fixture');
  if (unknownValidationOutcomes.has(label)) {
    await accepted(h);
    expect(h.events).toContainEqual(expect.objectContaining({ outcome: { status: 'failed', observedBy: 'host', failureKind: 'result_unknown' } }));
    expect(h.log()).toContain('protected-action');
    return;
  }
  await vi.waitFor(() => expect(h.terminate).toHaveBeenCalled(), { timeout: 10_000 });
  expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('may or may not have taken effect') }));
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(h.log()).not.toContain('protected-action');
}, 20_000);

it('keeps the result unknown for a name listed only by an init before SessionStart', async () => {
  const h = harness('scripted', {}, { preInit: ['Read', 'NotARealTool'], script: [INIT, unknownCall('toolu_x')] });
  await h.start();
  h.backend.sendUserTurn('fixture');
  await accepted(h);
  expect(h.events).toContainEqual(expect.objectContaining({ outcome: { status: 'failed', observedBy: 'host', failureKind: 'result_unknown' } }));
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

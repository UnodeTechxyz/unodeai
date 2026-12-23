import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { TeamMcpBridge } from '../../mcp/TeamMcpBridge';
import { MessageBus } from '../../bus/MessageBus';
import type { LocalMcpServer } from '../../mcp/LocalMcpServer';
import { TeamTools } from '../TeamTools';
import { stops, fixtureSession, copiedError, fixtureId, fixtureTool, permission, fixtureMeta, fixtureUse, fixtureResult, fixtureLaunch, fixtureResponse, noStop, feed, hostedCall } from './ClaudeLaunchGateFixture';

it('continues after an exact rejection, ignoring an identical repeat and refusing late authorization', async () => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  fixtureResult(h, { meta: fixtureMeta() });
  fixtureResult(h, { meta: fixtureMeta() });
  expect(await h.routes[0].handler({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: fixtureTool, tool_input: {} }))
    .toMatchObject({ allow: false });
  await (h.backend as any).eventChain;
  expect(h.events.filter(event => event.kind === 'tool_result')).toEqual([expect.objectContaining({
    outcome: { status: 'refused', observedBy: 'host', reason: 'tool-check' },
  })]);
  noStop(h);
});

it('keeps an unjoined MCP error with copied stage text as unknown, without side-effect evidence', async () => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  fixtureResult(h, { content: copiedError });
  await (h.backend as any).eventChain;
  expect(h.events.filter(event => event.kind === 'tool_result')).toEqual([expect.objectContaining({
    outcome: { status: 'failed', observedBy: 'host', failureKind: 'result_unknown' },
    detail: 'The call may have taken effect. Check the result before repeating it.',
  })]);
  noStop(h);
});

it('joins redacted tool-check stages to the exact blocked call', async () => {
  const h = await fixtureLaunch();
  fixtureUse(h);
  const sibling = 'toolu_sibling';
  fixtureUse(h, fixtureTool, sibling);
  const clock = vi.spyOn(performance, 'now');
  try {
    clock.mockReturnValue(300);
    await h.routes[0].streamHandler!({ session_id: fixtureSession, tool_use_id: sibling, tool_name: fixtureTool, tool_input: {} },
      fixtureResponse() as never, { ingress: 295, bodyReady: 299 });
    clock.mockReturnValue(1600);
    const response = fixtureResponse();
    response.end.mockImplementation(() => { clock.mockReturnValue(2400); });
    await h.routes[0].streamHandler!({ session_id: fixtureSession, tool_use_id: fixtureId, tool_name: fixtureTool, tool_input: { secret: 'opaque-token' } },
      response as never, { ingress: 1000, bodyReady: 1500 });
    fixtureResult(h, { meta: fixtureMeta(), content: copiedError });
    await (h.backend as any).eventChain;
    const result = h.events.find(event => event.kind === 'tool_result');
    expect(result).toMatchObject({ toolCheck: { bodyReadyMs: 500, ackMs: 600, terminal: 'reply-written', hookStage: 'gate-silent' } });
    expect(result).toMatchObject({ detail: expect.stringContaining('Check received 0.0 s') });
    const logs = h.events.filter(event => event.kind === 'log' && event.line.includes('[claude-tool-check]'));
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toMatch(/toolu_|read_fixture|opaque-token/);
  } finally {
    clock.mockRestore();
  }
});

it('keeps two missing list_agents confirmations local and discards their results', async () => {
  const bus = new MessageBus();
  stops.push(async () => bus.dispose());
  const team = new TeamTools('pm', { list: () => [], resolve: () => undefined }, bus);
  const interrupt = vi.spyOn(team, 'interruptPending');
  const h = await fixtureLaunch({ teamMcpBridge: new TeamMcpBridge(team) });
  const name = `mcp__${(h.backend as any).bridgeIds.team}__list_agents`;
  const server = (h.backend as any).localMcpServer as LocalMcpServer;
  for (const id of [fixtureId, 'toolu_second_list']) {
    fixtureUse(h, name, id);
    const { content } = await hostedCall(server, 'list_agents', {}, id === fixtureId ? id : undefined);
    expect(content[0].type).toBe('text');
    const event = { type: 'user', session_id: fixtureSession, parent_tool_use_id: null,
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: 'unverified content' }] } };
    feed(h, event);
    feed(h, event);
  }
  await (h.backend as any).eventChain;
  const results = h.events.filter(event => event.kind === 'tool_result');
  expect(results.map(event => event.outcome)).toEqual([
    { status: 'failed', observedBy: 'host', failureKind: 'read_unavailable' },
    { status: 'failed', observedBy: 'host', failureKind: 'read_unavailable' },
  ]);
  expect(JSON.stringify(results)).not.toContain('unverified content');
  expect(interrupt).not.toHaveBeenCalled();
  noStop(h);
});

it('keeps an authenticated file read provisional until its authorized result joins', async () => {
  const bus = new MessageBus();
  stops.push(async () => bus.dispose());
  const h = await fixtureLaunch({ messageBus: bus });
  const backend = h.backend as any;
  const server = backend.filesBridgeServer as LocalMcpServer;
  const name = `mcp__${backend.bridgeIds.files}__read_file`;
  const noteRead = vi.spyOn(backend.filesBridgeTools.fileWrites, 'noteRead');
  const file = 'synthetic-note.txt';
  await fs.promises.writeFile(path.join(h.cwd, file), 'private fixture output');
  const input = { path: file, line_numbers: true };
  fixtureUse(h, name, fixtureId, input);
  const read = await hostedCall(server, 'read_file', input, fixtureId);
  expect(read.isError).toBeUndefined();
  expect(noteRead).not.toHaveBeenCalled();
  fixtureResult(h, { error: false, content: read.content[0].text });
  await backend.eventChain;
  expect(h.events.filter(event => event.kind === 'tool_result')).toEqual([expect.objectContaining({
    outcome: { status: 'failed', observedBy: 'host', failureKind: 'read_unavailable' },
  })]);
  expect(noteRead).not.toHaveBeenCalled();
  expect(backend.filesBridgeTools.reviewReceipts.readReceipts()).toEqual([]);

  const id = 'toolu_verified_read';
  fixtureUse(h, name, id, input);
  expect(await h.routes[0].handler({ session_id: fixtureSession, tool_use_id: id, tool_name: name, tool_input: input }))
    .toMatchObject({ allow: true });
  const verified = await hostedCall(server, 'read_file', input, id);
  feed(h, { type: 'user', session_id: fixtureSession, parent_tool_use_id: null,
    tool_result_meta: fixtureMeta(permission(name, 'accept'), id),
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: verified.content, is_error: false }] } });
  await backend.eventChain;
  expect(h.events.filter(event => event.kind === 'tool_result').at(-1)).toMatchObject({ outcome: { status: 'success', observedBy: 'host' } });
  expect(noteRead).toHaveBeenCalledOnce();
  noStop(h);
});

it.each(['local refusal', 'denied disclosure', 'state-consuming tool', 'external lookalike'])(
  'keeps the safety decision ahead of read recovery for %s', async scenario => {
    const bus = new MessageBus();
    stops.push(async () => bus.dispose());
    const team = new TeamTools('pm', { list: () => [], resolve: () => undefined }, bus);
    const h = await fixtureLaunch({ teamMcpBridge: new TeamMcpBridge(team), messageBus: bus });
    const backend = h.backend as any;
    const name = scenario === 'state-consuming tool' ? `mcp__${backend.bridgeIds.team}__collect_ready_tasks`
      : scenario === 'external lookalike' ? 'mcp__outside__list_agents' : `mcp__${backend.bridgeIds.files}__read_file`;
    const input = { path: path.join(h.root, 'outside.txt') };
    fixtureUse(h, name, fixtureId, input);
    if (scenario === 'local refusal' || scenario === 'denied disclosure') {
      await fs.promises.writeFile(input.path, 'private fixture output');
      const refused = await hostedCall(backend.filesBridgeServer, 'read_file', input, fixtureId);
      expect(refused.isError).toBe(true);
      fixtureResult(h, { content: scenario === 'local refusal' ? refused.content[0].text : 'private fixture output',
        error: scenario === 'local refusal' });
    } else {
      fixtureResult(h, { error: false, content: 'unverified content' });
    }
    await backend.eventChain;
    if (scenario === 'local refusal') {
      expect(h.events.find(event => event.kind === 'tool_result')).toMatchObject({ outcome: { status: 'refused' } });
      noStop(h);
    } else {
      await vi.waitFor(() => expect(h.terminate).toHaveBeenCalledOnce());
      expect(h.events.filter(event => event.kind === 'tool_result').some(event => event.detail?.includes('private fixture output'))).toBe(false);
    }
  },
);

it.each(['list_dir', 'search_files', 'read_conversation_log', 'inspect_task_status'])(
  'drops an invalid attributable result from registered %s', async tool => {
    const bus = new MessageBus();
    stops.push(async () => bus.dispose());
    const team = new TeamTools('pm', { list: () => [], resolve: () => undefined }, bus);
    const h = await fixtureLaunch({ teamMcpBridge: new TeamMcpBridge(team), messageBus: bus });
    const backend = h.backend as any;
    const endpoint = tool === 'inspect_task_status' ? backend.bridgeIds.team : backend.bridgeIds.files;
    const name = `mcp__${endpoint}__${tool}`;
    expect(backend.gateLaunch.safeHostedReads.has(name)).toBe(true);
    fixtureUse(h, name);
    feed(h, { type: 'user', session_id: fixtureSession, parent_tool_use_id: null, message: { content: [
      { type: 'tool_result', tool_use_id: fixtureId, content: { unexpected: 'unverified content' } },
    ] } });
    await backend.eventChain;
    const result = h.events.find(event => event.kind === 'tool_result');
    expect(result).toMatchObject({ outcome: { status: 'failed', observedBy: 'host', failureKind: 'read_unavailable' } });
    expect(result?.detail).not.toContain('unverified content');
    noStop(h);
  },
);

import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { ClaudeHeadlessBackend, claudeRejectedBeforeExecution } from '../ClaudeHeadlessBackend';
import type { BackendEvent } from '../AgentBackend';
import type { AgentConfig } from '../../types';
import { createLocalMcpServer } from '../../mcp/LocalMcpServer';
import { TeamMcpBridge } from '../../mcp/TeamMcpBridge';
import { TeamTools } from '../TeamTools';
import { TaskInputResolver } from '../TaskContract';
import { ContentAssetStore } from '../../content/ContentAssetStore';
import { WorkspaceTools } from '../WorkspaceTools';
import { MessageBus } from '../../bus/MessageBus';
import { hostToolRefused, hostToolSucceeded } from '../toolSummary';
import { channel } from 'node:diagnostics_channel';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { TASK_TIMING_CHANNEL } from '../../observability/TaskTiming';

function harness() {
  const config: AgentConfig = { id: 'claude', name: 'Claude', role: 'developer', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'fixture' }, model: 'fixture', systemPrompt: '',
    autoApprove: true, allowedTools: ['read'], backend: 'claude', workingDirectory: process.cwd() };
  const backend = new ClaudeHeadlessBackend(config);
  const internal = backend as any;
  const launch = { started: true, failed: false, callbacks: new Set<string>(), uses: new Map(), resolved: new Set(),
    decisions: new Map(), pendingChecks: new Map(), backgroundStarts: new Map(), resolvedResults: new Map(), admissionTurns: new Map(),
    hostOwnedTools: new Set(), admissions: new Map(), resolvedDiagnostics: new Map(), versions: new Set(['2.1.335']), tools: new Set(['Read']),
    checkTimings: new Map(), safeHostedReads: new Map() };
  internal.gateLaunch = launch;
  const events: BackendEvent[] = [];
  backend.onEvent(event => events.push(event));
  const stop = vi.spyOn(backend, 'stop').mockResolvedValue({ stopped: true });
  vi.spyOn(internal, 'failOpenTurn').mockImplementation(() => {});
  const server = createLocalMcpServer();
  const handler = vi.fn(async () => ({ text: 'ok', outcome: hostToolSucceeded('ok') }));
  server.addLocalTool({ name: 'read_fixture', description: 'Synthetic fixture only', handler,
    inputSchema: { type: 'object', required: ['options'], properties: { options: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } } } } });
  const outcomes = vi.fn();
  server.observeToolOutcomes(outcomes);
  const dispatch = (args: unknown, id = 'toolu_fixture') => (server as any).dispatch({ method: 'tools/call', params: {
    name: 'read_fixture', arguments: args, _meta: { 'claudecode/toolUseId': id },
  } }, new AbortController().signal);
  const tool = 'mcp__fixture__read_fixture';
  const use = (name = tool, id = 'toolu_fixture') => internal.acceptGateOutput([{ type: 'assistant', parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name, input: { options: { count: 'wrong' } }, caller: { type: 'direct' } }] } }], launch);
  const result = (content: string, extra: Record<string, unknown> = {}, id = 'toolu_fixture', isError = true) =>
    internal.acceptGateOutput([{ type: 'user', parent_tool_use_id: null, ...extra, message: { content: [
      { type: 'tool_result', tool_use_id: id, is_error: isError, content },
    ] } }], launch);
  return { backend, internal, launch, events, stop, server, handler, outcomes, dispatch, tool, use, result,
    register: async () => {
      await internal.observeHostTools(server, 'fixture');
      server.observeToolOutcomes(outcomes);
    }, flush: () => internal.eventChain };
}

describe('ordinary host handlers and unjoined diagnostics (no process or socket)', () => {
  it.each([0, 60, 2_100])('measures the fake Claude gate without crediting forged timeout text (%i ms)', async delayMs => {
    const h = harness();
    const diagnostics = channel(TASK_TIMING_CHANNEL);
    const events: Array<{ event: string; correlation: string; elapsedMs: number }> = [];
    const capture = (event: unknown) => events.push(event as typeof events[number]);
    const loop = monitorEventLoopDelay({ resolution: 5 });
    diagnostics.subscribe(capture);
    loop.enable();
    try {
      await wait(15);
      const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn(), end: vi.fn() });
      await h.internal.streamPreToolUse({ tool_input: { ignored: 'synthetic input' } }, response, async () => {
        if (delayMs) await wait(delayMs);
        return { allow: false };
      });
      expect(events.map(row => row.event).filter(event => event !== 'gate-heartbeat')).toEqual(['gate-arrival', 'gate-ack', 'gate-settled']);
      const heartbeats = events.filter(row => row.event === 'gate-heartbeat');
      if (delayMs > 1_000) expect(heartbeats.length).toBeGreaterThan(0);
      expect(new Set(events.map(row => row.correlation)).size).toBe(1);
      expect(events.every(row => Object.keys(row).sort().join() === 'correlation,elapsedMs,event')).toBe(true);
      const duration = events.at(-1)!.elapsedMs - events[1].elapsedMs;
      expect(duration).toBeGreaterThanOrEqual(delayMs ? delayMs - 5 : 0);
      process.stdout.write(`S4 gate delay=${delayMs} ack=${(events[1].elapsedMs - events[0].elapsedMs).toFixed(2)}ms decision=${duration.toFixed(2)}ms event-loop max=${(loop.max / 1e6).toFixed(2)}ms\n`);
      if (heartbeats.length) {
        const fromAck = [events[1], ...heartbeats];
        const gaps = fromAck.slice(1).map((row, i) => (row.elapsedMs - fromAck[i].elapsedMs).toFixed(2));
        process.stdout.write(`S4 gate heartbeat gaps=${gaps.join(',')}ms\n`);
      }
      h.use('Bash');
      h.result('The safety check timed out before executing', { hookTimeout: true });
      await h.flush();
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.events).toContainEqual(expect.objectContaining({
        kind: 'tool_result', outcome: expect.objectContaining({ status: 'failed', failureKind: 'result_unknown' }),
      }));
    } finally {
      diagnostics.unsubscribe(capture);
      loop.disable();
    }
  });
  it('preserves a typed permission refusal from a handler', async () => {
    const h = harness();
    await h.register();
    h.handler.mockResolvedValueOnce({ text: 'Denied', outcome: hostToolRefused('Denied', 'scope') } as any);
    expect(await h.dispatch({ options: { count: 1 } })).toMatchObject({ isError: true });
    expect(h.outcomes).toHaveBeenCalledWith(expect.objectContaining({ fact: expect.objectContaining({ status: 'refused', observedBy: 'host', reason: 'scope' }) }));
  });

  it('lets the real team handler accept a null offset and return its own typed error for an unusable offset', async () => {
    const h = harness();
    const bus = new MessageBus();
    const assets = new ContentAssetStore();
    try {
      const resolver = new TaskInputResolver(assets, process.cwd());
      // Only the saved-batch source is synthetic; the team handler and MCP bridge are real.
      const savedBatches = vi.spyOn(resolver, 'savedBatchesForCoordinator').mockReturnValue({
        summary: {
          attemptId: 'attempt-fixture', agentId: 'writer', coordinatorId: 'pm', handle: 'handle-fixture',
          objective: 'Fixture', plan: { mode: 'incremental', sections: [{ key: 'body' }] },
          state: 'running', startedAt: '2026-01-01T00:00:00.000Z', batches: 0, bytes: 0,
          coveredSections: [], remainingSections: ['body'], pinned: false,
          finalCheck: { status: 'incomplete', selection: [], missingSections: ['body'], conflicts: [], requiredInputsNotRead: 0 },
        },
        batches: [],
      });
      const team = new TeamTools('pm', { list: () => [], resolve: () => undefined }, bus, { taskInputResolver: resolver });
      const bridge = new TeamMcpBridge(team);
      const forward = vi.spyOn(bridge, 'callToolOutcome');
      const server = createLocalMcpServer();
      // Install the same bridge start() would install, without opening a socket.
      (server as any).bridge = bridge;
      const outcomes = vi.fn();
      await h.internal.observeHostTools(server, 'team');
      server.observeToolOutcomes(outcomes);
      const files = createLocalMcpServer();
      for (const tool of h.internal.buildFilesBridgeTools(new WorkspaceTools(process.cwd(), new Set(['read'])))) files.addLocalTool(tool);
      await h.internal.observeHostTools(files, 'files');
      expect(h.launch.hostOwnedTools).toContain('mcp__files__read_file');
      expect((await bridge.listTools()).find(tool => tool.name === 'read_saved_batches')?.inputSchema)
        .toMatchObject({ properties: { offset: { type: 'integer' } } });
      const dispatch = (offset: unknown, id: string, signal: AbortSignal) => (server as any).dispatch({ method: 'tools/call', params: {
        name: 'read_saved_batches', arguments: { handle: 'handle-fixture', offset },
        _meta: { 'claudecode/toolUseId': id },
      } }, signal);
      const toleratedSignal = new AbortController().signal;
      expect(await dispatch(null, 'toolu_tolerated', toleratedSignal)).toEqual({ content: [{ type: 'text', text: 'saved batches: none yet.' }] });
      expect(forward).toHaveBeenCalledExactlyOnceWith('read_saved_batches', { handle: 'handle-fixture', offset: null }, toleratedSignal, 'toolu_tolerated');
      expect(forward.mock.calls[0][2]).toBe(toleratedSignal);
      expect(savedBatches).toHaveBeenCalledWith('handle-fixture', 'pm', undefined);
      expect(outcomes).toHaveBeenCalledWith({ name: 'read_saved_batches', toolUseId: 'toolu_tolerated', fact: { status: 'success', observedBy: 'host' } });
      h.use('mcp__team__read_saved_batches');
      const invalidSignal = new AbortController().signal;
      const refused = await dispatch('wrong', 'toolu_fixture', invalidSignal);
      expect(refused).toEqual({ isError: true, content: [{ type: 'text', text: 'Error: offset must be a whole number of characters, 0 or more. Use the offset an earlier read named.' }] });
      expect(forward).toHaveBeenCalledTimes(2);
      expect(forward).toHaveBeenLastCalledWith('read_saved_batches', { handle: 'handle-fixture', offset: 'wrong' }, invalidSignal, 'toolu_fixture');
      expect(forward.mock.calls[1][2]).toBe(invalidSignal);
      expect(outcomes).toHaveBeenLastCalledWith({ name: 'read_saved_batches', toolUseId: 'toolu_fixture', fact: { status: 'failed', observedBy: 'host', failureKind: 'error' } });
      h.result(refused.content[0].text);
      await h.flush();
      expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('tool=read_saved_batches host-owned=yes is_error=true errorClass=other metadataKeys=none gateCallback=no serverAdmission=yes') }));
    } finally { bus.dispose(); await assets.dispose(); }
  });

  it('records only the sanitized shape, and still stops if a host admission has no callback', async () => {
    const h = harness();
    await h.register();
    h.use();
    await h.dispatch({ options: { count: 'wrong' } });
    const secret = 'sk-fixture-secret';
    const privatePath = '/private/fixture/data.txt';
    const raw = `InputValidationError: ${secret} ${privatePath}`;
    h.result(raw, { tool_use_result: raw, tool_result_meta: [{ id: 'toolu_fixture', input_invalid: true, remedy: secret, [privatePath]: secret }] });
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    const lines = h.events.filter(event => event.kind === 'log');
    expect(lines).toEqual([{ kind: 'log', stream: 'stderr', line: '[claude-unjoined] tool=read_fixture host-owned=yes is_error=true errorClass=InputValidationError metadataKeys=id,input_invalid,remedy gateCallback=no serverAdmission=yes cliVersion=2.1.335 reason=contradictory-evidence hostDecision=absent gateStage=unobserved cliPermission=absent cliDecision=none cliSource=none cliReason=none' }]);
    expect(JSON.stringify(lines)).not.toContain(secret);
    expect(JSON.stringify(lines)).not.toContain(privatePath);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('could not confirm whether read_fixture ran') }));
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('starts Claude again if needed and attempts to resume the same conversation') }));
    expect(JSON.stringify(h.events)).not.toContain('Safety limit');
    expect(h.events).toContainEqual({ kind: 'tool_coverage_gap', reason: 'host-decision-unjoined' });
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'tool_result', outcome: { status: 'failed', observedBy: 'host', failureKind: 'outcome_unknown' } }));
  });

  it.each([
    { state: 'absent', stage: 'closed-after-write', source: 'hook', reason: 'missing-allow', permission: 'accept', decision: 'accept', shown: 'hook' },
    { state: 'pending', stage: 'awaiting-reply', source: 'hook', reason: 'missing-allow', permission: 'accept', decision: 'accept', shown: 'hook' },
    { state: 'mismatch', stage: 'unobserved', source: 'hook', reason: 'decision-mismatch', permission: 'accept', decision: 'accept', shown: 'hook' },
    { state: 'deny', stage: 'reply-written', source: 'hook', reason: 'contradictory-evidence', permission: 'accept', decision: 'accept', shown: 'hook' },
    { state: 'absent', stage: 'closed-after-write', source: '/private/unrecognized-source', reason: 'permission-metadata', permission: 'accept-other', decision: 'accept', shown: 'other' },
    { state: 'allow', stage: 'reply-written', source: '/private/unrecognized-source', reason: 'permission-metadata', permission: 'invalid', decision: 'reject', shown: 'other' },
  ])('records $state host decision, $stage gate stage and $permission CLI permission at a stop', async ({ state, stage, source, reason, permission, decision, shown }) => {
    const h = harness();
    const id = 'toolu_fixture';
    const name = 'PowerShell';
    h.use(name, id);
    h.launch.callbacks.add(id);
    if (state === 'pending') h.launch.pendingChecks.set(id, new AbortController());
    if (state === 'allow' || state === 'deny' || state === 'mismatch') {
      h.launch.decisions.set(id, { name, allow: state !== 'deny', session: state === 'mismatch' ? 'private-stale-session' : undefined });
    }
    h.launch.checkTimings.set(id, {
      name, session: stage === 'unobserved' ? 'private-stale-session' : undefined,
      check: { correlation: '0123456789ab', toolClass: 'native', terminal: stage === 'unobserved' ? 'reply-written' : stage },
    });
    h.result('private command output', { tool_result_meta: [{ id, permission_decision: {
      decision, source, reason_type: 'hook',
    } }] }, id, false);
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    const logs = h.events.filter(event => event.kind === 'log' && event.line.startsWith('[claude-unjoined]'));
    expect(logs).toEqual([{ kind: 'log', stream: 'stderr', line: `[claude-unjoined] tool=PowerShell host-owned=no is_error=false errorClass=other metadataKeys=id,permission_decision gateCallback=yes serverAdmission=no cliVersion=2.1.335 reason=${reason} hostDecision=${state} gateStage=${stage} cliPermission=${permission} cliDecision=${decision} cliSource=${shown} cliReason=hook` }]);
  });

  const otherAccepts: { source: string; reason_type?: string }[] = [
    { source: 'config', reason_type: 'rule' },
    { source: 'config', reason_type: 'subcommandResults' },
    { source: 'config', reason_type: 'classifier' },
    { source: 'config', reason_type: 'permissionPromptTool' },
    { source: 'config' },
    { source: 'user_temporary' },
    { source: 'user_permanent', reason_type: 'rule' },
    { source: 'a-later-source', reason_type: 'a-later-reason' },
  ];
  const acceptName = (accept: { source: string; reason_type?: string }) => `${accept.source}/${accept.reason_type ?? 'none'}`;
  const settled = async (state: 'allow' | 'deny' | 'absent' | 'pending' | 'other name' | 'other session' | 'other turn' | 'prompt denied',
    metadata: unknown[], isError = false) => {
    const h = harness();
    const id = 'toolu_fixture';
    const name = 'PowerShell';
    h.use(name, id);
    h.launch.callbacks.add(id);
    if (state === 'pending') h.launch.pendingChecks.set(id, new AbortController());
    else if (state !== 'absent') h.launch.decisions.set(id, { name: state === 'other name' ? 'Bash' : name, allow: state !== 'deny',
      session: state === 'other session' ? 'stale' : undefined, turn: state === 'other turn' ? {} : undefined });
    if (state === 'prompt denied') {
      h.internal.recordPermissionPromptRefusal(id, name, 'user', 'Declined');
    }
    h.result('command output', { tool_result_meta: metadata }, id, isError);
    await h.flush();
    return h;
  };
  const meta = (permission: Record<string, unknown>, id = 'toolu_fixture') => ({ id, permission_decision: { decision: 'accept', ...permission } });

  it.each(otherAccepts.flatMap(accept => [false, true].map(isError => ({ accept, isError, as: acceptName(accept) }))))(
    'goes on after the host allowed the call and the CLI accepted it as $as (error $isError)', async ({ accept, isError }) => {
      const h = await settled('allow', [meta(accept)], isError);
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
      expect(h.events).not.toContainEqual(expect.objectContaining({ kind: 'tool_coverage_gap' }));
    });

  it.each((['deny', 'absent', 'pending', 'other name', 'other session', 'other turn', 'prompt denied'] as const)
    .flatMap(state => otherAccepts.flatMap(accept => [false, true].map(isError => ({ state, accept, isError, as: acceptName(accept) }))))
    // A failed result of a call the person declined is an ordinary refusal; only its success contradicts the answer.
    .filter(({ state, isError }) => state !== 'prompt denied' || !isError))(
    'stops a result the CLI accepted as $as when the host decision is $state (error $isError)', async ({ state, accept, isError }) => {
      const h = await settled(state, [meta(accept)], isError);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

  it.each([
    ['a reject', [meta({ decision: 'reject', source: 'user_reject' })]],
    ['a cancel', [meta({ decision: 'cancelled', source: 'user_abort' })]],
    ['a framed accept', [meta({ source: 'config', reason_type: 'rule', hook_framing: { lead: 'x' } })]],
    ['no source', [meta({})]],
    ['a source that is no text', [meta({ source: 7 })]],
    ['a reason that is no text', [meta({ source: 'config', reason_type: null })]],
    ['two entries for the call', [meta({ source: 'config' }), meta({ source: 'config' })]],
    ['an entry for another call', [meta({ source: 'config' }, 'toolu_other')]],
  ])('still stops a success with %s after the host allowed the call', async (_name, metadata) => {
    const h = await settled('allow', metadata);
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('reason=permission-metadata hostDecision=allow') }));
  });

  it.each(['mcp__fixture__read_fixture', 'mcp__fixture__not_exported', 'mcp__other__read_fixture'])('continues an unknown rejection for %s without admission or callback', async name => {
    const h = harness();
    await h.register();
    h.use(name);
    h.result('<tool_use_error>unknown shape</tool_use_error>');
    await h.flush();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'tool_result', name,
      outcome: { status: 'failed', observedBy: 'host', failureKind: 'result_unknown' } }));
  });

  it('uses a fixed label for an unjoined tool name containing field separators', async () => {
    const h = harness();
    await h.register();
    h.use('mcp__other__x host-owned=yes');
    h.result('unchecked success', {}, 'toolu_fixture', false);
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('tool=tool host-owned=no') }));
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'runtime_notice', text: expect.stringContaining('could not confirm whether tool ran') }));
  });

  it('stops on missing callback even if an admitted handler threw after entry (no outcome)', async () => {
    const h = harness();
    await h.register();
    h.use();
    h.handler.mockRejectedValueOnce(new Error('fixture failure after entry'));
    await expect(h.dispatch({ options: { count: 1 } })).rejects.toThrow('fixture failure');
    expect(h.handler).toHaveBeenCalledTimes(1);
    expect(h.outcomes).not.toHaveBeenCalled();
    h.result('unknown result');
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('serverAdmission=yes') }));
  });

  it('does not attribute a host admission to a different endpoint with the same tool label and call id', async () => {
    const h = harness();
    await h.register();
    h.use('mcp__external__read_fixture');
    await h.dispatch({ options: { count: 1 } });
    h.result('unknown result');
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('tool=read_fixture host-owned=no is_error=true errorClass=other metadataKeys=none gateCallback=no serverAdmission=no') }));
  });

  it('stops on a success without a callback and does not mistake a local-looking name for an exported tool', async () => {
    const h = harness();
    await h.register();
    h.use('mcp__fixture__read_fixture_extra');
    h.result('success', {}, 'toolu_fixture', false);
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('host-owned=no is_error=false errorClass=other') }));
  });

  it('ignores an identical result and retains positive diagnostics for a conflicting repeat', async () => {
    const h = harness();
    await h.register();
    h.use();
    h.launch.callbacks.add('toolu_fixture');
    h.launch.decisions.set('toolu_fixture', { name: h.tool, input: { options: { count: 'wrong' } }, allow: true });
    await h.dispatch({ options: { count: 1 } });
    h.result('ok', {}, 'toolu_fixture', false);
    expect(h.stop).not.toHaveBeenCalled();
    h.result('ok', {}, 'toolu_fixture', false);
    await h.flush();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.events.filter(event => event.kind === 'tool_result')).toHaveLength(1);
    h.result('different result', {}, 'toolu_fixture', false);
    await h.flush();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toContainEqual(expect.objectContaining({ kind: 'log', line: expect.stringContaining('tool=read_fixture host-owned=yes is_error=false errorClass=other metadataKeys=none gateCallback=yes serverAdmission=yes') }));
  });

  it('keeps the measured rejection decisions exactly as recorded', () => {
    const captures = JSON.parse(fs.readFileSync(path.join(__dirname, 'claudeRejectionMeasured.fixture.json'), 'utf8'));
    const decisions: boolean[] = [];
    for (const { records } of captures) {
      const launch = { tools: new Set<string>(), versions: new Set<string>() };
      const uses = new Map<string, any>();
      for (const event of records) {
        if (event.type === 'system' && event.subtype === 'init') {
          event.tools.forEach((name: string) => launch.tools.add(name));
          launch.versions.add(event.claude_code_version);
        }
        for (const block of event.message?.content ?? []) {
          if (block.type === 'tool_use') uses.set(block.id, { name: block.name, input: block.input, complete: true,
            topLevel: event.parent_tool_use_id === null, direct: block.caller?.type === 'direct' });
          if (block.type === 'tool_result') decisions.push(claudeRejectedBeforeExecution(event, block, uses.get(block.tool_use_id), launch));
        }
      }
    }
    expect(decisions).toEqual([true, false, false, true, true]);
  });
});

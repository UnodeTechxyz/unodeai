import { describe, expect, it } from 'vitest';
import { ClaudeHeadlessBackend } from '../ClaudeHeadlessBackend';
import type { BackendEvent } from '../AgentBackend';
import type { AgentConfig } from '../../types';
import { TurnTimingTracker } from '../../session/TurnTiming';

// Pure parser transcript: no start, process, hook server, network, credentials or filesystem.
function fixture() {
  const backend = new ClaudeHeadlessBackend({ id: 'synthetic', name: 'Synthetic', role: 'custom', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: '' }, model: 'synthetic', systemPrompt: '',
    autoApprove: false, allowedTools: [], backend: 'claude', workingDirectory: process.cwd() } as AgentConfig);
  const parser = backend as any;
  parser.turnOpen = true;
  parser.turnRun = {};
  const events: BackendEvent[] = [];
  const time = { now: 0 };
  const timing = new TurnTimingTracker(() => time.now);
  timing.begin('synthetic', undefined); timing.modelRequest('synthetic');
  backend.onEvent(event => {
    events.push(event);
    if (event.kind === 'tool_use' && event.claudeObservation !== null) {
      timing.toolStarted('synthetic', event.callId, false, event.name, event.claudeObservation);
    } else if (event.kind === 'tool_result' && event.claudeObservation !== null) {
      timing.toolFinished('synthetic', event.callId, false, event.claudeObservation);
    }
  });
  const start = (id: string, name: string, parent?: string, isReplay = false) => parser.handleEvent({
    type: 'assistant', parent_tool_use_id: parent, isReplay,
    message: { content: [{ type: 'tool_use', id, name, input: { path: 'synthetic-private-path', prose: 'not retained' } }] },
  });
  const result = (id: string, parent?: string, isReplay = false) => parser.handleEvent({
    type: 'user', parent_tool_use_id: parent, isReplay,
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'synthetic-private-output' }] },
  });
  const snapshot = () => timing.snapshot('synthetic');
  return { parser, events, time, timing, start, result, snapshot };
}

describe('Claude native timing observations', () => {
  it('measures the synthetic field sequence without inventing an Agent result or refreshing child age on heartbeats', async () => {
    const f = fixture();
    await f.start('agent', 'Agent');
    for (let i = 0; i < 13; i++) {
      f.time.now += 1000; await f.start('read-' + i, 'read_workbook', 'agent');
      f.time.now += 1000; await f.result('read-' + i, 'agent');
    }
    const lastAction = f.snapshot()?.nativeSubagent?.lastChildAction;
    expect(lastAction).toEqual({ label: 'read_workbook', observedAt: new Date(26000).toISOString() });
    for (let i = 0; i < 45; i++) {
      f.time.now += 10000;
      // Host snapshots/heartbeats are not provider actions.
      expect(f.snapshot()?.nativeSubagent?.lastChildAction).toEqual(lastAction);
    }
    expect(f.snapshot()?.phaseActiveMs).toBe(476000);
    await f.start('next', 'ToolSearch', 'agent');
    expect(f.snapshot()?.nativeSubagent?.lastChildAction?.observedAt).toBe(new Date(476000).toISOString());
    f.time.now += 1000; await f.result('next', 'agent');
    f.time.now += 1000; await f.start('write', 'Write', 'agent');
    f.time.now += 1000; await f.result('write', 'agent');
    f.time.now += 1000;
    const cancelled = f.timing.finish('synthetic');
    expect(cancelled).toMatchObject({ durationMs: 480000, phases: { nativeSubagentMs: 480000, toolMs: 0 } });
    expect(f.snapshot()).toBeUndefined();
    expect(f.events.filter(e => e.kind === 'tool_result' && e.name === 'Agent')).toEqual([]);
  });

  it('joins only observed IDs, retains stream parent identity on complete blocks, and ignores duplicate and replay activity', async () => {
    const f = fixture();
    await f.start('outer', 'Agent');
    f.time.now = 10;
    await f.parser.handleEvent({ type: 'stream_event', parent_tool_use_id: 'outer', event: {
      type: 'content_block_start', content_block: { type: 'tool_use', id: 'nested', name: 'Workflow' },
    } });
    expect(f.snapshot()?.nativeSubagent?.openParents).toBe(1);
    await f.start('nested', 'Workflow');
    expect(f.events.at(-1)).toMatchObject({ claudeObservation: { id: 'nested', parentId: 'outer' } });
    f.time.now = 20; await f.start('read', 'Read', 'nested');
    f.time.now = 30; await f.result('read', 'nested');
    f.time.now = 40; await f.start('read', 'Read', 'nested'); // duplicate full block
    await f.result('read', 'nested');
    await f.start('replay', 'Read', 'nested', true);
    await f.result('nested', 'outer', true);
    await f.start('unrelated', 'Read'); await f.result('unrelated');
    await f.start('unknown', 'Read', 'not-observed'); await f.result('unknown', 'not-observed');
    expect(f.snapshot()?.nativeSubagent).toMatchObject({ openParents: 2, lastChildAction: { label: 'Read', observedAt: new Date(30).toISOString() } });
    expect(JSON.stringify(f.snapshot()?.nativeSubagent)).not.toContain('synthetic-private');
    f.time.now = 50; await f.result('nested', 'outer');
    expect(f.snapshot()?.nativeSubagent).toMatchObject({ openParents: 1, lastChildAction: { label: 'Workflow', observedAt: new Date(50).toISOString() } });
    f.time.now = 60; await f.result('outer');
    expect(f.snapshot()).toMatchObject({ openTools: 0, phase: 'provider-wait' });
    expect(f.snapshot()).not.toHaveProperty('nativeSubagent');
    f.time.now = 70; expect(f.timing.finish('synthetic')?.phases).toMatchObject({ nativeSubagentMs: 60, toolMs: 0, providerWaitMs: 10 });
  });

  it('rejects old queued observations after a new turn epoch', async () => {
    const f = fixture();
    const old = f.parser.turnRun;
    f.parser.turnRun = {};
    await f.parser.handleEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old', name: 'Agent', input: {} }] } }, old);
    expect(f.events.at(-1)).toMatchObject({ claudeObservation: null });
    expect(f.snapshot()).not.toHaveProperty('nativeSubagent');
    const oldLaunch = {};
    f.parser.proc = {};
    await f.parser.handleEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'stale-launch', name: 'Agent', input: {} }] } }, f.parser.turnRun, oldLaunch);
    expect(f.events.at(-1)).toMatchObject({ claudeObservation: null });
    expect(f.snapshot()).not.toHaveProperty('nativeSubagent');
    await f.start('new', 'Agent');
    expect(f.snapshot()?.nativeSubagent?.openParents).toBe(1);
  });

  it('uses an explicitly attributed result even when its start lacked attribution, but not conflicting parents', async () => {
    const f = fixture();
    await f.start('p', 'Agent'); await f.start('other-parent', 'Workflow');
    f.time.now = 10; await f.start('r', 'Read');
    expect(f.snapshot()?.nativeSubagent).not.toHaveProperty('lastChildAction');
    f.time.now = 20; await f.result('r', 'p');
    expect(f.snapshot()?.nativeSubagent?.lastChildAction).toEqual({ label: 'Read', observedAt: new Date(20).toISOString() });
    f.time.now = 30; await f.start('w', 'Write', 'p');
    f.time.now = 40; await f.result('w', 'other-parent');
    expect(f.snapshot()?.nativeSubagent?.lastChildAction).toEqual({ label: 'Write', observedAt: new Date(30).toISOString() });
  });
});

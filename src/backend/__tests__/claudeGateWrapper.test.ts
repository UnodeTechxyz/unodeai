import { expect, it } from 'vitest';
import { claudeToolGateWrapperSource } from '../claudeGateWrapper';

it('sets separate transport windows for tool checks and startup', () => {
  const wrapper = (event: 'PreToolUse' | 'SessionStart') =>
    claudeToolGateWrapperSource('node', 'gate.cjs', 'http://127.0.0.1:1234/gate', 'fixture', 'win32', event);
  expect(wrapper('PreToolUse')).toContain('UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS=10000');
  expect(wrapper('SessionStart')).toContain('UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS=3000');
});

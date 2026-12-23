const terminalLabels = {
  unobserved: 'unobserved',
  'before-ack': 'acknowledgment',
  'awaiting-reply': 'reply to Claude',
  'closed-before-ack': 'connection closed before acknowledgment',
  'closed-awaiting-reply': 'connection closed before reply',
  'closed-after-write': 'connection closed after reply write',
  'reply-written': 'reply to Claude',
} as const;

export interface ClaudeToolCheck {
  correlation: string;
  toolClass: 'native' | 'hosted' | 'external';
  ingressMs?: number;
  bodyReadyMs?: number;
  ackMs?: number;
  heartbeatSlipMs?: number;
  terminalMs?: number;
  terminal: keyof typeof terminalLabels;
  hookStage?: string;
  hookElapsedMs?: number;
}

const stages = /^(stdin-late|input-too-large|input-invalid|credentials-missing|endpoint-invalid|connection-failed|gate-status|gate-silent|heartbeat-lost|response-too-large|response-invalid|gate-ended|internal)$/;

export function parseClaudeToolCheck(value: unknown): ClaudeToolCheck | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const check = value as ClaudeToolCheck;
  const { correlation, toolClass, terminal, hookStage } = check;
  if (typeof correlation !== 'string' || !/^[a-f0-9]{12}$/.test(correlation)
    || (toolClass !== 'native' && toolClass !== 'hosted' && toolClass !== 'external')
    || typeof terminal !== 'string' || !Object.hasOwn(terminalLabels, terminal)) return undefined;
  const bounded = (ms: unknown) => typeof ms === 'number' && Number.isFinite(ms)
    ? Math.round(Math.max(0, Math.min(86_400_000, ms))) : undefined;
  return {
    correlation, toolClass, terminal, ingressMs: bounded(check.ingressMs), bodyReadyMs: bounded(check.bodyReadyMs),
    ackMs: bounded(check.ackMs), heartbeatSlipMs: bounded(check.heartbeatSlipMs), terminalMs: bounded(check.terminalMs),
    ...(typeof hookStage === 'string' && stages.test(hookStage) ? { hookStage, hookElapsedMs: bounded(check.hookElapsedMs) } : {}),
  };
}

export function formatClaudeToolCheck(check: ClaudeToolCheck): string {
  const seconds = (ms?: number) => ms === undefined ? 'unobserved' : `${(ms / 1000).toFixed(1)} s`;
  const terminal = check.terminal === 'reply-written' || check.terminal === 'closed-after-write'
    ? 'Reply written by UnodeAi' : 'Last host stage';
  const host = `Check received ${seconds(check.ingressMs)} · Body ready ${seconds(check.bodyReadyMs)} · Acknowledgment written ${seconds(check.ackMs)}`;
  const reply = `${terminal} ${seconds(check.terminalMs)} · Waited at ${terminalLabels[check.terminal]} · Longest heartbeat delay ${seconds(check.heartbeatSlipMs)}`;
  const hook = check.hookStage ? ` · Claude check reported ${check.hookStage} after ${seconds(check.hookElapsedMs)}` : '';
  return `${host}\n${reply}${hook}`;
}

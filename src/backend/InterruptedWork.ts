import { redactDiagnosticText } from '../security/diagnosticRedaction';
import type { Message } from '../types';

const interruptionsDeliveredInTool = new WeakSet<Message>();

/** The blocking tool owns this exact interruption receipt. */
export function markInterruptionDeliveredInTool(receipt: Message<'system.error'>): void {
  interruptionsDeliveredInTool.add(receipt);
}

export function interruptionDeliveredInTool(receipt: Message | undefined): boolean {
  return !!receipt && interruptionsDeliveredInTool.has(receipt);
}

export function boundedTaskEndReason(reason: string): string {
  return redactDiagnosticText(reason.trim()).slice(0, 300);
}

export const CHECK_INTERRUPTED_TASK_EFFECTS = 'The task may still have had effects. Check what ran before repeating the work.';

/** A worker turn's terminal observation and the file changes the host could attribute to it. */
export interface InterruptedWork {
  execution: 'observed-end' | 'unconfirmed';
  changedFiles: string[];
}

export function parseInterruptedWork(raw: unknown): InterruptedWork | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { execution, changedFiles } = raw as Partial<InterruptedWork>;
  if ((execution !== 'observed-end' && execution !== 'unconfirmed') || !Array.isArray(changedFiles)) return undefined;
  return { execution, changedFiles: [...new Set(changedFiles.filter(file =>
    typeof file === 'string' && file.length > 0 && !file.includes('\0')))] };
}

export function describeInterruptedWork(work: InterruptedWork | undefined): string[] {
  return [
    work?.execution === 'observed-end' ? 'Task ended without a result.' : 'Task execution is unconfirmed.',
    ...(work?.changedFiles.length
      ? ['Recorded file changes (coverage may be incomplete):', ...work.changedFiles.map(file => JSON.stringify(file))]
      : ['No changes were recorded. The task may still have changed files.']),
  ];
}

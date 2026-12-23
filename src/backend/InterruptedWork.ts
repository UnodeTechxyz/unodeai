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

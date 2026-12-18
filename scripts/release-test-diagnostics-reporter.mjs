import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const diagnosticsPath = (reportPath) => `${reportPath}.diagnostics.json`;

export function releaseTestReporterArgs(reportPath) {
  return ['--reporter=json', `--reporter=${fileURLToPath(import.meta.url)}`, `--outputFile=${reportPath}`];
}

function truncate(value, limit) {
  const text = typeof value === 'string' ? value : '';
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function pendingState(task) {
  // Use the same raw result/mode precedence as Vitest 4.1's JSON reporter. In particular a
  // collected test with no result yet can have mode "run", not an explicit pending result.
  const state = task.result?.state || task.mode || 'pending';
  return state === 'only' ? 'pending' : ['queued', 'run', 'pending'].includes(state) ? state : undefined;
}

export default class ReleaseTestDiagnosticsReporter {
  onInit(ctx) {
    this.config = ctx.config;
  }

  onTestRunEnd(testModules, unhandledErrors, reason) {
    // Diagnostic only: neither state nor exit status is modified, and a sidecar write failure
    // must not turn an otherwise successful run into a failed one. The parent notes absence.
    try {
      const outputFile = typeof this.config.outputFile === 'string' ? this.config.outputFile : this.config.outputFile?.json;
      if (!outputFile) return;
      const pendingModules = [];
      const pendingTests = [];
      for (const module of testModules) {
        const state = pendingState(module.task);
        if (state) pendingModules.push({ id: module.id, moduleId: module.moduleId, state });
        const visit = (tasks, ancestors) => {
          for (const task of tasks) {
            const names = [...ancestors, task.name];
            if (task.type === 'test') {
              const state = pendingState(task);
              if (state) pendingTests.push({ id: task.id, moduleId: module.moduleId, name: names.join(' > '), state });
            } else {
              visit(task.tasks ?? [], names);
            }
          }
        };
        visit(module.task.tasks ?? [], []);
      }
      const diagnostics = {
        reason,
        unhandledErrors: unhandledErrors.map((error) => ({
          name: truncate(error?.name ?? 'UnknownError', 256),
          message: truncate(error?.message ?? (typeof error === 'string' ? error : ''), 2048),
          stack: truncate(error?.stack, 8192),
        })),
        pendingModules,
        pendingTests,
      };
      writeFileSync(diagnosticsPath(resolve(this.config.root, outputFile)), `${JSON.stringify(diagnostics, null, 2)}\n`, 'utf8');
    } catch {
      // Do not emit into Vitest's stdout/stderr: those streams are classifier inputs.
    }
  }
}

// Render in the parent, not in the Vitest child. Arbitrary error text could otherwise match
// the existing classifier's worker-error patterns and change its verdict.
export function formatDiagnosticsSummary(diagnostics) {
  if (!diagnostics || ![diagnostics.unhandledErrors, diagnostics.pendingModules, diagnostics.pendingTests].every(Array.isArray)) {
    return 'Release test diagnostics unavailable (no readable run-end sidecar).';
  }
  const { reason, unhandledErrors, pendingModules, pendingTests } = diagnostics;
  if (!unhandledErrors.length && !pendingModules.length && !pendingTests.length) return '';
  const short = (value) => JSON.stringify(truncate(value, 240));
  return [
    `Release test diagnostics: reason=${reason}; ${unhandledErrors.length} unhandled errors, ${pendingModules.length} pending modules, ${pendingTests.length} pending tests.`,
    ...pendingModules.slice(0, 3).map((module) => `  Module ${short(module?.moduleId)} (${module?.state})`),
    ...pendingTests.slice(0, 3).map((test) => `  Test ${short(test?.name)} in ${short(test?.moduleId)} (${test?.state})`),
    ...unhandledErrors.slice(0, 3).map((error) => `  ${short(error?.name)}: ${short(error?.message)}`),
  ].join('\n');
}

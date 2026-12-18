import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import type { RunRecord, RunSummary } from '../../observability/RunLedger';
import {
  acceptanceRunPickerDescription,
  markdownRunExportPickerLabel,
  portableRunExportPickerLabel,
  runAcceptanceEvidence,
  runCloseoutPresentation,
  runEvidenceExportConfirmation,
} from '../runCloseoutPresentation';

function run(closeoutCompletionState: 'complete' | 'partial'): RunRecord {
  return {
    schemaVersion: 7,
    id: 'run-1',
    coordinatorId: 'pm',
    correlationIds: ['root-1'],
    status: 'closed',
    startedAt: '2026-08-31T00:00:00.000Z',
    endedAt: '2026-08-31T00:01:00.000Z',
    closeoutCompletionState,
    delegations: [],
    refusedDispatches: [],
    permissions: [],
    contextReceipts: [],
    activity: [],
    droppedActivityItems: 0,
  };
}

function summary(closeoutCompletionState: 'complete' | 'partial'): RunSummary {
  const value = run(closeoutCompletionState);
  return {
    id: value.id,
    coordinatorId: value.coordinatorId,
    status: value.status,
    startedAt: value.startedAt,
    closeoutCompletionState,
  };
}

describe('run closeout presentation', () => {
  it('keeps partial distinct from both open and complete', () => {
    expect(runCloseoutPresentation({ status: 'open' })).toEqual({ icon: '$(clock)', label: 'In progress' });
    expect(runCloseoutPresentation(run('complete'))).toEqual({ icon: '$(check)', label: 'Finished' });
    expect(runCloseoutPresentation(run('partial'))).toEqual({ icon: '$(warning)', label: 'Ended with work remaining' });
  });

  it('shows partial in the human acceptance evidence', () => {
    const rendered = runAcceptanceEvidence(run('partial'));
    expect(rendered).toContain('Ended with work remaining.');
    expect(rendered).not.toContain('Finished');
  });

  it('shows partial in the acceptance picker description', () => {
    const rendered = acceptanceRunPickerDescription(summary('partial'));
    expect(rendered).toContain('Ended with work remaining');
    expect(rendered).not.toContain('Finished');
  });

  it('does not give a partial Markdown export a complete icon or label', () => {
    const rendered = markdownRunExportPickerLabel(summary('partial'), 'PM');
    expect(rendered).toBe('$(warning) PM - Ended with work remaining');
    expect(rendered).not.toContain('$(check)');
    expect(rendered).not.toContain('complete');
  });

  it('does not give a partial portable export a complete icon or label', () => {
    const rendered = portableRunExportPickerLabel(summary('partial'), 'PM');
    expect(rendered).toBe('$(warning) PM - Ended with work remaining');
    expect(rendered).not.toContain('$(check)');
    expect(rendered).not.toContain('complete');
  });

  it('uses a partial-specific Markdown export confirmation', () => {
    expect(runEvidenceExportConfirmation(run('partial'))).toBe('Exported the report for a run with work remaining.');
    expect(runEvidenceExportConfirmation(run('complete'))).toBe('Exported the finished run’s report.');
  });

  it('keeps every high-consequence extension surface wired to its explicit projection', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension.ts'), 'utf8');
    expect(source).toContain('description: acceptanceRunPickerDescription(candidate)');
    expect(source).toContain('runAcceptanceEvidence(run)');
    expect(source).toContain('label: markdownRunExportPickerLabel(run, resolveAgentName(run.coordinatorId))');
    expect(source).toContain('label: portableRunExportPickerLabel(run, resolveAgentName(run.coordinatorId))');
    // The presentation style is user-selectable in v0.9.80. Pin the projection and the shared result policy.
    expect(source).toContain("showResultNotice('information', runEvidenceExportConfirmation(run))");
  });
});

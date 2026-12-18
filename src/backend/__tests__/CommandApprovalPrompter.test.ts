import { beforeEach, describe, expect, it, vi } from 'vitest';

const showInformationMessage = vi.hoisted(() => vi.fn());
const showWarningMessage = vi.hoisted(() => vi.fn());

vi.mock('vscode', () => ({
  window: { showInformationMessage, showWarningMessage },
}));

import { confirmDangerousCommand, confirmFolderDelete, promptCommandApproval, showBlockedWarning } from '../CommandApprovalPrompter';
import { SAFE_COMMAND_PREFIXES } from '../CommandPolicy';

describe('single-use destructive command confirmation', () => {
  it.each([undefined, "Don't delete", 'Cancel', 'Delete folder'])('a folder is deleted only on Delete: %s', async answer => {
    showWarningMessage.mockReset().mockResolvedValue(answer);
    const foreignFiles = Array.from({ length: 12 }, (_, i) => `file-${i}.txt`);
    expect(await confirmFolderDelete({ path: 'drafts', foreignFiles, reason: '', operation: 'delete', before: '', after: '' }, 'folder', open => open())).toBe(answer === 'Delete folder');
    expect(showWarningMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Delete "drafts"'), { modal: true }, "Don't delete", 'Delete folder');
    const text = showWarningMessage.mock.calls[0][0]; expect(text).toContain('"file-9.txt"'); expect(text).not.toContain('"file-10.txt"'); expect(text).toContain('and 2 more');
    expect(text).toContain('UnodeAi saves no file versions for this deletion.');
  });
  it('Stop while the folder dialog is open cancels the affirmative answer', async () => {
    const stop = new AbortController(); showWarningMessage.mockImplementationOnce(async () => { stop.abort(); return 'Delete folder'; });
    expect(await confirmFolderDelete({ path: 'drafts', foreignFiles: ['a'], reason: '', operation: 'delete', before: '', after: '', signal: stop.signal }, 'folder', open => open())).toBe(false);
  });
  it('an unavailable approval window is not consent to delete', async () => {
    showWarningMessage.mockRejectedValueOnce(new Error('window gone'));
    expect(await confirmFolderDelete({ path: 'drafts', foreignFiles: ['a'], reason: '', operation: 'delete', before: '', after: '' }, 'folder', open => open())).toBe(false);
  });
  it.each([undefined, "Don't run", 'Cancel', 'Run it'])('runs only on the affirmative answer: %s', async (answer) => {
    showWarningMessage.mockResolvedValue(answer);
    await expect(confirmDangerousCommand('rm -rf output', 'C:/project', 'test', (open) => open()))
      .resolves.toBe(answer === 'Run it');
    expect(showWarningMessage).toHaveBeenLastCalledWith(
      expect.stringContaining('Run this potentially destructive command in C:/project?\nrm -rf output'),
      { modal: true }, "Don't run", 'Run it',
    );
  });
});

describe('promptCommandApproval', () => {
  beforeEach(() => showInformationMessage.mockReset());

  it('enables only the supplied project store and never needs a configuration writer', async () => {
    showInformationMessage.mockResolvedValue('Enable Command Execution');
    const projectApprovals = { enableExecution: vi.fn().mockResolvedValue(true) };

    await expect(promptCommandApproval('none', projectApprovals)).resolves.toBe(true);

    // One write holding the reviewed list once per persisted grammar, never an `any` grammar.
    expect(projectApprovals.enableExecution).toHaveBeenCalledTimes(1);
    const keys = projectApprovals.enableExecution.mock.calls[0][0] as Array<{ grammar: string; template: string }>;
    for (const grammar of ['cmd', 'powershell', 'posix']) {
      expect(keys.filter((key) => key.grammar === grammar).map((key) => key.template), grammar).toEqual([...SAFE_COMMAND_PREFIXES]);
    }
    expect(new Set(keys.map((key) => key.grammar))).toEqual(new Set(['cmd', 'powershell', 'posix']));
  });

  it('does nothing when user-level command policy is already enabled', async () => {
    const projectApprovals = { enableExecution: vi.fn() };
    await expect(promptCommandApproval('ask', projectApprovals)).resolves.toBe(false);
    expect(showInformationMessage).not.toHaveBeenCalled();
    expect(projectApprovals.enableExecution).not.toHaveBeenCalled();
  });
});
it.each(['unmanaged', 'managed', 'unverifiable', 'locked'] as const)('guided command enablement respects managed status (%s)', async kind => {
  const { installAdminPolicy } = await import('../../settings/AuthoritySettings');
  const { AdminPolicyLoader } = await import('../../settings/AdminPolicyLoader');
  const stop = await installAdminPolicy(new AdminPolicyLoader({ read: async () => kind === 'unmanaged' ? { kind: 'absent', verified: true }
    : kind === 'unverifiable' ? { kind: 'unverifiable', reason: 'synthetic fixture' }
      : { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'fixture', commands: kind === 'locked' ? { mode: 'none' } : { mode: 'allowlist', allowedCommands: ['echo fixture'] } })) } }), () => {});
  try {
    showInformationMessage.mockReset().mockResolvedValue('Enable Command Execution');
    const project = { enableExecution: vi.fn().mockResolvedValue(true) };
    expect(await promptCommandApproval('none', project)).toBe(kind !== 'locked');
    expect(project.enableExecution).toHaveBeenCalledTimes(kind === 'locked' ? 0 : 1);
    if (kind === 'locked') {
      expect(showInformationMessage).not.toHaveBeenCalled();
      showWarningMessage.mockReset().mockResolvedValue(undefined);
      showBlockedWarning();
      expect(showWarningMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Managed by your organization'), 'Review permissions');
    }
    else expect(showInformationMessage.mock.calls[0][0].includes('Managed by your organization')).toBe(kind === 'managed');
  } finally { stop(); }
});

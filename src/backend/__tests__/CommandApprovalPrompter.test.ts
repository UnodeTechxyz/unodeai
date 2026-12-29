import { resolve } from 'node:path';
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
    const cwd = resolve('project');
    await expect(confirmDangerousCommand('rm -rf output', 'Architect', cwd, 'test', open => open()))
      .resolves.toBe(answer === 'Run it');
    expect(showWarningMessage).toHaveBeenLastCalledWith(
      'Architect wants to run a potentially destructive command in ' + cwd + '.',
      { modal: true, detail: expect.stringContaining('only deletes authorized files') }, "Don't run", 'Run it', 'Show command',
    );
  });
  it('names the requesting teammate on each destructive command confirmation', async () => {
    showWarningMessage.mockReset().mockResolvedValueOnce('Run it').mockResolvedValueOnce("Don't run");
    expect(await confirmDangerousCommand('rm -rf output', 'Architect', undefined, 'first', open => open())).toBe(true);
    expect(await confirmDangerousCommand('rm -rf output', 'Reviewer', undefined, 'second', open => open(), 'Fixture note')).toBe(false);
    expect(showWarningMessage, 'first modal identifies Architect').toHaveBeenNthCalledWith(1,
      expect.stringContaining('Architect wants to run'), { modal: true, detail: expect.any(String) }, "Don't run", 'Run it', 'Show command');
    expect(showWarningMessage).toHaveBeenNthCalledWith(2,
      expect.stringContaining('Reviewer wants to run'), { modal: true, detail: expect.stringContaining('Fixture note') }, "Don't run", 'Run it', 'Show command');
  });

  it.each([undefined, "Don't run", 'Run it'])('reveals the exact command and requires Run it after Show command: %s', async answer => {
    showWarningMessage.mockReset().mockResolvedValueOnce('Show command').mockResolvedValueOnce(answer);
    const wait = vi.fn((open: () => Promise<unknown>) => open());
    expect(await confirmDangerousCommand('rm -rf output', 'Architect', undefined, 'show', wait)).toBe(answer === 'Run it');
    expect(wait).toHaveBeenCalledTimes(2);
    const first = showWarningMessage.mock.calls[0];
    const second = showWarningMessage.mock.calls[1];
    expect(first[1].detail).not.toContain('rm -rf output');
    expect(second[0]).toBe(first[0]);
    expect(second[1].detail).toContain('rm -rf output');
  });

  it.each(['\n', '\r\n'])('keeps every delete warning line in both modals (%j)', async newline => {
    showWarningMessage.mockReset().mockResolvedValueOnce('Show command').mockResolvedValueOnce("Don't run");
    const command = 'rm -r ./draft';
    const title = 'Delete "draft"?';
    const reason = 'At least one target contains uncommitted work.';
    const warning = 'This command may delete more than this. Choose Show command to check.';
    const note = 'Fixture note';
    const detail = [reason + ' Requested by Architect.', warning, note].join('\n');
    const summary = [title, reason, warning].join(newline);
    await expect(confirmDangerousCommand(command, 'Architect', resolve('project'), 'delete', open => open(), note, undefined, summary))
      .resolves.toBe(false);
    expect(showWarningMessage).toHaveBeenNthCalledWith(1, title, { modal: true, detail }, "Don't run", 'Run it', 'Show command');
    expect(showWarningMessage).toHaveBeenNthCalledWith(2, title, { modal: true, detail: detail + '\n\n' + command }, "Don't run", 'Run it');
  });

  it('a withdrawn first modal ignores Show command while the separate retry can reveal it', async () => {
    let clickOriginal!: (answer: string) => void;
    let clickRetry!: (answer: string) => void;
    const original = new Promise<string>(resolve => { clickOriginal = resolve; });
    const retry = new Promise<string>(resolve => { clickRetry = resolve; });
    const stop = new AbortController();
    const decided = vi.fn();
    showWarningMessage.mockReset().mockReturnValueOnce(original).mockReturnValueOnce(retry)
      .mockResolvedValueOnce("Don't run");
    const command = "rm -rf /fixture/output\npython - <<'PY'\nprint('fixture')\nPY";
    const first = confirmDangerousCommand(command, 'Architect', undefined, 'first', open => open(), undefined, stop.signal, undefined, decided);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    stop.abort();
    const second = confirmDangerousCommand(command, 'Architect', undefined, 'retry', open => open());
    expect(showWarningMessage).toHaveBeenCalledTimes(2);

    clickOriginal('Show command');
    expect(await first).toBe(false);
    expect(decided).not.toHaveBeenCalled();
    expect(showWarningMessage).toHaveBeenCalledTimes(2);

    clickRetry('Show command');
    expect(await second).toBe(false);
    expect(showWarningMessage).toHaveBeenCalledTimes(3);
    expect(showWarningMessage.mock.calls[2][1].detail).toContain(command);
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

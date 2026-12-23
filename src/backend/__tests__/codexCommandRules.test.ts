import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { codexLiteralPrefix, matchesCodexCommand, proveCodexCommand } from '../codexCommandRules';
import { commandShellIdentity } from '../CommandShell';
import { CodexCommandApprovals } from '../../settings/CodexCommandApprovals';

it('requires a literal argv prefix at a complete token boundary', () => {
  expect(codexLiteralPrefix(['npm', 'run', 'test:unit'], ['npm', 'run', 'test:unit', '--', 'file'])).toBe(true);
  expect(codexLiteralPrefix(['npm', 'run', 'test:unit'], ['npm', 'run', 'test:unit-extra'])).toBe(false);
  expect(codexLiteralPrefix(['npm', 'run'], ['npm', 'RUN'])).toBe(false);
});

it('rebinds the physical effect for each command and preserves agent and conversation scope', async () => {
  const temporary = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'codex-rule-')));
  const cwd = path.join(temporary, 'workspace');
  const windows = process.platform === 'win32';
  const shell = commandShellIdentity(windows ? 'windows-powershell' : 'sh', 'native-provider-command');
  const windowsShell = path.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const prove = (operand: string, effect = 'Read') => {
    const cmdlet = effect === 'Write' ? 'Set-Content' : effect === 'Delete' ? 'Remove-Item' : 'Get-Item';
    const program = effect === 'Write' ? 'touch' : effect === 'Delete' ? 'rm' : 'stat';
    const inner = windows
      ? 'Microsoft.PowerShell.Management\\' + cmdlet + ' -LiteralPath FileSystem::' + operand + (effect === 'Write' ? ' -Value sample' : '')
      : '/usr/bin/' + program + ' -- ' + operand;
    const command = windows ? '"' + windowsShell + '" -NoProfile -Command ' + "'" + inner + "'"
      : "/bin/sh -c '" + inner + "'";
    return proveCodexCommand({ command, actionCommands: [inner], shell, cwd, readRoots: [cwd], writeRoots: [cwd], proposal: undefined });
  };
  try {
    mkdirSync(cwd);
    writeFileSync(path.join(cwd, 'first'), '');
    writeFileSync(path.join(cwd, 'second'), '');
    writeFileSync(path.join(temporary, 'outside'), '');
    const first = prove('first')!;
    const second = prove('second')!;
    expect(first.scope.effect).toBe('Read');
    expect(prove('new-file', 'Write')?.scope.effect).toBe('Write');
    expect(prove('second', 'Delete')?.scope.effect).toBe('Delete');
    expect(matchesCodexCommand(first.prefix!, prove('second', 'Delete')!, true)).toBe(false);
    expect(matchesCodexCommand(first.prefix!, second, true)).toBe(true);
    expect(prove(path.join(temporary, 'outside'))).toBeUndefined();
    expect(prove('first; extra')).toBeUndefined();
    mkdirSync(path.join(cwd, 'actual'));
    writeFileSync(path.join(cwd, 'actual', 'nested'), '');
    symlinkSync(path.join(cwd, 'actual'), path.join(cwd, 'alias'), windows ? 'junction' : 'dir');
    expect(prove(path.join('alias', 'nested'))).toBeUndefined();
    const state = new Map<string, unknown>();
    const storage = { get: <T>(key: string) => state.get(key) as T, update: async (key: string, value: unknown) => { state.set(key, value); } };
    const approvals = new CodexCommandApprovals(storage, () => cwd);
    const conversation = {};
    const current = vi.fn(() => true);
    expect(await approvals.remember('a', conversation, 'conversation', first.scope, approvals.revision, current)).toBe(true);
    expect(approvals.match('a', conversation, second)).toBeDefined();
    expect(approvals.match('b', conversation, second)).toBeUndefined();
    expect(approvals.match('a', {}, second)).toBeUndefined();
    approvals.clearConversation(conversation);
    expect(approvals.match('a', conversation, second)).toBeUndefined();
    expect(await approvals.remember('a', conversation, 'project', first.prefix!, approvals.revision, current)).toBe(true);
    const restarted = new CodexCommandApprovals(storage, () => cwd);
    const stored = restarted.match('a', {}, second)!;
    expect(stored.lifetime).toBe('project');
    const revision = restarted.revision;
    const removal = restarted.remove(stored.id);
    expect(restarted.match('a', {}, second)).toBeUndefined();
    expect(restarted.revision).toBeGreaterThan(revision);
    expect(await removal).toBe(true);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

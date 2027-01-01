import * as path from 'path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { CommandPolicy } from '../CommandPolicy';
import { AgentCommandPolicy } from '../AgentCommandPolicy';
import { commandShellIdentity } from '../CommandShell';
import { type CommandApprovalContext, detectOutsideRootPath, gateShellCommand, msysDrivePath, prepareDeleteReview, prepareTaskFolderDelete } from '../ShellCommandGate';
import { BASH_SHELL, CMD_SHELL, PWSH_SHELL, WINDOWS_POWERSHELL_SHELL } from './shellFixtures';
import * as taskTemporaryFolder from '../TaskTemporaryFolder';

const ROOT = process.platform === 'win32' ? 'C:\\work\\project' : '/work/project';

describe('task-owned shell deletes', () => {
  const approveProven = async (_command: string, context: CommandApprovalContext) => {
    const evidence = await context.prepareDeleteReview?.();
    return evidence?.kind === 'task-folder-delete' ? { allow: true, deleteEffectCurrent: evidence.current } : { allow: false };
  };
  async function ownFolderGate() {
    const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unode-task-join-')));
    const folder = taskTemporaryFolder.prepareTaskTemporaryFolder(project, 'join-task', [project])!;
    const relative = path.relative(project, folder.root).split(path.sep).join('/');
    const target = path.join(folder.root, 'draft');
    await fs.mkdir(target);
    const requestApproval = Object.assign(vi.fn(approveProven), {
      taskTemporaryFolder: () => folder, canVerifyTextWrite: () => true,
    });
    const options = { roots: project, cwd: project, source: 'model' as const, shell: BASH_SHELL,
      commandPolicy: new CommandPolicy('all'), ordinaryDeleteScope: { workspaceRoots: [project], writeRoots: [project] },
      requestApproval };
    return { options, relative, target };
  }

  it('checks a command that writes text and deletes inside the task folder', async () => {
    const { options, relative, target } = await ownFolderGate();
    const command = `cat > report.txt <<'END' && rm -rf ./${relative}/draft\nfile text\nEND`;
    const deadline = vi.fn(() => Date.now() + 10_000);
    const requestApproval = Object.assign(options.requestApproval, { reviewWindow: () => ({ deadline, current: () => true }) });
    expect(await prepareTaskFolderDelete(command, options.cwd, options.shell, options.ordinaryDeleteScope,
      undefined, options.commandPolicy, options.requestApproval.taskTemporaryFolder)).toBeUndefined();
    expect(await gateShellCommand({ ...options, command, requestApproval })).toMatchObject({ ok: false });
    expect(options.requestApproval).toHaveBeenCalledWith(command, expect.anything());
    expect(deadline).toHaveBeenCalledOnce();
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it('distinguishes an echo from a program that could change a relative delete target', async () => {
    const { options, relative } = await ownFolderGate();
    const prove = (prefix: string) => prepareTaskFolderDelete(`${prefix}; rm -rf ./${relative}/draft`, options.cwd, options.shell,
      options.ordinaryDeleteScope, undefined, options.commandPolicy, options.requestApproval.taskTemporaryFolder);
    expect(await prove('echo ready')).toMatchObject({ kind: 'task-folder-delete' });
    expect(await prove('npm test')).toMatchObject({ kind: 'unknown', programBeforeDelete: true });
    expect(await prove(`mkdir -p ./${relative}/other`)).toMatchObject({ kind: 'unknown', programBeforeDelete: true });
  });

  it('checks a task-folder delete on the same line as a PowerShell here-string terminator', async () => {
    const { options, relative } = await ownFolderGate();
    const command = `@'\n# Remove-Item fixture\n'@ > report.txt; Remove-Item -Recurse -LiteralPath ./${relative}/draft`;
    expect(await prepareTaskFolderDelete(command, options.cwd, PWSH_SHELL, options.ordinaryDeleteScope,
      undefined, options.commandPolicy, options.requestApproval.taskTemporaryFolder)).toBeUndefined();
  });

  it('starts a fresh task-folder check in the original review window after the target changes', async () => {
    const { options, relative, target } = await ownFolderGate();
    const moved = target + '-moved';
    const reviewWindow = vi.fn(() => ({ deadline: () => Date.now() + 10_000, current: () => true }));
    const requestApproval = Object.assign(options.requestApproval, { reviewWindow });
    requestApproval.mockImplementationOnce(async (command, context) => {
      const decision = await approveProven(command, context);
      expect(decision.allow).toBe(true);
      await fs.rename(target, moved);
      await fs.mkdir(target);
      return decision;
    });
    expect(await gateShellCommand({ ...options, requestApproval, command: `rm -rf ./${relative}/draft` }))
      .toMatchObject({ ok: true });
    expect(reviewWindow).toHaveBeenCalledOnce();
    expect(requestApproval).toHaveBeenCalledTimes(2);
  });

  it('expires a held task-folder proof when its task ends', async () => {
    const { options, relative } = await ownFolderGate();
    let current: ReturnType<typeof options.requestApproval.taskTemporaryFolder> | undefined = options.requestApproval.taskTemporaryFolder();
    const held = await prepareTaskFolderDelete(`rm -rf ./${relative}/draft`, options.cwd, options.shell,
      options.ordinaryDeleteScope, undefined, options.commandPolicy, () => current);
    expect(await held?.current()).toBe(true);
    current = undefined;
    expect(await held?.current()).toBe(false);
  });

  it('silently proves literal deletes within the current task and rechecks the held folder before start', async () => {
    const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unode-task-delete-')));
    const folder = taskTemporaryFolder.prepareTaskTemporaryFolder(project, 'current-task', [project])!;
    const other = taskTemporaryFolder.prepareTaskTemporaryFolder(project, 'different-task', [project])!;
    const relative = path.relative(project, folder.root).split(path.sep).join('/');
    await fs.mkdir(path.join(folder.root, 'test-repo', '.git'), { recursive: true });
    await fs.mkdir(path.join(folder.root, 'replaced'));
    await Promise.all(Array.from({ length: 40 }, (_, i) => fs.writeFile(path.join(folder.root, 'test-repo', `file-${i}`), 'test')));
    const requestApproval = Object.assign(vi.fn(approveProven), { taskTemporaryFolder: () => folder });
    const commandPolicy = new CommandPolicy('all');
    const options = { roots: project, cwd: project, source: 'model' as const, shell: BASH_SHELL, commandPolicy,
      ordinaryDeleteScope: { workspaceRoots: [project], writeRoots: [project] }, requestApproval };
    expect(await gateShellCommand({ ...options, command: `rm -rf ${relative}/test-repo` })).toMatchObject({ ok: true });
    expect(await gateShellCommand({ ...options, command: `cd ./${relative} && rm -rf test-repo` })).toMatchObject({ ok: true });
    expect(await gateShellCommand({ ...options, command: `Remove-Item -Recurse -LiteralPath ${relative}`, shell: PWSH_SHELL }))
      .toMatchObject({ ok: true });
    const held = await gateShellCommand({ ...options, command: `rm -rf ${relative}/replaced` });
    expect(held.ok).toBe(true);
    expect(requestApproval.mock.calls.every(([, context]) => context.ownTemporaryDeleteTargets)).toBe(true);
    await fs.rename(path.join(folder.root, 'replaced'), path.join(folder.root, 'previous'));
    await fs.symlink(other.root, path.join(folder.root, 'replaced'), process.platform === 'win32' ? 'junction' : 'dir');
    if (held.ok) expect(await held.revalidate?.()).toMatchObject({ reason: 'effect-changed' });
    expect(await gateShellCommand({ ...options, command: `rm -rf ${relative}/test-repo; npm test` })).toMatchObject({ ok: true });
    expect(requestApproval).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ ownTemporaryDeleteTargets: true }));
    expect(await gateShellCommand({ ...options, command: `rm -rf ${relative}/../${path.basename(other.root)}` })).toMatchObject({ ok: false });
    expect(await gateShellCommand({ ...options, command: `rm -rf ${relative}/test-repo`, commandPolicy: new CommandPolicy('ask') }))
      .toMatchObject({ ok: false });
  });
});

it('gives evidence for a missing directory in the project and beside it', async () => {
  const { realpath } = await import('node:fs/promises');
  const cwd = await realpath(process.cwd());
  const scope = { workspaceRoots: [cwd], writeRoots: [cwd] };
  await expect(prepareDeleteReview('rm -rf tmp/step12-missing-fixture', cwd, BASH_SHELL, scope)).resolves.toMatchObject({ kind: 'unknown' });
  await expect(prepareDeleteReview('rm -rf ../step12-outside-fixture', cwd, BASH_SHELL, scope)).resolves.toMatchObject({ kind: 'unknown' });
});

describe('gateShellCommand under the prepared shell (v0.9.96)', () => {
  it('gives cmd syntax guidance before an allowlist denial while explicit Off still wins without metadata or asking', async () => {
    let reads = 0; let asks = 0;
    const environment = Object.defineProperty({}, 'PATH', { enumerable: true, get: () => { reads++; return ''; } });
    const policy = new CommandPolicy('allowlist', ['npm test']);
    const options = { command: 'Copy-Item a b', cwd: process.cwd(), roots: process.cwd(), shell: commandShellIdentity('cmd', 'direct-fallback'),
      source: 'model' as const, environment, commandPolicy: policy, requestApproval: async () => { asks++; return { allow: true }; } };
    expect(await gateShellCommand(options)).toMatchObject({ ok: false, kind: 'shell-compatibility', message: expect.stringContaining('PowerShell cmdlet') });
    policy.reload('none', []);
    expect(await gateShellCommand(options)).toMatchObject({ ok: false, kind: 'policy' });
    expect(reads).toBe(0); expect(asks).toBe(0);
  });
  it.each(['allowlist', 'ask', 'all'] as const)('dangerous deletes need a fresh exact confirmation in %s', async (mode) => {
    const policy = new CommandPolicy(mode);
    const opts = { command: 'rm -rf output', roots: ROOT, cwd: ROOT, source: 'model' as const, shell: BASH_SHELL, commandPolicy: policy };
    const approve = vi.fn(async () => ({ allow: true }));
    await expect(gateShellCommand({ ...opts, requestApproval: approve })).resolves.toMatchObject({ ok: true, revalidate: expect.any(Function) });
    await expect(gateShellCommand({ ...opts, source: 'config', requestApproval: approve })).resolves.toMatchObject({ ok: true, revalidate: expect.any(Function) });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenLastCalledWith(opts.command, expect.objectContaining({ cwd: ROOT, dangerous: true, singleUse: true, forcePrompt: true }));
    await expect(gateShellCommand(opts)).resolves.toMatchObject({ ok: false, message: 'The user did not confirm this delete.' });
    await expect(gateShellCommand({ ...opts, requestApproval: async () => ({ allow: false }) })).resolves.toMatchObject({ ok: false });
  });
  it.each(['rm -rf .', 'echo hello'])('Disabled refuses %s without asking and emits exactly one visible line', async command => {
    const requestApproval = vi.fn(async () => ({ allow: true })); const onCommandDisabled = vi.fn();
    const result = await gateShellCommand({ command, roots: ROOT, cwd: ROOT, source: 'model', shell: BASH_SHELL,
      commandPolicy: new CommandPolicy('none'), requestApproval, onCommandDisabled });
    expect(result).toMatchObject({ ok: false, kind: 'policy' });
    expect(requestApproval).not.toHaveBeenCalled(); expect(onCommandDisabled).toHaveBeenCalledTimes(1);
    expect(onCommandDisabled.mock.calls[0][0]).toContain(command);
    expect(onCommandDisabled.mock.calls[0][0]).toContain('Team > Permissions > Commands');
    expect(onCommandDisabled.mock.calls[0][0]).toContain(JSON.stringify(ROOT));
  });
  it('keeps the dangerous flag through agent narrowing and refuses Stop after confirmation', async () => {
    const commandPolicy = new AgentCommandPolicy(new CommandPolicy('all'), { approvalMode: 'ask', allowedCommands: [] }, 'Ada');
    const command = 'rm -rf .';
    expect(commandPolicy.check(command, { shell: BASH_SHELL })).toMatchObject({ dangerous: true });
    const abort = new AbortController(); const requestApproval = vi.fn(async () => { abort.abort(); return { allow: true }; });
    expect(await gateShellCommand({ command, roots: ROOT, cwd: ROOT, source: 'model', shell: BASH_SHELL,
      commandPolicy, requestApproval, signal: abort.signal })).toMatchObject({ ok: false, kind: 'approval' });
    expect(requestApproval).toHaveBeenCalledWith(command, expect.objectContaining({ dangerous: true, singleUse: true, forcePrompt: true }));
  });
  it('refuses a cmdlet before any approval opens when cmd.exe runs it, and asks when PowerShell does', async () => {
    const requestApproval = vi.fn(async () => ({ allow: true }));
    const policy = new CommandPolicy('ask', []);
    const underCmd = await gateShellCommand({ command: 'Copy-Item a b', roots: ROOT, cwd: ROOT, source: 'model', shell: CMD_SHELL, commandPolicy: policy, requestApproval });
    expect(underCmd).toMatchObject({ ok: false, kind: 'shell-compatibility' });
    expect(underCmd.ok ? '' : underCmd.message).toMatch(/runs in cmd\.exe \(cmd grammar\).*copy or xcopy/);
    expect(requestApproval).not.toHaveBeenCalled();

    const underPowerShell = await gateShellCommand({ command: 'Copy-Item a b', roots: ROOT, cwd: ROOT, source: 'model', shell: WINDOWS_POWERSHELL_SHELL, commandPolicy: policy, requestApproval });
    expect(underPowerShell).toMatchObject({ ok: true, revalidate: expect.any(Function) });
    expect(requestApproval).toHaveBeenCalledWith('Copy-Item a b', expect.objectContaining({ shell: WINDOWS_POWERSHELL_SHELL }));
  });

  it('refuses && in Windows PowerShell before approval, and lets pwsh ask for it', async () => {
    const requestApproval = vi.fn(async () => ({ allow: true }));
    const policy = new CommandPolicy('ask', []);
    const legacy = await gateShellCommand({ command: 'npm test && npm run lint', roots: ROOT, cwd: ROOT, source: 'model', shell: WINDOWS_POWERSHELL_SHELL, commandPolicy: policy, requestApproval });
    expect(legacy).toMatchObject({ ok: false, kind: 'shell-compatibility' });
    expect(legacy.ok ? '' : legacy.message).toMatch(/Use ";" to run the commands one after another, or make two calls/);
    expect(requestApproval).not.toHaveBeenCalled();
    await expect(gateShellCommand({ command: 'npm test && npm run lint', roots: ROOT, cwd: ROOT, source: 'model', shell: PWSH_SHELL, commandPolicy: policy, requestApproval }))
      .resolves.toMatchObject({ ok: true, revalidate: expect.any(Function) });
  });

  it('keeps a catastrophic denial dominant over compatibility guidance', async () => {
    const result = await gateShellCommand({
      command: 'Remove-Item -Recurse .git', roots: ROOT, cwd: ROOT, source: 'model', shell: CMD_SHELL,
      commandPolicy: new CommandPolicy('all', []), requestApproval: vi.fn(),
    });
    expect(result).toMatchObject({ ok: false, kind: 'approval', message: 'The user did not confirm this delete.' });
  });

  it('hands the approval its shell, the preparation notice and the lifecycle signal', async () => {
    const seen: CommandApprovalContext[] = [];
    const signal = new AbortController().signal;
    await gateShellCommand({
      command: 'npm run deploy', roots: ROOT, cwd: ROOT, source: 'model', shell: CMD_SHELL,
      notice: 'The selected terminal profile could not prove shell integration and cwd. This invocation will use the declared direct fallback: cmd.exe.',
      signal,
      commandPolicy: new CommandPolicy('ask', []),
      requestApproval: async (_command, context) => { seen.push(context); return { allow: true }; },
    });
    expect(seen).toEqual([{
      shell: CMD_SHELL,
      cwd: ROOT,
      askMode: true,
      reviewScope: { writeRoots: [ROOT], sandbox: 'No filesystem sandbox' },
      warning: 'The selected terminal profile could not prove shell integration and cwd. This invocation will use the declared direct fallback: cmd.exe.',
      signal,
      stageApproval: expect.any(Function),
    }]);
  });

  it('reports a prompt the host withdrew as not run, never as a refusal by the user', async () => {
    for (const source of ['model', 'config'] as const) {
      const result = await gateShellCommand({
        command: 'npm run deploy', roots: ROOT, cwd: ROOT, source, shell: BASH_SHELL,
        commandPolicy: new CommandPolicy('ask', []),
        requestApproval: async () => ({ allow: false, withdrawn: true }),
      });
      expect(result).toMatchObject({ ok: false, kind: 'approval' });
      expect(result.ok ? '' : result.message, source).toBe('Command not run: its approval was withdrawn because the agent was stopped, restarted or removed.');
      expect(result.ok ? '' : result.message).not.toMatch(/user/);
    }
  });
});

describe('detectOutsideRootPath with a shell identity (v0.9.96)', () => {
  const gitBash = commandShellIdentity('bash', 'terminal-probe', { label: 'Git Bash' });
  const windows = { platform: 'win32' as const, pathApi: path.win32 };

  it('maps only the MSYS drive form /c/... for an identified bash on a Windows host', () => {
    expect(msysDrivePath('/c/Users/me/secret.txt')).toBe('C:\\Users\\me\\secret.txt');
    expect(msysDrivePath('/d')).toBe('D:\\');
    expect(msysDrivePath('/mnt/c/Users')).toBeUndefined();
    expect(msysDrivePath('/dev/null')).toBeUndefined();

    expect(detectOutsideRootPath('cat /c/Users/me/secret.txt', 'C:\\work\\project', { shell: gitBash, ...windows }))
      .toBe('C:\\Users\\me\\secret.txt');
    expect(detectOutsideRootPath('cat /c/work/project/src/a.ts', 'C:\\work\\project', { shell: gitBash, ...windows }))
      .toBeUndefined();
  });

  it('does not guess WSL paths, shell expansions, or a drive form under another shell', () => {
    // Without the mapping, /c/work/project/... is not the project folder; it stays an outside path. (The drive a
    // rooted path resolves to depends on the host's current directory, so only the path part is pinned.)
    expect(detectOutsideRootPath('cat /c/work/project/a.ts', 'C:\\work\\project', { shell: CMD_SHELL, ...windows }))
      .toMatch(/\\c\\work\\project\\a\.ts$/);
    const wsl = commandShellIdentity('wsl', 'terminal-probe');
    expect(detectOutsideRootPath('cat /mnt/c/work/project/a.ts', 'C:\\work\\project', { shell: wsl, ...windows }))
      .toMatch(/\\mnt\\c\\work\\project\\a\.ts$/);
    // On a non-Windows host the identified bash keeps the plain POSIX reading.
    expect(detectOutsideRootPath('cat /c/x/y', '/work/project', { shell: gitBash, platform: 'linux', pathApi: path.posix }))
      .toBe('/c/x/y');
    // Expansions are not paths the detector can read; it never invents one.
    for (const command of ['cat ~/secret', 'cat $HOME/secret', 'type %USERPROFILE%\\secret', 'Get-Content $env:USERPROFILE\\secret']) {
      expect(detectOutsideRootPath(command, 'C:\\work\\project', { shell: gitBash, ...windows }), command).toBeUndefined();
    }
  });
});

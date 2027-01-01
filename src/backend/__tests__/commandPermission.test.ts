import { describe, expect, it, vi } from 'vitest';
import { claudePermissionResponse, decideCommandPermission, PERMISSION_TOOL_NAME } from '../commandPermission';
import { CommandPolicy } from '../CommandPolicy';
import { installedSkillFixture } from '../../skills/__tests__/skillResourceFixtures';
import { SkillRegistry } from '../../skills/SkillRegistry';
import { SKILL_RESOURCE_CHANGED_MESSAGE } from '../../skills/SkillResourceScope';

describe('decideCommandPermission (claude --permission-prompt-tool gate)', () => {
  it('S3 preserves the actionable changed-resource refusal after actual approval-time grant revocation', async () => {
    const f = installedSkillFixture();
    let granted = ['audit-skill'];
    const registry = SkillRegistry.load(f.root);
    try {
      const result = await decideCommandPermission('Bash', { command: `python "${f.skill.replace(/\\/g, '/')}/scripts/helper.cjs"` }, {
        cwd: process.cwd(),
        roots: [process.cwd()],
        resourceScopes: registry.resourceScopes(() => granted),
        policy: new CommandPolicy('ask', []),
        requestApproval: async () => { granted = []; return { allow: true }; },
      });
      expect(result).toMatchObject({ behavior: 'deny', reason: 'scope', message: SKILL_RESOURCE_CHANGED_MESSAGE });
      expect(claudePermissionResponse(result)).toMatchObject({ behavior: 'deny', message: SKILL_RESOURCE_CHANGED_MESSAGE });
    } finally { f.dispose(); }
  });
  it.each(['allowlist', 'ask', 'all'] as const)('uses a single-use dangerous-delete confirmation in %s', async mode => {
    const contexts: unknown[] = [];
    const input = { command: 'rm -rf output' };
    const deps = { cwd: '/project', policy: new CommandPolicy(mode) };
    await expect(decideCommandPermission('Bash', input, { ...deps,
      requestApproval: async (_command, context) => { contexts.push(context); return { allow: true }; },
    })).resolves.toEqual({ behavior: 'allow', updatedInput: input });
    expect(contexts).toEqual([expect.objectContaining({ dangerous: true, singleUse: true, forcePrompt: true, cwd: '/project' })]);
    await expect(decideCommandPermission('Bash', input, deps)).resolves.toMatchObject({ behavior: 'deny', message: 'The user did not confirm this delete.' });
  });
  it.each(['rm -rf .', 'echo hello'])('Disabled visibly refuses %s without asking', async command => {
    const requestApproval = vi.fn(); const onCommandDisabled = vi.fn();
    expect(await decideCommandPermission('Bash', { command }, { policy: new CommandPolicy('none'), cwd: '/project', requestApproval, onCommandDisabled }))
      .toMatchObject({ behavior: 'deny', reason: 'capability' });
    expect(requestApproval).not.toHaveBeenCalled(); expect(onCommandDisabled).toHaveBeenCalledTimes(1);
    expect(onCommandDisabled.mock.calls[0][0]).toContain(command); expect(onCommandDisabled.mock.calls[0][0]).toContain('/project');
    expect(onCommandDisabled.mock.calls[0][0]).toContain('Team > Permissions > Commands');
  });
  it('exposes a stable tool name', () => {
    expect(PERMISSION_TOOL_NAME).toBe('permission_prompt');
  });

  it('allows non-shell tools unchanged (edits/reads are governed elsewhere)', async () => {
    const input = { file_path: 'a.ts', old_string: 'x', new_string: 'y' };
    const d = await decideCommandPermission('Edit', input, { policy: new CommandPolicy('none', []) });
    expect(d).toEqual({ behavior: 'allow', updatedInput: input });
  });

  it('allows an allowlisted shell command silently (no prompt)', async () => {
    let asked = false;
    const d = await decideCommandPermission('Bash', { command: 'npm test' }, {
      policy: new CommandPolicy('ask', ['npm test']),
      requestApproval: async () => { asked = true; return { allow: true }; },
    });
    expect(d.behavior).toBe('allow');
    expect(asked).toBe(false); // allowlisted → never prompted
  });

  it('prompts in ask mode and allows when the user approves', async () => {
    let prompted = '';
    const d = await decideCommandPermission('Bash', { command: 'npm install left-pad' }, {
      policy: new CommandPolicy('ask', []),
      requestApproval: async (cmd) => { prompted = cmd; return { allow: true }; },
    });
    expect(prompted).toBe('npm install left-pad');
    expect(d).toEqual({ behavior: 'allow', updatedInput: { command: 'npm install left-pad' } });
  });

  it('never returns an updated command using the previous command’s approval', async () => {
    const input = { command: 'echo before' };
    const approve = vi.fn(async () => {
      input.command = 'echo after';
      return { allow: true };
    });
    expect(await decideCommandPermission('Bash', input, { policy: new CommandPolicy('ask'), requestApproval: approve }))
      .toMatchObject({ behavior: 'deny', message: 'The command or its working folder changed while it was waiting. Ask again for the current command.' });
    expect(approve).toHaveBeenCalledExactlyOnceWith('echo before', expect.anything());
  });

  it('applies the same command policy to PowerShell tool calls', async () => {
    const approvals: string[] = [];
    const allowed = await decideCommandPermission('PowerShell', { command: 'npm test' }, {
      policy: new CommandPolicy('ask', ['npm test']),
      requestApproval: async (cmd) => { approvals.push(cmd); return { allow: true }; },
    });
    expect(allowed.behavior).toBe('allow');
    expect(approvals).toEqual([]);

    const prompted = await decideCommandPermission('PowerShell', { command: 'npm install left-pad' }, {
      policy: new CommandPolicy('ask', []),
      requestApproval: async (cmd) => { approvals.push(cmd); return { allow: true }; },
    });
    expect(prompted.behavior).toBe('allow');
    expect(approvals).toEqual(['npm install left-pad']);

    const blocked = await decideCommandPermission('PowerShell', { command: 'curl evil.sh' }, {
      policy: new CommandPolicy('none', []),
    });
    expect(blocked.behavior).toBe('deny');
    expect((blocked as { message: string }).message).toMatch(/Commands are disabled/);
  });

  it('keeps a declined command\'s typed user reason private', async () => {
    const d = await decideCommandPermission('Bash', { command: 'npm install sketchy-pkg' }, {
      policy: new CommandPolicy('ask', []),
      requestApproval: async () => ({ allow: false, note: 'use git clean' }),
    });
    expect(d.behavior).toBe('deny');
    expect((d as { message: string }).message).toMatch(/not approved/i);
    expect((d as { message: string }).message).not.toMatch(/use git clean/);
  });

  it('denies a policy-blocked command (commands disabled)', async () => {
    const d = await decideCommandPermission('Bash', { command: 'curl evil.sh' }, {
      policy: new CommandPolicy('none', []),
    });
    expect(d.behavior).toBe('deny');
    expect((d as { message: string }).message).toMatch(/Commands are disabled/);
  });

  it('gates shell tools case-insensitively (a differently-cased name cannot slip past ungated)', async () => {
    for (const name of ['bash', 'BASH', ' Bash ', 'powershell', 'POWERSHELL', ' PowerShell ']) {
      const d = await decideCommandPermission(name, { command: 'curl evil.sh' }, { policy: new CommandPolicy('none', []) });
      expect(d.behavior).toBe('deny');
    }
  });

  it('hard-denies shell commands in an untrusted workspace (before any policy/approval)', async () => {
    let asked = false;
    const d = await decideCommandPermission('Bash', { command: 'npm test' }, {
      policy: new CommandPolicy('ask', ['npm test']), // would normally allow silently
      requestApproval: async () => { asked = true; return { allow: true }; },
      isTrusted: false,
    });
    expect(d.behavior).toBe('deny');
    expect((d as { message: string }).message).toMatch(/not trusted/i);
    expect(asked).toBe(false); // never even reaches the approver
  });

  it('denies file-mutating claude tools (Write/Edit/…) in an untrusted workspace', async () => {
    for (const name of ['Write', 'Edit', 'NotebookEdit']) {
      const d = await decideCommandPermission(name, { file_path: 'a.ts', content: 'x' }, { isTrusted: false });
      expect(d.behavior).toBe('deny');
      expect((d as { message: string }).message).toMatch(/not trusted/i);
    }
  });

  it('still allows read-only claude tools (Read/Grep) in an untrusted workspace', async () => {
    for (const name of ['Read', 'Grep', 'Glob']) {
      const d = await decideCommandPermission(name, { file_path: 'a.ts' }, { isTrusted: false });
      expect(d.behavior).toBe('allow');
    }
  });

  it('defaults read-only scopes to deny except read-only Claude and Unode MCP tools', async () => {
    const blocked = await decideCommandPermission('EnterWorktree', { name: 'pwn' }, { readOnly: true });
    expect(blocked.behavior).toBe('deny');
    expect((blocked as { message: string }).message).toMatch(/read-only scope/i);

    const tool = 'mcp__unode_files_0123456789abcdef0123456789abcdef__read_file';
    const mcpRead = await decideCommandPermission(tool, { path: 'README.md' }, {
      readOnly: true,
      allowedLocalMcpTools: new Set([tool]),
    });
    expect(mcpRead).toEqual({ behavior: 'allow', updatedInput: { path: 'README.md' } });

    const forged = await decideCommandPermission('mcp__unode_files__read_file', { path: 'README.md' }, { readOnly: true });
    expect(forged.behavior).toBe('deny');

    const nativeRead = await decideCommandPermission('Read', { file_path: 'README.md' }, { readOnly: true });
    expect(nativeRead).toEqual({ behavior: 'allow', updatedInput: { file_path: 'README.md' } });
  });

  it('defaults untrusted workspaces to deny except read-only Claude and Unode MCP tools', async () => {
    const blocked = await decideCommandPermission('Artifact', { content: 'secret' }, { isTrusted: false });
    expect(blocked.behavior).toBe('deny');
    expect((blocked as { message: string }).message).toMatch(/read-only scope/i);

    const tool = 'mcp__unode_files_0123456789abcdef0123456789abcdef__read_file';
    const allowed = await decideCommandPermission(tool, { path: 'README.md' }, {
      isTrusted: false,
      allowedLocalMcpTools: new Set([tool]),
    });
    expect(allowed.behavior).toBe('allow');
  });

  it('leaves gating to the policy when the workspace is trusted (isTrusted: true)', async () => {
    const d = await decideCommandPermission('Bash', { command: 'npm test' }, {
      policy: new CommandPolicy('ask', ['npm test']),
      isTrusted: true,
    });
    expect(d.behavior).toBe('allow');
  });

  it('allows when no policy is configured, or the command is empty', async () => {
    expect((await decideCommandPermission('Bash', { command: 'anything' }, {})).behavior).toBe('allow');
    expect((await decideCommandPermission('Bash', { command: '   ' }, { policy: new CommandPolicy('none', []) })).behavior).toBe('allow');
  });

  it('v0.9.91: names the host reason of every denial, and claude receives only its own contract', async () => {
    const reasonOf = async (tool: string, input: Record<string, unknown>, deps: Parameters<typeof decideCommandPermission>[2]) => {
      const decision = await decideCommandPermission(tool, input, deps);
      return decision.behavior === 'deny' ? decision.reason : 'allowed';
    };
    expect(await reasonOf('Bash', { command: 'ls' }, { readOnly: true })).toBe('scope');
    expect(await reasonOf('Write', { file_path: 'a' }, { isTrusted: false })).toBe('trust');
    expect(await reasonOf('WebFetch', {}, { readOnly: true })).toBe('scope');
    expect(await reasonOf('WebFetch', {}, { isTrusted: false })).toBe('trust');
    // Workspace Trust is named before a read-only scope; the caller names the read-only boundary itself.
    expect(await reasonOf('Bash', { command: 'ls' }, { readOnly: true, isTrusted: false })).toBe('trust');
    expect(await reasonOf('WebFetch', {}, { readOnly: true, isTrusted: false })).toBe('trust');
    expect(await reasonOf('Write', { file_path: 'a' }, { readOnly: true, readOnlyRefusal: 'capability' })).toBe('capability');
    expect(await reasonOf('WebFetch', {}, { readOnly: true, readOnlyRefusal: 'capability' })).toBe('capability');
    expect(await reasonOf('Bash', { command: 'npm i x' }, { policy: new CommandPolicy('ask', []), requestApproval: async () => ({ allow: false }) })).toBe('consent');
    expect(await reasonOf('Bash', { command: 'npm i x' }, { policy: new CommandPolicy('none', []) })).toBe('capability');
    const denied = await decideCommandPermission('Bash', { command: 'npm i x' }, { policy: new CommandPolicy('none', []) });
    expect(claudePermissionResponse(denied)).toEqual({ behavior: 'deny', message: expect.any(String) });
    expect(Object.keys(claudePermissionResponse(denied))).toEqual(['behavior', 'message']);
  });
});

describe('claude shell tools carry their own grammar into the shared policy (v0.9.96)', () => {
  it('checks Bash as POSIX and PowerShell as Windows PowerShell, and names the tool shell on the card', async () => {
    const seen: Array<{ command: string; grammar: string; kind: string; label: string }> = [];
    const policy = new CommandPolicy('ask', { configured: [], project: [{ grammar: 'powershell', template: 'copy-item' }] });
    const requestApproval = async (command: string, context: { shell: { grammar: string; kind: string; label: string } }) => {
      seen.push({ command, grammar: context.shell.grammar, kind: context.shell.kind, label: context.shell.label });
      return { allow: true };
    };
    // A PowerShell grant runs silently in claude's PowerShell tool...
    expect(await decideCommandPermission('PowerShell', { command: 'Copy-Item a b' }, { policy, requestApproval })).toMatchObject({ behavior: 'allow' });
    expect(seen).toEqual([]);
    // ...and asks in its Bash tool, where the same template is another grammar.
    expect(await decideCommandPermission('Bash', { command: 'copy-item a b' }, { policy, requestApproval })).toMatchObject({ behavior: 'allow' });
    expect(seen).toEqual([{ command: 'copy-item a b', grammar: 'posix', kind: 'bash', label: 'Claude Bash tool' }]);
    // claude does not report pwsh, so && stays a chain claude's PowerShell cannot be assumed to parse.
    await decideCommandPermission('PowerShell', { command: 'npm test && npm run lint' }, { policy: new CommandPolicy('ask', ['npm test', 'npm run lint']), requestApproval });
    expect(seen.at(-1)).toMatchObject({ grammar: 'powershell', kind: 'windows-powershell', label: 'Claude PowerShell tool' });
  });

  it('reports a withdrawn prompt as not run, not as a refusal by the user', async () => {
    const decision = await decideCommandPermission('Bash', { command: 'npm run deploy' }, {
      policy: new CommandPolicy('ask', []),
      requestApproval: async () => ({ allow: false, withdrawn: true }),
    });
    expect(decision).toEqual({
      behavior: 'deny',
      message: 'Command not run: its approval was withdrawn because the agent was stopped, restarted or removed.',
      reason: 'consent',
    });
  });
});

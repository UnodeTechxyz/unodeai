import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { ExecutableSkillHost } from '../ExecutableSkillHost';
import { SkillRegistry } from '../SkillRegistry';
import { snapshotSkillTree } from '../SkillResourceTree';
import { installedSkillRunnerPath } from '../installedSkillRunnerPath';
import { evaluateWiring, extensionAssignment, extensionWiring } from '../../views/__tests__/support/extensionWiring';

function link(context: TestContext, target: string, name: string, type: 'junction' | 'dir' | 'file'): void {
  try { fs.symlinkSync(target, name, type); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')) {
      context.skip(`OS refused ${type} creation: ${String(error)}`);
    }
    throw error;
  }
  expect(fs.lstatSync(name).isSymbolicLink()).toBe(true);
}

async function installedFixture(context: TestContext, mode: 'regular' | 'linked' | 'retarget' | 'runner-link') {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unode-a6-'));
  const physicalParent = path.join(temp, 'physical extensions');
  const logicalParent = path.join(temp, 'linked extensions');
  const physicalExtension = path.join(physicalParent, 'unode-fixture');
  const physicalRoot = path.join(physicalExtension, 'skills');
  const physicalSkill = path.join(physicalRoot, 'rigor', 'action-skill');
  const physicalRunnerDir = path.join(physicalExtension, 'out', 'skills');
  const physicalRunner = path.join(physicalRunnerDir, 'SkillActionRunner.js');
  const grants = ['action-skill'];
  const reference = 'A6 synthetic reference.';
  try {
    fs.mkdirSync(physicalSkill, { recursive: true });
    fs.writeFileSync(path.join(physicalSkill, 'SKILL.md'), '---\nname: action-skill\ndescription: A synthetic installed action.\n---\nRead the reference and run the declared action.');
    fs.writeFileSync(path.join(physicalSkill, 'reference.md'), reference);
    fs.writeFileSync(path.join(physicalSkill, 'unode-actions.json'), JSON.stringify({
      version: 1,
      actions: [{ id: 'echo-input', description: 'Echo structured input.', handler: 'unode.echo-json.v1', declaredEffects: [] }],
    }));
    // Use the actual compiled, fixed runner and its closed handler table, not a fake spawn or runner.
    fs.mkdirSync(physicalRunnerDir, { recursive: true });
    for (const file of ['SkillActionRunner.js', 'SkillActionHandlers.js']) {
      fs.copyFileSync(path.resolve('out', 'skills', file), path.join(physicalRunnerDir, file));
    }
    const snapshot = snapshotSkillTree(physicalSkill);
    fs.writeFileSync(path.join(physicalRoot, 'resource-manifest.json'), JSON.stringify({
      schema_version: 1,
      skills: [{ name: 'action-skill', category: 'rigor', digest: snapshot.digest, files: snapshot.inventory }],
    }));
    const linked = mode === 'linked' || mode === 'retarget';
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (linked) link(context, physicalParent, logicalParent, linkType);
    const extensionPath = path.join(linked ? logicalParent : physicalParent, 'unode-fixture');
    const installedRoot = path.join(extensionPath, 'skills');
    // Exercise the actual activation assignment and host construction expression, not parallel wiring.
    const contextScope = { context: { extensionUri: { fsPath: extensionPath } }, installedSkillRunnerPath, path };
    const activatedSkillRunnerPath = evaluateWiring<string>(extensionAssignment('activatedSkillRunnerPath'), contextScope);
    const runnerPath = evaluateWiring<string>(extensionWiring('ExecutableSkillHost', 0, 'runnerPath'), {
      activatedSkillRunnerPath, extensionContext: contextScope.context, path, __dirname,
    });
    expect(runnerPath).toBe(physicalRunner);
    expect(fs.lstatSync(installedRoot).isSymbolicLink()).toBe(false);
    expect(fs.realpathSync(installedRoot)).toBe(physicalRoot);
    if (linked) expect(installedRoot).not.toBe(physicalRoot);

    const registry = SkillRegistry.load(installedRoot);
    expect(registry.issues).toEqual([]);
    expect(registry.grantedDocuments(grants)).toMatchObject([{ directory: physicalSkill, digest: snapshot.digest }]);
    const load = registry.runTool('load_skill', { name: 'action-skill' }, grants)!;
    expect(load.status, load.output).toBe('success');
    expect(JSON.parse(load.output.split('\n')[0])).toMatchObject({
      resource_root: physicalSkill, digest: snapshot.digest, identity: { status: 'matches-bundled-record' },
    });
    const read = registry.runTool('read_skill_file', { name: 'action-skill', relpath: 'reference.md' }, grants)!;
    expect(read.status, read.output).toBe('success');
    expect(JSON.parse(read.output.split('\n')[0])).toMatchObject({
      resource_path: path.join(physicalSkill, 'reference.md'),
    });
    expect(read.output).toContain(reference);

    const approve = vi.fn(async () => ({ allow: true }));
    const observedSpawn = vi.fn(spawn);
    const host = new ExecutableSkillHost({
      registry, grantedNames: grants, agentName: 'A6 fixture', workspaceRoot: temp,
      runnerPath, isTrusted: () => true, requestApproval: approve, spawn: observedSpawn,
    });
    if (mode === 'retarget') {
      const otherParent = path.join(temp, 'other extensions');
      const otherExtension = path.join(otherParent, 'unode-fixture');
      fs.cpSync(physicalExtension, otherExtension, { recursive: true });
      fs.writeFileSync(path.join(otherExtension, 'skills', 'rigor', 'action-skill', 'reference.md'), 'Different reference.');
      fs.unlinkSync(logicalParent);
      link(context, otherParent, logicalParent, linkType);
      expect(fs.realpathSync(extensionPath)).toBe(otherExtension);
      expect(registry.runTool('read_skill_file', { name: 'action-skill', relpath: 'reference.md' }, grants)?.output).toContain(reference);
    }
    if (mode === 'runner-link') {
      const original = path.join(physicalRunnerDir, 'original-runner.js');
      fs.renameSync(physicalRunner, original);
      link(context, original, physicalRunner, 'file');
      // The helper must pin only the root, not follow the final runner link.
      expect(installedSkillRunnerPath(extensionPath)).toBe(physicalRunner);
    }
    const result = await host.run({ name: 'action-skill', action: 'echo-input', input: { message: 'A6 echo' } });
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ digest: snapshot.digest }), undefined);
    if (mode === 'runner-link') {
      expect(result.status, result.output).toBe('failed');
      expect(result.output).toContain('runner is not a regular file');
      expect(observedSpawn).not.toHaveBeenCalled();
      return;
    }
    expect(result.status, result.output).toBe('success');
    expect(observedSpawn).toHaveBeenCalledExactlyOnceWith(process.execPath, [physicalRunner, 'unode.echo-json.v1'], expect.any(Object));
    expect(result.output).toContain('{"message":"A6 echo"}');
    expect(result.output).toContain(`digest=sha256:${snapshot.digest}`);
  } finally {
    if (fs.lstatSync(logicalParent, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(logicalParent);
    if (fs.lstatSync(physicalRunner, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(physicalRunner);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

it('A6 regular installed root loads, reads and runs through the fixed runner', context => installedFixture(context, 'regular'));
it('A6 installed root through a linked parent loads, reads and runs through the fixed runner', context => installedFixture(context, 'linked'));
it('A6 retargeting the linked parent after construction keeps the original runner and Skill', context => installedFixture(context, 'retarget'));
it('A6 final runner link is refused before spawning', context => installedFixture(context, 'runner-link'));
it('A6 missing extension root preserves the logical runner path', () => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unode-a6-missing-'));
  try {
    const missing = path.join(temp, 'missing');
    expect(installedSkillRunnerPath(missing)).toBe(path.join(missing, 'out', 'skills', 'SkillActionRunner.js'));
  } finally { fs.rmdirSync(temp); }
});

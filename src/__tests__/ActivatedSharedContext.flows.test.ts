import * as fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { OpenAICompatBackend } from '../backend/OpenAICompatBackend';
import type { TurnAttachments } from '../backend/AgentBackend';
import { WorktreeCoordinator } from '../backend/WorktreeCoordinator';
import { agent, installActivatedExtension, pumpWhile, replies, requests, scripts, workspace } from './support/activatedHarness';
import { writeSharedProjectContext } from './support/sharedProjectContextFixture';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const { nested, noteFile, notes } = writeSharedProjectContext(workspace);

let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: [
  { ...agent('senior-dev', 'dev', 'Dev', 'context-dev'), workingDirectory: workspace },
  { ...agent('senior-dev', 'writer', 'Writer', 'context-writer'), workingDirectory: nested },
] });

it('supplies byte-identical project context to cold and warm teammates in different working folders', async () => {
  const send = vi.spyOn(OpenAICompatBackend.prototype, 'sendUserTurn');
  const assignDirectory = vi.spyOn(WorktreeCoordinator.prototype, 'assignWorkingDirectory')
    .mockImplementation(async config => config.id === 'writer' ? nested : workspace);
  const initial = requests.length;
  try {
    for (const [id, model, input, output] of [
      ['dev', 'context-dev', 'First task.', 'First result.'],
      ['writer', 'context-writer', 'Second task.', 'Second result.'],
      ['dev', 'context-dev', 'Third task.', 'Third result.'],
    ]) {
      scripts.set(model, () => ({ text: output }));
      await screen.select(id);
      await screen.send(input);
      await pumpWhile(() => !replies(id).includes(output), screen.pump);
    }

    const calls = send.mock.calls.filter(([input]) => ['First task.', 'Second task.', 'Third task.'].includes(input));
    expect(calls).toHaveLength(3);
    const commonBlock = (attachments: TurnAttachments | undefined) => {
      const raw = attachments?.projectContext ?? '';
      const close = '</shared_memory>';
      expect(raw).toContain(close);
      return raw.slice(0, raw.indexOf(close) + close.length);
    };
    const project = commonBlock(calls[0][1]);
    for (const [, attachments] of calls) {
      expect(Buffer.from(commonBlock(attachments), 'utf8')).toEqual(Buffer.from(project, 'utf8'));
      const sources = attachments?.contextManifest?.entries.filter(entry => [
        'project-conventions', 'repository-instruction', 'project-knowledge-index', 'shared-memory',
      ].includes(entry.kind));
      expect([...new Set(sources?.map(entry => entry.kind))]).toEqual([
        'project-conventions', 'repository-instruction', 'project-knowledge-index', 'shared-memory',
      ]);
      const notes = project.slice(project.indexOf('<shared_memory') - 2);
      expect(sources?.find(entry => entry.kind === 'shared-memory')?.bytes).toBe(Buffer.byteLength(notes, 'utf8'));
      expect(sources?.some(entry => entry.kind === 'repository-instruction' && entry.label === 'AGENTS.md')).toBe(true);
    }
    expect(calls[0][1]?.workspaceContext).not.toEqual(calls[1][1]?.workspaceContext);
    expect(project.match(/Shared fixture café \d+/g)).toEqual(Array.from({ length: 30 }, (_, index) => `Shared fixture café ${index + 2}`));
    expect(project).toContain('2026-01-01T00:00:02.000Z');
    const delivered = requests.slice(initial).filter(request => ['context-dev', 'context-writer'].includes(request.model));
    expect(delivered).toHaveLength(3);
    for (const request of delivered) expect(JSON.stringify(request.messages)).toContain(JSON.stringify(project).slice(1, -1));
  } finally {
    send.mockRestore();
    assignDirectory.mockRestore();
    scripts.delete('context-dev');
    scripts.delete('context-writer');
  }
});

it('refreshes the HTTP project block on note edit, exact-row attestation and Workspace Trust changes', async () => {
  const quickPick = 'vscode.window.showQuickPick';
  const information = 'vscode.window.showInformationMessage';
  const trust = 'vscode.workspace.isTrusted';
  const previous = [host.overrides[quickPick], host.overrides[information], host.overrides[trust]];
  const review = host.commands.get('unode.reviewSharedMemory')!;
  const marker = 'Edited fixture café 31';
  async function turn(step: string) {
    const initial = requests.length;
    const answer = `Context receipt ${step}.`;
    scripts.set('context-dev', () => ({ text: answer }));
    await screen.select('dev');
    await screen.send(`Read shared context for ${step}.`);
    await pumpWhile(() => !replies('dev').includes(answer), screen.pump);
    const delivered = requests.slice(initial).filter(request => request.model === 'context-dev');
    expect(delivered).toHaveLength(1);
    const message = delivered[0].messages.map(entry => entry.content).find(
      (content): content is string => typeof content === 'string' && content.includes('<shared_memory'),
    );
    const block = /<shared_memory[\s\S]*?<\/shared_memory>/.exec(message ?? '')?.[0];
    expect(block).toBeDefined();
    return block!;
  }

  try {
    const before = await turn('baseline');
    expect(before).toContain('Shared fixture café 31');
    fs.writeFileSync(noteFile, notes.replace('Shared fixture café 31', marker));
    host.overrides[quickPick] = async () => undefined;
    await review();
    const edited = await turn('edited');
    expect(edited).toBe(before.replace('Shared fixture café 31', marker));

    host.overrides[quickPick] = async (items: Array<{ detail: string }>) => items.find(item => item.detail.endsWith(marker));
    host.overrides[information] = async () => 'Attest exact row';
    await review();
    const attested = await turn('attested');
    expect(attested).toContain('human_attested="1"');
    expect(attested).toMatch(/<note [^>]*trust="human-attested"[^>]*>[^<]*Edited fixture café 31/);

    host.overrides[trust] = false;
    expect(await turn('untrusted')).toBe(edited);
    host.overrides[trust] = true;
    expect(await turn('trusted again')).toBe(attested);
  } finally {
    [host.overrides[quickPick], host.overrides[information], host.overrides[trust]] = previous;
    fs.writeFileSync(noteFile, notes);
    await review();
    scripts.delete('context-dev');
  }
});

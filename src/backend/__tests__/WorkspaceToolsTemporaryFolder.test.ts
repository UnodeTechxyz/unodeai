import { execFile, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { notStartedBy, type CommandExecutionProvider } from '../CommandExecution';
import { CommandPolicy } from '../CommandPolicy';
import { FileWritePolicy, type FileWritePolicyHost, type OverwriteDecisionRequest } from '../fileWritePolicy';
import { AdminPolicyLoader } from '../../settings/AdminPolicyLoader';
import { installAdminPolicy } from '../../settings/AuthoritySettings';
import type { SecurityControlArtifactLocation } from '../../security/SecurityControlArtifacts';
import { WorkspaceTools } from '../WorkspaceTools';
import { BASH_SHELL } from './shellFixtures';
import { OpenAICompatBackend } from '../OpenAICompatBackend';
import type { BackendEvent } from '../AgentBackend';
import { removeTemporaryFolders, temporaryFolder } from './pathSafetyFixtures';

vi.mock(import('node:fs/promises'), async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) };
});

const exec = promisify(execFile);
const folder = '.tmp_docx_probe';
const file = 'document.xml';
let root: string;
let trashRoot: string;

beforeEach(async () => {
  root = await fs.realpath(await temporaryFolder('unode-temp-folder-'));
  trashRoot = await temporaryFolder('unode-fixture-trash-');
  const zip = new JSZip();
  zip.file('word/' + file, '<document/>');
  await fs.writeFile(path.join(root, 'source.docx'), await zip.generateAsync({ type: 'nodebuffer' }));
});
afterEach(removeTemporaryFolders);

async function unpack(): Promise<void> {
  const script = `
    const fs = require('node:fs/promises');
    const JSZip = require(process.argv[1]);
    (async () => {
      const zip = await JSZip.loadAsync(await fs.readFile('source.docx'));
      await fs.mkdir('.tmp_docx_probe/word', { recursive: true });
      await fs.writeFile('.tmp_docx_probe/word/document.xml', await zip.file('word/document.xml').async('nodebuffer'));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  await exec(process.execPath, ['-e', script, require.resolve('jszip')], { cwd: root, windowsHide: true });
}

function setup(effect: (command: string) => Promise<void> = unpack, beforeLaunch?: () => Promise<void>) {
  const trash = vi.fn(async (target: string) => { await fs.rename(target, path.join(trashRoot, folder)); });
  const decide = vi.fn(async (_request: OverwriteDecisionRequest) => 'deny' as const);
  const child = new EventEmitter();
  const state = { request: 'first', dirty: [] as string[], shown: [] as string[], controls: [] as SecurityControlArtifactLocation[], trashAvailable: true };
  const host = {
    workspaceId: () => root,
    securityControls: () => state.controls,
    dirtyEditorPaths: () => state.dirty,
    temporaryFolderTrash: () => state.trashAvailable ? trash : undefined,
    temporaryFolderResultPaths: () => state.shown,
  } satisfies FileWritePolicyHost;
  const policy = new FileWritePolicy(host);
  const forAgent = (agentId: string) => policy.forAgent({ agentId, requestId: () => state.request, decide });
  const execution: CommandExecutionProvider = {
    prepareDirect: () => ({ ok: true, shell: BASH_SHELL,
      async execute() { throw new Error('Background uses startBackground'); },
      startBackground: () => ({ ok: true, process: child as ChildProcess }),
    }),
    async acquire() {
      return { ok: true, shell: BASH_SHELL, transport: 'direct', signal: new AbortController().signal,
        async execute(command, _timeout, _continuing, beforeEffect, onLaunch) {
          const refused = await beforeEffect?.();
          if (refused) return notStartedBy(refused);
          await beforeLaunch?.();
          onLaunch?.();
          await effect(command);
          return { status: 'exited', code: 0, output: '' };
        },
        async release() {},
      };
    },
  };
  const makeTools = (agentId = 'member', text = 'Inspect the Word file.', options?: Parameters<WorkspaceTools['beginTurn']>[1]) => {
    const tools = new WorkspaceTools(root, new Set(['read', 'write', 'execute']), agentId,
      undefined, new CommandPolicy('all'), undefined, undefined, undefined, undefined, execution);
    tools.setFileWrites(forAgent(agentId));
    tools.beginTurn(text, options);
    return tools;
  };
  return { trash, decide, state, makeTools, child, execution, forAgent };
}

it('moves the folder unpacked by a foreground Word command to trash without asking', async () => {
  const { trash, decide, makeTools } = setup();
  const tools = makeTools();
  expect((await tools.run('run_command', { command: 'unpack source.docx' })).status).toBe('success');
  const result = await tools.run('delete_dir', { path: folder });
  expect(result).toMatchObject({ status: 'success', output: `Moved ${folder} to the trash.` });
  expect(decide).not.toHaveBeenCalled();
  expect(trash).toHaveBeenCalledOnce();
  expect(await fs.readFile(path.join(trashRoot, folder, 'word', file), 'utf8')).toBe('<document/>');
  await expect(fs.lstat(path.join(root, folder))).rejects.toMatchObject({ code: 'ENOENT' });
});

async function runUnpack(tools: WorkspaceTools) {
  expect((await tools.run('run_command', { command: 'unpack source.docx' })).status).toBe('success');
}

function deleteProbe(tools: WorkspaceTools) {
  return tools.run('delete_dir', { path: folder });
}

const extracted = () => path.join(root, folder, 'word', file);

async function setWindowsBirthtime(target: string, timeMs: number, kind: 'File' | 'Directory'): Promise<void> {
  await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `[IO.${kind}]::SetCreationTimeUtc($env:UNODE_FIXTURE_PATH, [DateTimeOffset]::FromUnixTimeMilliseconds($env:UNODE_FIXTURE_BIRTH_MS).UtcDateTime)`],
  { windowsHide: true, env: { ...process.env, UNODE_FIXTURE_PATH: target, UNODE_FIXTURE_BIRTH_MS: String(timeMs) } });
}

async function withBirthtime(target: string, timeMs: number, kind: 'File' | 'Directory', run: (setBirthtime: () => Promise<void>) => Promise<void>) {
  const birthtimeNs = BigInt(timeMs) * 1_000_000n;
  if (process.platform === 'win32') {
    await run(async () => {
      await setWindowsBirthtime(target, timeMs, kind);
      expect((await fs.lstat(target, { bigint: true })).birthtimeNs).toBe(birthtimeNs);
    });
    return;
  }
  // Supply the same creation time for the path and open handle; the scan checks both.
  const actual = await vi.importActual<typeof fs>('node:fs/promises');
  await vi.mocked(fs.lstat).withImplementation(async (name, options) => {
    const stat = await actual.lstat(name, options);
    return name === target && options?.bigint ? Object.assign(stat, { birthtimeNs }) : stat;
  }, () => vi.mocked(fs.open).withImplementation(async (name, flags, mode) => {
    const handle = await actual.open(name, flags, mode);
    if (name === target) {
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async options => Object.assign(await stat(options), { birthtimeNs }));
    }
    return handle;
  }, () => run(async () => {})));
}

async function asks(tools: WorkspaceTools, fixture: ReturnType<typeof setup>) {
  expect(await deleteProbe(tools)).toMatchObject({ status: 'refused', reason: 'consent' });
  expect(fixture.decide).toHaveBeenCalledOnce();
  expect(fixture.trash).not.toHaveBeenCalled();
  expect((await fs.lstat(path.join(root, folder))).isDirectory()).toBe(true);
}

it.each([
  { entry: 'a whole-second birthtime', birthOffsetMs: 0, startOffsetMs: 510, eligible: true },
  { entry: 'a whole-second birthtime at the last launch tick', birthOffsetMs: 0, startOffsetMs: 999, eligible: true },
  { entry: 'a birthtime in the previous second', birthOffsetMs: -1, startOffsetMs: 510, eligible: false },
])('applies the command birthtime boundary to $entry', async ({ birthOffsetMs, startOffsetMs, eligible }) => {
  const second = Date.UTC(2025, 0, 1);
  await withBirthtime(extracted(), second + birthOffsetMs, 'File', async setBirthtime => {
    const fixture = setup(async command => {
      if (command === 'make probe') {
        await delay(25);
        await fs.mkdir(path.join(root, folder));
      } else {
        await unpack();
        await setBirthtime();
      }
    });
    const tools = fixture.makeTools();
    expect((await tools.run('run_command', { command: 'make probe' })).status).toBe('success');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(second + startOffsetMs);
    try {
      await runUnpack(tools);
    } finally {
      clock.mockRestore();
    }
    if (eligible) {
      expect(await deleteProbe(tools)).toMatchObject({ status: 'success', output: `Moved ${folder} to the trash.` });
      expect(fixture.decide).not.toHaveBeenCalled();
      expect(fixture.trash).toHaveBeenCalledOnce();
      expect(await fs.readFile(path.join(trashRoot, folder, 'word', file), 'utf8')).toBe('<document/>');
      await expect(fs.lstat(path.join(root, folder))).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      await asks(tools, fixture);
      expect(await fs.readFile(extracted(), 'utf8')).toBe('<document/>');
    }
  });
});

it('trashes a folder created by one command with a whole-second launch birthtime', async () => {
  const second = Date.UTC(2025, 0, 1);
  const target = path.join(root, folder);
  await withBirthtime(target, second, 'Directory', async setBirthtime => {
    const fixture = setup(async () => {
      await unpack();
      await setBirthtime();
    });
    const tools = fixture.makeTools();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(second + 510);
    try {
      await runUnpack(tools);
    } finally {
      clock.mockRestore();
    }
    expect(await deleteProbe(tools)).toMatchObject({ status: 'success', output: `Moved ${folder} to the trash.` });
    expect(fixture.decide).not.toHaveBeenCalled();
    expect(fixture.trash).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(trashRoot, folder, 'word', file), 'utf8')).toBe('<document/>');
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

it('asks about a folder that existed before the command', async () => {
  await fs.mkdir(path.join(root, folder));
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when a command replaces a pre-existing file with a folder of the same name', async () => {
  const named = path.join(root, folder);
  await fs.writeFile(named, 'old entry');
  const fixture = setup(async () => {
    await fs.unlink(named);
    await unpack();
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks about a pre-existing sibling folder that the command moved into the new name', async () => {
  await unpack();
  const old = path.join(root, 'pre-existing');
  await fs.rename(path.join(root, folder), old);
  // A wall clock running behind the filesystem must still leave the sibling identity check in place.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000);
  try {
    const fixture = setup(() => fs.rename(old, path.join(root, folder)));
    const tools = fixture.makeTools();
    await runUnpack(tools);
    await asks(tools, fixture);
  } finally {
    clock.mockRestore();
  }
});

it('asks when a command moves a pre-existing file into a new folder', async () => {
  const old = path.join(root, 'holiday-notes.txt');
  const moved = path.join(root, folder, 'holiday-notes.txt');
  await fs.writeFile(old, 'my holiday notes');
  await delay(1500);
  const fixture = setup(async () => {
    await unpack();
    await fs.rename(old, moved);
  });
  const tools = fixture.makeTools();
  expect((await tools.run('run_command', { command: 'collect notes' })).status).toBe('success');
  await asks(tools, fixture);
  expect(await fs.readFile(moved, 'utf8')).toBe('my holiday notes');
});

it('asks when a command moves a pre-existing nested folder into the command directory', async () => {
  const old = path.join(root, 'docs', 'mine');
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, 'plan.txt'), 'my plan');
  await delay(1500);
  const fixture = setup(() => fs.rename(old, path.join(root, folder)));
  const tools = fixture.makeTools();
  expect((await tools.run('run_command', { command: 'collect plan' })).status).toBe('success');
  await asks(tools, fixture);
  expect(await fs.readFile(path.join(root, folder, 'plan.txt'), 'utf8')).toBe('my plan');
});

it('asks about a moved folder even when all its contents were made by the command', async () => {
  const old = path.join(root, 'docs', 'empty');
  await fs.mkdir(old, { recursive: true });
  await delay(1500);
  const fixture = setup(async () => {
    await fs.rename(old, path.join(root, folder));
    await unpack();
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it.each([{ label: 'zero', birthtimeNs: 0n }, { label: 'missing', birthtimeNs: undefined }])(
  'asks when a new subfolder has a $label creation time', async ({ birthtimeNs }) => {
    const { lstat } = await vi.importActual<typeof fs>('node:fs/promises');
    const subfolder = path.join(root, folder, 'word');
    await vi.mocked(fs.lstat).withImplementation(async (target, options) => {
      const found = await lstat(target, options);
      if (target === subfolder) Object.assign(found, { birthtimeNs });
      return found;
    }, async () => {
      const fixture = setup();
      const tools = fixture.makeTools();
      await runUnpack(tools);
      await asks(tools, fixture);
    });
  },
);

it('asks about contents made during command setup before launch', async () => {
  const fixture = setup(async () => {}, async () => {
    await unpack();
    await delay(1500);
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks after a file is added outside the member tools', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await fs.writeFile(path.join(root, folder, 'notes.txt'), 'from the user');
  await asks(tools, fixture);
});

it('asks when a file has changed since the command', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await fs.writeFile(extracted(), '<edited/>');
  await asks(tools, fixture);
});

it('asks after the writable ancestor is replaced even if the folder contents match', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  const retired = path.join(trashRoot, 'old-root');
  await fs.rename(root, retired);
  await fs.mkdir(root);
  await fs.rename(path.join(retired, folder), path.join(root, folder));
  await asks(tools, fixture);
});

it('asks after overlapping foreground commands', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = setup(async command => {
    if (command === 'unpack source.docx') {
      await unpack();
      entered.resolve();
      await release.promise;
    }
  });
  const tools = fixture.makeTools();
  const sibling = fixture.makeTools('sibling');
  const first = runUnpack(tools);
  await entered.promise;
  try {
    expect((await sibling.run('run_command', { command: 'echo parallel' })).status).toBe('success');
  } finally {
    release.resolve();
    await first;
  }
  await asks(tools, fixture);
});

it('asks after another member writes during the foreground window', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fixture = setup(async () => {
    await unpack();
    entered.resolve();
    await release.promise;
  });
  const tools = fixture.makeTools();
  const sibling = fixture.makeTools('sibling');
  const first = runUnpack(tools);
  await entered.promise;
  try {
    expect((await sibling.run('write_file', { path: 'parallel.txt', content: 'parallel' })).status).toBe('success');
  } finally {
    release.resolve();
    await first;
  }
  await asks(tools, fixture);
});

it('asks another member even if it shares the request ID', async () => {
  const fixture = setup();
  await runUnpack(fixture.makeTools());
  await asks(fixture.makeTools('sibling'), fixture);
});

it('asks after the request changes', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.state.request = 'second';
  await asks(tools, fixture);
});

it('asks after Stop clears the turn evidence', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  tools.interruptCommandWaits();
  await asks(tools, fixture);
});

it('asks after a reload with the same request and member', async () => {
  const fixture = setup();
  await runUnpack(fixture.makeTools());
  const restarted = setup();
  await asks(restarted.makeTools(), restarted);
});

it('asks while another background command is running', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  try {
    expect((await tools.run('run_command', { command: 'echo background', background: true })).output)
      .toContain('Background command started');
    await asks(tools, fixture);
  } finally {
    fixture.child.emit('close', 0);
  }
});

it('asks after a background stop whose process tree could not be confirmed stopped', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  const started = await tools.run('run_command', { command: 'echo background', background: true });
  expect(started.output).toContain('Background command started');
  const id = started.output.match(/ID: (bg_\d+)/)?.[1];
  Object.assign(tools, { terminateBackgroundTree: async () => {
    fixture.child.emit('close', null);
    return { status: 'unknown', detail: 'Fixture process tree could not be confirmed stopped' };
  } });
  expect(await tools.run('kill_command', { id })).toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
  await asks(tools, fixture);
});

it('asks about a directory made by a background command after it exits', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  try {
    expect((await tools.run('run_command', { command: 'unpack source.docx', background: true })).output)
      .toContain('Background command started');
    await unpack();
  } finally {
    fixture.child.emit('close', 0);
  }
  await asks(tools, fixture);
});

it('asks when a folder exceeds the entry budget', async () => {
  const fixture = setup(async () => {
    await unpack();
    await fs.writeFile(path.join(root, folder, 'extra.txt'), 'x');
  });
  // The unpacked subfolder and its file fill the budget before the extra file is counted.
  const tools = fixture.makeTools(undefined, undefined, { temporaryFolderEntryBudget: 2 });
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when a folder exceeds the byte budget', async () => {
  const fixture = setup(async () => {
    await unpack();
    await fs.truncate(extracted(), 50 * 1024 * 1024 + 1);
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when a folder holds a directory link', async () => {
  const fixture = setup(async () => {
    await unpack();
    await fs.symlink(trashRoot, path.join(root, folder, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when an extracted file already has another hard link', async () => {
  const fixture = setup(async () => {
    await unpack();
    await fs.link(extracted(), path.join(root, 'other-name.xml'));
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when the new folder contains Git metadata', async () => {
  const fixture = setup(async () => {
    await unpack();
    await fs.writeFile(path.join(root, folder, '.git'), 'gitdir: elsewhere');
  });
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks when the editor holds unsaved text for an extracted file', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.state.dirty.push(extracted());
  await asks(tools, fixture);
});

it('asks about a file named across chunks of a shown answer', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  tools.noteTemporaryFolderReference('The result is document', 'delta');
  tools.noteTemporaryFolderReference('.xml.', 'delta');
  await asks(tools, fixture);
});

it('asks about a folder named in the task instruction', async () => {
  const fixture = setup();
  const tools = fixture.makeTools('member', `Put the result in ${folder}.`);
  await runUnpack(tools);
  await asks(tools, fixture);
});

it('asks about a file already opened for the person', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.state.shown.push(extracted());
  await asks(tools, fixture);
});

it('asks as usual when the host has no trash service', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.state.trashAvailable = false;
  await asks(tools, fixture);
});

it('asks as usual when the trash reports unavailable and the contents are intact', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.trash.mockRejectedValueOnce(Object.assign(new Error('Trash unavailable'), { code: 'ENOTSUP' }));
  expect(await deleteProbe(tools)).toMatchObject({ status: 'refused', reason: 'consent' });
  expect(fixture.decide).toHaveBeenCalledOnce();
  expect(await fs.readFile(extracted(), 'utf8')).toBe('<document/>');
});

it('reports a failed partial move and never asks to delete the remainder', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.trash.mockImplementationOnce(async () => {
    await fs.rename(extracted(), path.join(trashRoot, file));
    throw Object.assign(new Error('Trash failed part-way through the move'), { code: 'ENOTSUP' });
  });
  expect(await deleteProbe(tools)).toMatchObject({ status: 'failed', output: expect.stringContaining('could not be confirmed') });
  expect(fixture.decide).not.toHaveBeenCalled();
  expect((await fs.lstat(path.join(root, folder))).isDirectory()).toBe(true);
  expect(await fs.readFile(path.join(trashRoot, file), 'utf8')).toBe('<document/>');
});

it('reports a failed move when the trash throws after the folder disappears', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.trash.mockImplementationOnce(async target => {
    await fs.rename(target, path.join(trashRoot, folder));
    throw new Error('Lost acknowledgement');
  });
  expect(await deleteProbe(tools)).toMatchObject({ status: 'failed', output: expect.stringContaining('The folder is now absent') });
  expect(fixture.decide).not.toHaveBeenCalled();
});

it('checks that the folder really disappeared when the trash resolves', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.trash.mockResolvedValueOnce(undefined);
  expect(await deleteProbe(tools)).toMatchObject({ status: 'failed', output: expect.stringContaining('a folder is at that path') });
  expect(fixture.decide).not.toHaveBeenCalled();
});

async function updateProbeAfterBirthSecond(tools: WorkspaceTools, recordedFile: string): Promise<void> {
  const { birthtimeMs } = await fs.lstat(recordedFile);
  // Start the edit after the recorded file's birth second so it cannot qualify as newly created.
  const nextSecond = (Math.floor(Math.max(birthtimeMs, Date.now()) / 1000) + 1) * 1000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(nextSecond);
  try {
    expect((await tools.run('run_command', { command: 'update probe' })).status).toBe('success');
  } finally {
    clock.mockRestore();
  }
}

it('keeps the candidate after a later command changes it for the same member', async () => {
  const fixture = setup(command => command === 'unpack source.docx' ? unpack() : fs.writeFile(extracted(), '<updated/>'));
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await updateProbeAfterBirthSecond(tools, extracted());
  expect(await deleteProbe(tools)).toMatchObject({ status: 'success', output: expect.stringContaining('to the trash') });
  expect(fixture.decide).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(trashRoot, folder, 'word', file), 'utf8')).toBe('<updated/>');
});

it.each([
  { label: 'fills a new path', destination: () => path.join(root, folder, 'holiday-notes.txt') },
  { label: 'replaces a recorded file', destination: extracted },
])('asks when a later command $label with an older file', async ({ destination }) => {
  const old = path.join(root, 'holiday-notes.txt');
  await fs.writeFile(old, 'my holiday notes');
  await delay(1500);
  const fixture = setup(command => command === 'unpack source.docx' ? unpack() : fs.rename(old, destination()));
  const tools = fixture.makeTools();
  await runUnpack(tools);
  expect((await tools.run('run_command', { command: 'collect notes' })).status).toBe('success');
  await asks(tools, fixture);
  expect(await fs.readFile(destination(), 'utf8')).toBe('my holiday notes');
});

it('asks after a later command if a file differed before it ran', async () => {
  const fixture = setup(command => command === 'unpack source.docx' ? unpack() : Promise.resolve());
  const tools = fixture.makeTools();
  await runUnpack(tools);
  await fs.writeFile(extracted(), '<outside change/>');
  expect((await tools.run('run_command', { command: 'echo checking' })).status).toBe('success');
  await asks(tools, fixture);
});

it('accepts a subsequent verified write from the same member', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  expect((await tools.run('write_file', { path: path.join(folder, 'new.txt'), content: 'member wrote this' })).status).toBe('success');
  expect(await deleteProbe(tools)).toMatchObject({ status: 'success', output: expect.stringContaining('to the trash') });
  expect(await fs.readFile(path.join(trashRoot, folder, 'new.txt'), 'utf8')).toBe('member wrote this');
});

it('keeps a file written by the member tool when a later command edits it in place', async () => {
  const memberFile = path.join(folder, 'member.txt');
  const fixture = setup(command => command === 'unpack source.docx' ? unpack() : fs.writeFile(path.join(root, memberFile), 'updated'));
  const tools = fixture.makeTools();
  await runUnpack(tools);
  expect((await tools.run('write_file', { path: memberFile, content: 'member wrote this' })).status).toBe('success');
  await updateProbeAfterBirthSecond(tools, path.join(root, memberFile));
  expect(await deleteProbe(tools)).toMatchObject({ status: 'success', output: expect.stringContaining('to the trash') });
  expect(fixture.decide).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(trashRoot, memberFile), 'utf8')).toBe('updated');
});

it('asks when another member wrote an additional file even with the same request ID', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  expect((await fixture.makeTools('sibling').run('write_file', { path: path.join(folder, 'other.txt'), content: 'sibling wrote this' })).status)
    .toBe('success');
  await asks(tools, fixture);
});

it('preserves the administrator write question even with complete folder evidence', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  const read = { kind: 'bytes' as const, bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'fixture', writes: 'ask' })) };
  const dispose = await installAdminPolicy(new AdminPolicyLoader({ read: async () => read }), () => undefined);
  try {
    await asks(tools, fixture);
  } finally {
    dispose();
  }
});

it('preserves the security-control question for an otherwise eligible folder', async () => {
  const fixture = setup();
  const tools = fixture.makeTools();
  await runUnpack(tools);
  fixture.state.controls.push({ kind: 'claude-gate-settings', path: extracted() });
  await asks(tools, fixture);
  expect(fixture.decide.mock.calls[0]?.[0]).toMatchObject({ purpose: 'security-control' });
});

it('keeps the question when the OpenAI-compatible transcript already named the extracted result', async () => {
  const fixture = setup();
  const call = (id: string, name: string, args: object) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const messages = [
    { role: 'assistant', content: null, tool_calls: [call('first', 'run_command', { command: 'unpack source.docx' })] },
    { role: 'assistant', content: 'The result is document.xml.', tool_calls: [call('second', 'delete_dir', { path: folder })] },
    { role: 'assistant', content: 'Done.' },
  ];
  const backend = new OpenAICompatBackend({
    id: 'member', name: 'Member', role: 'senior-dev', skill: '', provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' },
    model: 'deepseek-chat', workingDirectory: root, systemPrompt: '', autoApprove: true,
    allowedTools: ['read', 'write', 'execute'], toolProtocol: 'native',
  }, async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: messages.shift() }] }) }),
  undefined, undefined, new CommandPolicy('all'), {}, undefined, undefined, undefined, undefined, undefined, fixture.execution,
  undefined, undefined, undefined, undefined, { fileWrites: fixture.forAgent('member') });
  try {
    await backend.start({ ROAM_API_KEY: 'fixture' });
    const events: BackendEvent[] = [];
    await new Promise<void>(resolve => {
      backend.onEvent(event => { events.push(event); if (event.kind === 'turn_complete') resolve(); });
      backend.sendUserTurn('Inspect the Word file.');
    });
    expect(events).toContainEqual(expect.objectContaining({ kind: 'assistant', text: 'The result is document.xml.' }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool_result', name: 'delete_dir', outcome: expect.objectContaining({ status: 'refused' }) }));
    expect(fixture.decide).toHaveBeenCalledOnce();
    expect(fixture.trash).not.toHaveBeenCalled();
    expect(await fs.readFile(extracted(), 'utf8')).toBe('<document/>');
  } finally {
    await backend.stop();
  }
});

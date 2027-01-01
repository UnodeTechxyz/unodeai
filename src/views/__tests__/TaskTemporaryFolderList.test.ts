import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { prepareTaskTemporaryFolder } from '../../backend/TaskTemporaryFolder';
import * as folders from '../../backend/TaskTemporaryFolder';
import { openTaskTemporaryFolderList } from '../TaskTemporaryFolderList';

const createQuickPick = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({
  window: { createQuickPick },
  ThemeIcon: class {},
  QuickPickItemKind: { Separator: -1 },
}));

interface Row { label: string; detail?: string; kind?: number }

function pickerFixture() {
  let accept: () => Promise<void> = async () => {};
  let hide: () => void = () => {};
  const picker = {
    items: [] as Row[],
    selectedItems: [] as Row[],
    busy: false,
    dispose: vi.fn(),
    show: vi.fn(),
    onDidHide: (handler: typeof hide) => { hide = handler; },
    onDidAccept: (handler: typeof accept) => { accept = handler; },
    onDidTriggerItemButton: vi.fn(),
  };
  createQuickPick.mockReturnValue(picker);
  return { picker, accept: () => accept(), hide: () => hide() };
}

it('lists named nonempty folders on opening, counts readable sizes and trashes only the selected inactive directory', async () => {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unode-task-list-')));
  const ready = prepareTaskTemporaryFolder(project, 'ready', [project])!;
  const running = prepareTaskTemporaryFolder(project, 'running', [project])!;
  const empty = prepareTaskTemporaryFolder(project, 'empty', [project])!;
  const unselected = prepareTaskTemporaryFolder(project, 'unselected', [project])!;
  const link = ready.root + '-link';
  await fs.writeFile(path.join(ready.root, 'draft.txt'), Buffer.alloc(2048));
  await fs.writeFile(path.join(running.root, 'in-progress.txt'), 'working');
  await fs.writeFile(path.join(unselected.root, 'other.txt'), 'keep');
  await fs.symlink(ready.root, link, process.platform === 'win32' ? 'junction' : 'dir');
  const { picker, accept, hide } = pickerFixture();
  const trash = vi.fn(async (_target: string) => {});
  const listed = vi.fn();
  const trashed = vi.fn();
  const scan = vi.spyOn(folders, 'listTaskTemporaryFolders');
  const size = vi.spyOn(folders, 'taskTemporarySize');
  try {
    expect(scan).not.toHaveBeenCalled();
    expect(size).not.toHaveBeenCalled();
    openTaskTemporaryFolderList({ projects: [project], listed, trashed, trash, current: () => true,
      taskName: folder => folder.root === ready.root ? 'Check the draft' : undefined,
      active: folder => folder.root === running.root });
    await vi.waitFor(() => expect(picker.busy).toBe(false));
    expect(scan).toHaveBeenCalledOnce();
    expect(listed).toHaveBeenCalledWith(project, expect.arrayContaining([empty.root, link]));
    expect(picker.items).toHaveLength(3);
    const named = picker.items.find(item => item.label === 'Check the draft')!;
    const active = picker.items.find(item => item.label.endsWith('Running'))!;
    expect(named.detail).toBe('2 KB');
    expect(active.kind).toBeUndefined();
    expect(size.mock.calls.map(([folder]) => folder.root)).toEqual(expect.arrayContaining([ready.root, unselected.root]));
    expect(size).toHaveBeenCalledTimes(2);
    picker.selectedItems = [active, named];
    await accept();
    expect(trash).toHaveBeenCalledExactlyOnceWith(ready.root);
    expect(trashed).toHaveBeenCalledOnce();
    expect(picker.items).not.toContain(named);
  } finally { hide(); scan.mockRestore(); size.mockRestore(); }
});

it.each([false, true])('shows consecutive running folders at the end (with inactive folder: %s)', async includeInactive => {
  const project = path.resolve('fixture-project');
  const entries = ['Ready', 'First', 'Last'].slice(includeInactive ? 0 : 1).map(name => ({
    project, root: path.join(project, name), created: Date.now(), identity: name,
  }));
  const scan = vi.spyOn(folders, 'listTaskTemporaryFolders').mockResolvedValue(entries);
  const size = vi.spyOn(folders, 'taskTemporarySize').mockResolvedValue(1);
  const { picker, accept, hide } = pickerFixture();
  const trash = vi.fn(async (_target: string) => {});
  let lastRunning = true;
  try {
    openTaskTemporaryFolderList({ projects: [project], current: () => true, trashed: vi.fn(), trash,
      taskName: folder => path.basename(folder.root),
      active: folder => path.basename(folder.root) === 'First' || (path.basename(folder.root) === 'Last' && lastRunning) });
    await vi.waitFor(() => expect(picker.busy).toBe(false));
    const running = picker.items.slice(-2);
    expect(running.map(row => row.label)).toEqual(['First · First · Today · Running', 'Last · Last · Today · Running']);
    expect(running.every(row => row.kind === undefined)).toBe(true);
    picker.selectedItems = running;
    await accept();
    lastRunning = false;
    await accept();
    expect(trash).not.toHaveBeenCalled();
  } finally { hide(); scan.mockRestore(); size.mockRestore(); }
});

it('reports a confirmed empty inventory when the task folder parent no longer exists', async () => {
  const project = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'unode-task-list-missing-')));
  const { picker, accept, hide } = pickerFixture();
  const listed = vi.fn();
  openTaskTemporaryFolderList({ projects: [project], listed, current: () => true, active: () => false,
    taskName: () => undefined, trashed: vi.fn() });
  await vi.waitFor(() => expect(picker.busy).toBe(false));
  expect(listed).toHaveBeenCalledWith(project, []);
  expect(picker.items).toEqual([]);
  await accept();
  hide();
});

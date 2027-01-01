import * as path from 'node:path';
import * as vscode from 'vscode';
import { listTaskTemporaryFolders, taskTemporarySize, verifyTaskTemporaryTarget, type TaskTemporaryFolder } from '../backend/TaskTemporaryFolder';
import type { FolderTrash } from '../backend/TemporaryFolders';

interface FolderItem extends vscode.QuickPickItem {
  folder?: TaskTemporaryFolder;
}

export function openTaskTemporaryFolderList(options: {
  projects: readonly string[];
  taskName(folder: TaskTemporaryFolder): string | undefined;
  listed?(project: string, roots: readonly string[]): void;
  active(folder: TaskTemporaryFolder): boolean;
  current(): boolean;
  trash?: FolderTrash;
  trashed(folder: TaskTemporaryFolder): void;
}): void {
  const picker = vscode.window.createQuickPick<FolderItem>();
  const abort = new AbortController();
  const open = { iconPath: new vscode.ThemeIcon('folder-opened'), tooltip: 'Open folder' };
  picker.title = 'Temporary folders';
  picker.canSelectMany = !!options.trash;
  picker.placeholder = options.trash ? 'Tick folders and press Enter to move them to the Recycle Bin.'
    : 'The Recycle Bin is unavailable here. Use Open folder.';
  picker.busy = true;
  picker.onDidHide(() => { abort.abort(); picker.dispose(); });
  picker.onDidTriggerItemButton(({ item }) => {
    const folder = item.folder;
    if (folder) void verifyTaskTemporaryTarget(folder, folder.root).then(current => {
      if (current && options.current()) return vscode.commands.executeCommand(
        options.trash ? 'revealFileInOS' : 'revealInExplorer', vscode.Uri.file(folder.root));
      return undefined;
    }).catch(() => undefined);
  });
  const removed = new Set<FolderItem>();
  let moving = false;
  picker.onDidAccept(async () => {
    if (!options.trash || moving) return;
    moving = true;
    try {
      for (const item of picker.selectedItems) {
        const folder = item.folder;
        if (!folder || !picker.items.includes(item) || abort.signal.aborted || !options.current() || options.active(folder)
          || !await verifyTaskTemporaryTarget(folder, folder.root) || abort.signal.aborted || !options.current() || options.active(folder)) continue;
        try { await options.trash(folder.root); } catch {
          if (!abort.signal.aborted) picker.placeholder = 'A folder could not be moved to the Recycle Bin.';
          continue;
        }
        removed.add(item);
        options.trashed(folder);
      }
      if (!abort.signal.aborted) picker.items = picker.items.filter(item => !removed.has(item));
    } finally { moving = false; }
  });
  picker.show();
  void (async () => {
    const items: FolderItem[] = [];
    for (const project of options.projects) {
      if (abort.signal.aborted || !options.current()) return;
      const folders = await listTaskTemporaryFolders(project, (canonical, roots) => {
        if (!abort.signal.aborted && options.current()) options.listed?.(canonical, roots);
      });
      for (const folder of folders) {
        if (abort.signal.aborted || !options.current()) return;
        if (items.some(item => item.folder?.root === folder.root)) continue;
        const label = options.taskName(folder) ?? 'Unknown task';
        const days = Math.floor(Math.max(0, Date.now() - folder.created) / 86_400_000);
        const description = `${path.basename(folder.root)} · ${days === 0 ? 'Today' : `${days} days old`}`;
        if (options.active(folder)) {
          // A separator is visible only above another item. Keep a visible row with no trash target.
          items.push({ label: `${label} · ${description} · Running` });
        } else {
          items.push({ label, description, folder, buttons: [open], detail: 'Counting size…' });
        }
      }
    }
    if (abort.signal.aborted) return;
    picker.items = items;
    for (const item of items) {
      if (abort.signal.aborted) return;
      if (!item.folder || removed.has(item)) continue;
      const size = await taskTemporarySize(item.folder, abort.signal);
      if (abort.signal.aborted) return;
      const unit = size === undefined || size < 1024 ? 0 : Math.min(3, Math.floor(Math.log(size) / Math.log(1024)));
      item.detail = size === undefined ? 'Size unavailable'
        : `${(size / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['bytes', 'KB', 'MB', 'GB'][unit]}`;
      const selected = picker.selectedItems;
      picker.items = items.filter(row => !removed.has(row));
      picker.selectedItems = selected.filter(row => !removed.has(row));
    }
    if (!abort.signal.aborted) picker.busy = false;
  })().catch(() => { if (!abort.signal.aborted) picker.busy = false; });
}

import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { isPathInsideOrEqual } from './pathContainment';
import { physicalOrResolved } from '../security/RepositoryCliConfig';

export interface CodexSessionTemp {
  readonly root: string;
  current(): boolean;
  /** The returned callback releases the folder after the process tree is confirmed stopped. */
  hold(): () => void;
  retire(): void;
}

export function createCodexSessionTemp(workspaces: () => readonly string[], parent = tmpdir()): CodexSessionTemp | undefined {
  const outsideWorkspaces = (root: string) => workspaces().every(workspace =>
    !isPathInsideOrEqual(workspace, root) && !isPathInsideOrEqual(physicalOrResolved(workspace), root));
  try {
    const physicalParent = realpathSync.native(parent);
    if (!outsideWorkspaces(physicalParent)) return undefined;
    const root = mkdtempSync(join(physicalParent, 'unodeai-codex-session-'));
    const identity = lstatSync(root, { bigint: true });
    let holders = 0;
    let retired = false;
    const stillOwned = () => {
      try {
        const now = lstatSync(root, { bigint: true });
        return now.isDirectory() && now.dev === identity.dev && now.ino === identity.ino
          && relative(root, realpathSync.native(root)) === '';
      } catch { return false; }
    };
    const cleanup = () => {
      if (retired && holders === 0 && stillOwned()) {
        try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort after confirmed stop */ }
      }
    };
    return {
      root,
      current: () => !retired && stillOwned() && outsideWorkspaces(root),
      hold: () => {
        holders++;
        return () => { holders--; cleanup(); };
      },
      retire: () => { retired = true; cleanup(); },
    };
  } catch { return undefined; }
}

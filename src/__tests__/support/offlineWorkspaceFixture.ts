import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPathInsideOrEqual } from '../../backend/pathContainment';

export function offlineWorkspaceFixture(prefix: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  mkdirSync(workspace);
  mkdirSync(outside);
  assertOutsideWorkspace(outside, [workspace]);
  return { root, workspace, outside, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

export function assertOutsideWorkspace(candidate: string, roots: readonly string[]): void {
  const physicalCandidate = realpathSync.native(candidate);
  for (const root of roots) {
    if (isPathInsideOrEqual(root, candidate) || isPathInsideOrEqual(realpathSync.native(root), physicalCandidate)) {
      throw new Error('The offline fixture must be outside the workspace: ' + candidate);
    }
  }
}

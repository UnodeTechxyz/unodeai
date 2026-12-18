import { realpathSync } from 'node:fs';
import { join } from 'node:path';

/** Pin the installed extension root, without resolving links inside the runner path. */
export function installedSkillRunnerPath(extensionPath: string): string {
  let root = extensionPath;
  try { root = realpathSync(extensionPath); } catch { /* Preserve the logical path for the existing runner check. */ }
  return join(root, 'out', 'skills', 'SkillActionRunner.js');
}

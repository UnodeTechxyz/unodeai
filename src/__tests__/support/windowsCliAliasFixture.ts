import { existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import { samePath } from '../../backend/folderAccess';

export type WindowsCliAliasKind = 'junction' | 'subst';
const fixtureDrives = {
  extensionCodex: ['Z:', 'Y:', 'X:', 'W:'],
  extensionClaude: ['V:', 'U:', 'T:', 'S:'],
  serveCodex: ['R:', 'Q:', 'P:', 'O:'],
  inspection: ['N:', 'M:', 'L:', 'K:'],
};

// Only this fixture adapter calls the system mapping command. Leave the activation CLI guard in place.
const { execFileSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');

function subst(...args: string[]): string {
  const root = process.env.SystemRoot;
  if (!root) throw new Error('Windows SystemRoot is unavailable');
  return execFileSync(path.join(root, 'System32', 'subst.exe'), args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Names and owns only a fixture junction or one newly assigned drive. */
export function openWindowsCliAlias(kind: WindowsCliAliasKind, target: string, fixtureRoot: string,
  fixture: keyof typeof fixtureDrives): { opened: string; dispose(): void } {
  if (process.platform !== 'win32') throw new Error('This alias fixture requires Windows');
  const physical = realpathSync.native(target);
  if (kind === 'junction') {
    const parent = path.join(fixtureRoot, 'opened-alias');
    mkdirSync(parent, { recursive: true });
    const opened = path.join(parent, 'project');
    symlinkSync(physical, opened, 'junction');
    return { opened, dispose: () => unlinkSync(opened) };
  }

  const mappings = subst().split(/\r?\n/);
  // The test files can run in parallel and must never try to reserve the same drive.
  const drive = fixtureDrives[fixture].find(candidate => !existsSync(candidate + path.sep)
    && !mappings.some(line => line.slice(0, 2) === candidate));
  if (!drive) throw new Error('No unused drive found for the synthetic CLI workspace');
  subst(drive, physical);
  const opened = drive + path.sep;
  const dispose = () => {
    const mapping = subst().split(/\r?\n/).find(line => line.slice(0, 2) === drive);
    if (!mapping) return;
    const target = mapping.split('=>')[1]?.trim();
    if (!target || !samePath(target, physical)) throw new Error('The fixture drive no longer belongs to this test');
    subst(drive, '/D');
    if (existsSync(opened)) throw new Error('The fixture drive was not removed');
  };
  try {
    if (!samePath(realpathSync.native(opened), physical)) throw new Error('The fixture drive maps to an unexpected folder');
    return { opened, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

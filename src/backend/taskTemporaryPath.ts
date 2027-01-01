import * as path from 'node:path';
import { isPathInsideOrEqual, isPathStrictlyInside } from './pathContainment';

export function isTaskTemporaryPath(projectRoot: string, candidate: string): boolean {
  for (let entry = path.resolve(candidate); isPathStrictlyInside(projectRoot, entry); entry = path.dirname(entry)) {
    const parent = path.dirname(path.dirname(entry));
    if (isPathInsideOrEqual(projectRoot, parent) && path.relative(path.join(parent, '.unode', 'tmp'), entry) === '') return true;
  }
  return false;
}

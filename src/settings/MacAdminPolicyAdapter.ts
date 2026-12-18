import { execFile } from 'node:child_process';
import { parse } from 'node:path';
import { promisify } from 'node:util';
import { createFilePolicyAdapter, policyPathUnder, posixOwnershipProbe, type AdminPolicyAdapter, type PolicyOwnershipProbe } from './AdminPolicyAdapter';

const run = promisify(execFile);

/** macOS ACLs can grant rights independently of the POSIX mode bits.
 * Conservatively accept no extended allow ACEs; deny-only ACLs cannot add write rights.
 */
const macOwnershipProbe: PolicyOwnershipProbe = async entries => {
  if (!await posixOwnershipProbe(entries)) return false;
  for (const entry of entries) {
    const { stdout } = await run('/bin/ls', ['-lde', entry.path], {
      env: { LC_ALL: 'C' }, timeout: 3000, maxBuffer: 64 * 1024,
    });
    const lines = stdout.trimEnd().split('\n');
    if (!/^[d-][rwxStTs-]{9}[+@ ]/.test(lines[0])) return false;
    if (lines.slice(1).some(line => !/^\s*\d+:\s+.+\sdeny\s+[\w,]+\s*$/.test(line))) return false;
    if (lines[0][10] === '+' && lines.length < 2) return false;
  }
  return true;
};

export function macAdminPolicyAdapter(): AdminPolicyAdapter {
  const path = policyPathUnder('/Library/Application Support');
  return createFilePolicyAdapter(path, parse(path).root, macOwnershipProbe, true);
}

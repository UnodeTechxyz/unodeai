import { createHash } from 'node:crypto';
import helperPin from './admin-policy-helper-pin.json';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';
import { promisify } from 'node:util';
import { WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE } from '../host/windowsPowerShellModulePath';
import { createFilePolicyAdapter, policyPathUnder, type AdminPolicyAdapter, type PolicyOwnershipProbe, type PolicyRead } from './AdminPolicyAdapter';

const run = promisify(execFile);
// Delays measured from the completion of each failed lookup; the five-second
// background poll retries after 5 s, 30 s, 2 min, then every 10 min.
const FOLDER_RETRY_MS = [5_000, 30_000, 120_000, 600_000];
interface FolderLookup {
  pending?: Promise<string>;
  failures: number;
  retryAt: number;
}
const machineFolder: FolderLookup = { failures: 0, retryAt: 0 };
type WindowsPolicyRunner = (executable: string, args: string[], options: {
  windowsHide: boolean; timeout: number; maxBuffer: number;
}) => Promise<{ stdout: string }>;

const trustedSids = new Set([
  'S-1-5-32-544', // BUILTIN Administrators
  'S-1-5-18', // SYSTEM
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // TrustedInstaller
]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Evaluate raw Windows DACL records without account-name lookup or effective-user assumptions.
 * Unknown rights, null DACLs and unsupported ACE types cannot establish protection.
 */
export function windowsAclProtected(entries: unknown, expectedCount: number, lastIsFile: boolean): boolean {
  return Array.isArray(entries) && entries.length === expectedCount && entries.every((entry, index) =>
    record(entry) && typeof entry.owner === 'string' && trustedSids.has(entry.owner)
    && Array.isArray(entry.aces) && entry.aces.every((ace: unknown) => {
      if (!record(ace) || typeof ace.sid !== 'string' || typeof ace.mask !== 'number'
        || !Number.isInteger(ace.mask) || ace.mask < -0x80000000 || ace.mask > 0x7fffffff
        || typeof ace.flags !== 'number' || !Number.isInteger(ace.flags) || ace.flags < 0 || ace.flags > 0xff) return false;
      if (ace.qualifier !== 'AccessAllowed' && ace.qualifier !== 'AccessDenied') return false;
      // INHERIT_ONLY applies to descendants, not to this object.
      if ((ace.flags & 0x08) !== 0) return true;
      if (ace.qualifier === 'AccessDenied') return true;
      // Read/traverse rights only on the file. Directories may also grant add-file,
      // add-subdirectory, write-EA and write-attributes, but not deletion or control rights.
      const allowed = lastIsFile && index === expectedCount - 1 ? 0xA01200A9 : 0xA01201BF;
      return (ace.mask & ~allowed) === 0 || trustedSids.has(ace.sid);
    }));
}

/** The caller supplies the application's installed asset root, never a workspace path.
 * The helper uses the OS CommonApplicationData known folder and Windows security descriptors.
 */
export function windowsAdminPolicyAdapter(applicationRoot: string, runner: WindowsPolicyRunner = run): AdminPolicyAdapter {
  async function invoke(operation: 'folder' | 'acl', paths?: readonly string[]): Promise<string> {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !isAbsolute(systemRoot) || !isAbsolute(applicationRoot)) throw new Error('Windows system location unavailable');
    const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = join(applicationRoot, helperPin.path);
    // Execute the fixed installed helper as command text, not as a script file.
    // The only arguments are the fixed operation and base64 data (never path text).
    const bytes = await readFile(script);
    if (createHash('sha256').update(bytes).digest('hex') !== helperPin.sha256) {
      throw new Error('Installed admin-policy helper differs from the reviewed bytes');
    }
    const helper = bytes.toString('utf8');
    const command = `${WINDOWS_POWERSHELL_MODULE_PATH_PREAMBLE}\n& {\n${helper}\n}`;
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command, '-Operation', operation];
    if (paths) args.push('-PathsBase64', Buffer.from(JSON.stringify(paths), 'utf8').toString('base64'));
    const { stdout } = await runner(executable, args, { windowsHide: true, timeout: operation === 'folder' ? 15_000 : 5000, maxBuffer: 64 * 1024 });
    return stdout.trim();
  }

  const probe: PolicyOwnershipProbe = async entries => windowsAclProtected(
    JSON.parse(await invoke('acl', entries.map(entry => entry.path))), entries.length,
    entries[entries.length - 1].stat.isFile(),
  );
  // Injected runners have their own synthetic folder; production shares the resolved
  // OS known folder across adapter instances in this process.
  const lookup: FolderLookup = runner === run ? machineFolder : { failures: 0, retryAt: 0 };
  let reader: AdminPolicyAdapter | undefined;
  let fallback: PolicyRead | undefined;
  function folder(backgroundPoll: boolean): Promise<string> {
    if (!lookup.pending || (backgroundPoll && lookup.failures > 0 && performance.now() >= lookup.retryAt)) {
      // Mark the retry as in flight before starting it, so concurrent readers
      // share the same promise rather than launching another process.
      lookup.retryAt = Infinity;
      lookup.pending = invoke('folder').then(encoded => {
        const base = Buffer.from(encoded, 'base64').toString('utf8');
        if (!base || !isAbsolute(base) || base.startsWith('\\\\')) throw new Error('Invalid machine folder');
        lookup.failures = 0;
        lookup.retryAt = 0;
        return base;
      }).catch(error => {
        const delay = FOLDER_RETRY_MS[Math.min(lookup.failures, FOLDER_RETRY_MS.length - 1)];
        lookup.failures = Math.min(lookup.failures + 1, FOLDER_RETRY_MS.length);
        lookup.retryAt = performance.now() + delay;
        throw error;
      });
    }
    return lookup.pending;
  }
  return {
    async read(reverify = false, backgroundPoll = false) {
      try {
        if (!reader) {
          const path = policyPathUnder(await folder(backgroundPoll));
          // The shared reader lstats the chain before invoking the ACL probe.
          reader = createFilePolicyAdapter(path, parse(path).root, probe);
          fallback = undefined;
        }
        return await reader.read(reverify);
      } catch {
        // The fallback path comes from the environment and only decides whether
        // to warn. It cannot grant anything or establish verified removal.
        // Decisions reuse the last fallback observation; polls update presence even
        // while waiting for the next eligible folder retry.
        if (!reader && !backgroundPoll && fallback) return fallback;
        const base = process.env.ProgramData;
        if (base && isAbsolute(base) && !base.startsWith('\\\\')) {
          const path = policyPathUnder(base);
          // The shared reader lstats the entire chain; a probe that always
          // fails cannot read policy bytes or verify absence.
          return fallback = await createFilePolicyAdapter(path, parse(path).root, async () => false).read();
        }
        return fallback = { kind: 'unverifiable', reason: 'Windows machine policy location or access could not be verified' };
      }
    },
  };
}

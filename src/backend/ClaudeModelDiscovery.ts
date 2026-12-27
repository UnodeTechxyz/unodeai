import { spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { claudeInitializeModels, type ClaudeInventoryModel } from '../models/ClaudeModelInventory';
import { isPathInsideOrEqual } from './pathContainment';
import { terminateChildProcessTree } from './processTree';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const requestId = 'unode-model-inventory';

interface ClaudeModelDiscoveryOptions {
  executable: string;
  neutralParent: string;
  workspaceRoots: readonly string[];
  env?: NodeJS.ProcessEnv;
  isCurrent(): boolean;
  spawn?: typeof nodeSpawn;
  stop?: typeof terminateChildProcessTree;
  timeoutMs?: number;
}

/** A disposable native stream-json process. Nothing from its diagnostic channels is forwarded. */
export async function discoverClaudeModels(options: ClaudeModelDiscoveryOptions): Promise<ClaudeInventoryModel[]> {
  let cwd: string | undefined;
  let child: ReturnType<typeof nodeSpawn> | undefined;
  try {
    await fs.mkdir(options.neutralParent, { recursive: true });
    const parent = await fs.realpath(options.neutralParent);
    const roots = await Promise.all(options.workspaceRoots.map(root => fs.realpath(root).catch(() => root)));
    if (roots.some(root => isPathInsideOrEqual(root, parent))) return [];
    for (let cursor = parent; ; cursor = path.dirname(cursor)) {
      if (await fs.lstat(path.join(cursor, '.git')).then(() => true, () => false)) return [];
      if (path.dirname(cursor) === cursor) break;
    }
    cwd = await fs.mkdtemp(path.join(parent, 'models-'));
    if (!options.isCurrent()) return [];
    child = (options.spawn ?? nodeSpawn)(options.executable, [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--strict-mcp-config', '--tools', '',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}',
    ], { cwd, env: options.env, shell: false, windowsHide: true, stdio: 'pipe' });
    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr) return [];
    return await new Promise<ClaudeInventoryModel[]>(resolve => {
      const done = (models: ClaudeInventoryModel[] = []) => {
        clearTimeout(timer);
        stdout.removeListener('data', read);
        stdout.resume();
        resolve(models);
      };
      const timer = setTimeout(done, options.timeoutMs ?? 10_000);
      let bytes = 0;
      let pending = '';
      const read = (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_OUTPUT_BYTES) return done();
        const lines = (pending + chunk).split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          let models: ClaudeInventoryModel[] | undefined;
          try { models = claudeInitializeModels(JSON.parse(line), requestId); } catch { continue; }
          if (models) return done(models);
        }
      };
      stdin.on('error', () => done());
      stdout.setEncoding('utf8').on('data', read);
      stderr.resume();
      child!.once('error', () => done());
      child!.once('close', () => done());
      // Keep stdin open so the CLI can respond. The only input is this control request.
      stdin.write(JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }) + '\n');
    });
  } catch {
    return [];
  } finally {
    if (child) await (options.stop ?? terminateChildProcessTree)(child).catch(() => undefined);
    if (cwd) await fs.rmdir(cwd).catch(() => undefined);
  }
}

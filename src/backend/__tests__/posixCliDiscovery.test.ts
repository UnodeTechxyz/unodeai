import { chmodSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverClaudeCliCandidates } from '../cliRuntime';
import { discoverCodexCliCandidates } from '../codexCliPath';
import { hostExecutablePhysicalIdentity } from '../../security/HostExecutableResolver';

describe('POSIX CLI discovery', () => {
  it.each(['claude', 'codex'] as const)('lists %s in absolute PATH order, then bounded known locations, deduped by physical identity', (name) => {
    const home = '/fixture home';
    const env = Object.freeze({ PATH: '/first bin:relative::/no-exec:/alias:/second:/custom/bin', HOME: '/wrong-home', npm_config_prefix: '/wrong-prefix' });
    const identities = new Map([
      [`/first bin/${name}`, '1:1'],
      [`/alias/${name}`, '1:1'],
      [`/second/${name}`, '1:2'],
      [`/custom/bin/${name}`, '1:3'],
      [`/usr/local/bin/${name}`, '1:4'],
      [`/opt/homebrew/bin/${name}`, '1:5'],
      [`${home}/.local/bin/${name}`, '1:6'],
      [`${home}/.npm-global/bin/${name}`, '1:7'],
      [`${home}/.volta/bin/${name}`, '1:8'],
      [`${home}/.asdf/shims/${name}`, '1:9'],
      [`${home}/.nvm/versions/node/v22.20.0/bin/${name}`, '1:10'],
      [`${home}/.nvm/versions/node/v20.1.0/bin/${name}`, '1:11'],
      [`/wrong-home/.local/bin/${name}`, '1:12'],
      [`/wrong-prefix/bin/${name}`, '1:13'],
      [`relative/${name}`, '1:14'],
      [`/electron/lib/node_modules/@anthropic-ai/claude-code/bin/claude`, '1:15'],
    ]);
    const probes: string[] = [];
    const fs = {
      exists(file: string) { probes.push(file); return identities.has(file) || file === `/no-exec/${name}`; },
      executableIdentity(file: string) { return identities.get(file); },
      readDir(folder: string) {
        return folder === `${home}/.nvm/versions/node` ? ['v20.1.0', '..', 'v22.20.0', 'not-a-version'] : [];
      },
    };
    const found = name === 'claude' ? discoverClaudeCliCandidates(env, 'darwin', fs, '/electron/bin/Code', home)
      : discoverCodexCliCandidates(env, 'darwin', fs, home);
    expect(found.map(item => item.path)).toEqual([...identities.keys()].filter(file => !/alias|wrong-|^relative|electron/.test(file)));
    expect(found.slice(0, 3).map(item => item.source)).toEqual(['PATH', 'PATH', 'PATH']);
    expect(probes).not.toContain(`relative/${name}`);
    expect(probes.some(file => file.includes('not-a-version') || file.includes('wrong-prefix') || file.includes('electron'))).toBe(false);
    expect(env.PATH).toBe('/first bin:relative::/no-exec:/alias:/second:/custom/bin');
  });

  it('deduplicates a hardlink to a host executable by physical identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'unode-cli hardlink '));
    try {
      const suffix = process.platform === 'win32' ? '.exe' : '';
      const program = join(root, `codex${suffix}`);
      const alias = join(root, `alias${suffix}`);
      writeFileSync(program, 'fixture only', { mode: 0o755 });
      linkSync(program, alias);
      const identity = hostExecutablePhysicalIdentity(program);
      expect(identity).toBeDefined();
      expect(hostExecutablePhysicalIdentity(alias)).toBe(identity);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.runIf(process.platform !== 'win32')('uses execute permission and real physical identity for a symlink and hardlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'unode-cli identity '));
    try {
      const program = join(root, 'codex');
      const alias = join(root, 'alias');
      const hard = join(root, 'hard');
      writeFileSync(program, 'fixture only');
      chmodSync(program, 0o644);
      expect(hostExecutablePhysicalIdentity(program)).toBeUndefined();
      chmodSync(program, 0o755);
      symlinkSync(program, alias);
      linkSync(program, hard);
      const identity = hostExecutablePhysicalIdentity(program);
      expect(identity).toBeDefined();
      expect(hostExecutablePhysicalIdentity(alias)).toBe(identity);
      expect(hostExecutablePhysicalIdentity(hard)).toBe(identity);
      expect(hostExecutablePhysicalIdentity(root)).toBeUndefined();
      expect(hostExecutablePhysicalIdentity(join(root, 'missing'))).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

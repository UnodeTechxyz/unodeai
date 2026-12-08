import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { mergeEnvironment, environmentValue } from '../mergeEnvironment';

describe('shared child environment', () => {
  it('keeps first Windows spelling and takes the last value, including empty and undefined', () => {
    const base = Object.freeze({ Path: 'host', Remove: 'host', EMPTY: 'host', Keep: 'same' });
    const overlay = Object.freeze({ PATH: 'agent', REMOVE: undefined, empty: '', New: 'new' });
    const result = mergeEnvironment('win32', base, overlay, undefined, { path: 'last' });
    expect(Object.entries(result)).toEqual([['Path', 'last'], ['Remove', undefined], ['EMPTY', ''], ['Keep', 'same'], ['New', 'new']]);
    expect(environmentValue(result, 'PATH', 'win32')).toBe('last');
    expect(base.Path).toBe('host');
    expect(overlay.PATH).toBe('agent');
  });

  it('keeps exact POSIX names and does not change the process environment', () => {
    const before = { ...process.env };
    for (const platform of ['linux', 'darwin'] as const) {
      const result = mergeEnvironment(platform, { Path: 'host', Remove: 'host' }, { PATH: '', Remove: undefined });
      expect(Object.entries(result)).toEqual([['Path', 'host'], ['Remove', undefined], ['PATH', '']]);
      expect(environmentValue(result, 'path', platform)).toBeUndefined();
      const copied = mergeEnvironment(platform, process.env, { UNODE_A1_TEST_ONLY: 'synthetic' });
      expect(copied).not.toBe(process.env);
      expect(process.env).toEqual(before);
    }
  });

  it('keeps terminal null as a removal instruction and does not resurrect a removal', () => {
    expect(mergeEnvironment('win32', { Path: 'host' }, { PATH: null }, {})).toEqual({ Path: null });
    expect(mergeEnvironment('linux', { Path: 'host' }, { PATH: null })).toEqual({ Path: 'host', PATH: null });
  });

  it.runIf(process.platform === 'win32')('delivers one effective override to a real Windows child', () => {
    const env = mergeEnvironment('win32', { UNODE_A1_KEY: 'host', UNODE_A1_REMOVE: 'host' },
      { unode_a1_key: 'override', unode_a1_remove: undefined, UNODE_A1_EMPTY: '' });
    const child = spawnSync(process.execPath, ['-e', "console.log(JSON.stringify(Object.entries(process.env).filter(([k]) => k.startsWith('UNODE_A1_'))))"], { env, encoding: 'utf8', windowsHide: true });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout).sort()).toEqual([['UNODE_A1_EMPTY', ''], ['UNODE_A1_KEY', 'override']]);
  });
});

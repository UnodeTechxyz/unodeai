import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { CliSelectionGeneration, cliUpdateRow, runningVersion, type CliSelection } from '../CliUpdateSettings';
import type { PolicyEntry } from '../../backend/cliCompatibilityPolicy';
import type { CliRuntimeProvider } from '../../backend/cliRuntime';

const program = join('fixture', 'cli');
const selection: CliSelection = { program, settingValue: program, origin: 'configured', source: 'chosen file', identity: 'A', policy: 'Manual' };
const row = (overrides: Partial<Parameters<typeof cliUpdateRow>[0]> = {}) => cliUpdateRow({ provider: 'claude-cli', selection, generation: 1, editing: false, running: [], ...overrides });

describe('S2 CLI update rows', () => {
  it('discards a delayed check after selection changes and changes back', async () => {
    const generations = new CliSelectionGeneration();
    const first = generations.observe('A');
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    const accepted = pending.then(() => generations.matches(first, 'A'));
    generations.observe('B');
    generations.observe('A');
    resolve();
    expect(await accepted).toBe(false);
    const second = generations.observe('A');
    expect(generations.matches(second, 'A')).toBe(true);
    generations.invalidate();
    expect(generations.matches(second, 'A')).toBe(false);
  });
  it('keeps running version from the pin when a newer program is installed', () => {
    const old = runningVersion({ pinVersion: 1, mode: 'external', provider: 'claude-cli', executable: program, closureDigest: 'a'.repeat(64), version: '1.0.0' });
    const view = row({ selection: { ...selection, installed: { version: '2.0.0', at: 'installed', source: 'fixture' } }, running: [{ name: 'Agent', version: old, at: 'started', source: 'pin' }] });
    expect(view.installed).toMatchObject({ version: '2.0.0', at: 'installed' });
    expect(view.running).toEqual([{ name: 'Agent', version: '1.0.0', at: 'started', source: 'pin' }]);
    expect(view.checked?.version).toBeUndefined();
    expect(runningVersion(undefined)).toBeUndefined();
    expect(runningVersion({ pinVersion: 1, mode: 'external', provider: 'claude-cli', executable: program, closureDigest: 'a'.repeat(64), version: 'not-yet-checked' })).toBeUndefined();
  });
  it('never calls unknown versions current', () => {
    const view = row({ official: { version: '3.0.0', checkedAt: 'official' } });
    expect(view.state).toBe('unknown');
    expect(view.installed?.version).toBeUndefined();
    expect(view.checked?.at).toBeUndefined();
  });
  it('only offers external instructions for an external program and not during selection editing', () => {
    for (const provider of ['claude-cli', 'codex-cli'] as CliRuntimeProvider[]) {
      expect(row({ provider }).instructions).toContain('does not know how');
      expect(row({ provider, selection: { ...selection, source: 'VS Code extension' } }).instructions).toContain('Update the extension');
      expect(row({ provider, selection: { ...selection, source: 'npm global install' } }).instructions).toContain('npm');
      expect(row({ provider, selection: { ...selection, managed: true } }).canUpdate).toBe(false);
      expect(row({ provider, editing: true }).canUpdate).toBe(false);
      expect(row({ provider, selection: { ...selection, program: undefined } }).canUpdate).toBe(false);
    }
    expect(row({ selection: { ...selection, source: 'native installer' } }).instructions).toContain('Update that program itself');
  });
  it('keeps official and qualified versions and times separate', () => {
    const view = row({ official: { version: '3.0.0', checkedAt: 'official time' }, supported: { version: '2.0.0', qualifiedAt: 'qualification time' } as PolicyEntry });
    expect(view.latestOfficial).toMatchObject({ version: '3.0.0', at: 'official time' });
    expect(view.latestSupported).toMatchObject({ version: '2.0.0', at: 'qualification time' });
    expect(row({ official: { version: '3.0.0', checkedAt: 'official time' } }).latestSupported.version).toBeUndefined();
  });
  it('shows pending approval and failure without relabeling the installed program', () => {
    const managed: CliSelection = { ...selection, managed: true, installed: { version: '1.0.0', source: 'store' }, policy: 'Off (manual checks and updates)', managedCard: { title: 'Set up', state: 'verified', lines: ['2.0.0 awaits your OK'], actions: [{ action: 'review', label: 'Review' }] } };
    expect(row({ provider: 'codex-cli', selection: managed })).toMatchObject({ policy: managed.policy, state: 'pending next start / review', installed: { version: '1.0.0' }, canUpdate: false });
    expect(row({ selection: { ...managed, managedCard: { ...managed.managedCard!, state: 'failed', actions: [{ action: 'update-now', label: 'Update now' }] } } })).toMatchObject({ state: 'failed', installed: { version: '1.0.0' } });
  });
});

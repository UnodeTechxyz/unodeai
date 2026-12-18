import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { runExternalCodexGateProbe } from '../codexGateProbe';
import { removeTestFolder } from './support/removeTestFolder';

it('keeps the CLI reason when the external Codex check exits before ready', async () => {
  const reason = "config.toml:220:23: unknown configuration field computer_use.windows.always_allowed_app_ids";
  const dir = mkdtempSync(path.join(tmpdir(), 'unode-codex-start-failure-'));
  const log = path.join(dir, 'log.jsonl');
  const control = path.join(dir, 'control.json');
  const script = path.join(__dirname, 'fixtures', 'fakeCodexCli.cjs');
  const pids: Array<number | undefined> = [];
  writeFileSync(control, JSON.stringify({ log, appServer: { startupStderr: reason } }));
  try {
    const result = await runExternalCodexGateProbe({
      executable: process.execPath, probeCwd: dir, workspaceRoots: [], agentEnv: {},
    }, {
      spawn: (_command, args, options) => spawn(process.execPath, [script, control, ...args], options),
      onSpawned: pid => pids.push(pid),
    });
    expect(result).toMatchObject({ result: 'stop-unconfirmed', endedBeforeStop: true, version: '0.163.0',
      detail: expect.stringContaining('the program had already ended before the stop'),
      startupFailure: 'Codex CLI 0.163.0 could not start: ' + reason + '\n'
        + 'Fix the problem it names, or choose another Codex CLI in Settings \u2192 Providers \u2192 Codex CLI \u2192 Choose program\u2026' });
    expect(result).not.toHaveProperty('confirmStopped');
    const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events.map(event => event.argv?.[0])).toEqual(['--version', 'login', 'app-server']);
  } finally {
    removeTestFolder(dir, pids);
  }
});

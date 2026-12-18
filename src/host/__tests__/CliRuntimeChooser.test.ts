import { describe, expect, it } from 'vitest';
import {
  chooseCliRuntime,
  type CliPickItem,
  type CliProgramFacts,
  type CliRuntimeCheck,
  type CliRuntimeChooserPort,
  type CliRuntimeConfirmation,
  type CurrentCliRuntime,
  type PreparedCliRuntime,
} from '../CliRuntimeChooser';

// The design these tests realise (v0.9.97): Check / choose CLI is pick → prepare → static facts → confirm (the
// dialog) → probe → record. The pick in the file dialog is not consent to run the program: nothing of it starts
// before the confirmation, "Not now" starts nothing, the compatibility check runs only after the OK, and the adoption
// record is written only after it passed. `verifyCodexCli` (the port's `check`) runs only for a qualified or adopted
// program, and only after the OK.


/** An editor whose answers the test gives, recording every effect. `check` and `probe` are the only starts. */
function editor(options: {
  current?: CurrentCliRuntime;
  pick?: (items: CliPickItem[]) => CliPickItem | undefined;
  browse?: string;
  prepare?: (path: string) => PreparedCliRuntime;
  facts?: (prepared: PreparedCliRuntime, call: number) => CliProgramFacts | Error;
  version?: string | Error;
  confirm?: boolean;
  running?: number;
  checks?: CliRuntimeCheck[];
  latest?: { version?: string; note: string };
} = {}) {
  /** The identity each program file has now; the test changes it to model a launcher pointed elsewhere. */
  const stamps = new Map<string, string>();
  const stampOf = (program: string) => stamps.get(program) ?? `stamp of ${program}`;
  const did: string[] = [];
  const reports: Array<[string, string]> = [];
  let factCalls = 0;
  const state = {
    current: options.current ?? { program: 'C:\\old\\claude.cmd', origin: 'legacy' as const, source: 'npm global install' as const, settingValue: '' },
    blocked: false,
    listed: [] as CliPickItem[],
    placeHolder: '',
    onFacts: undefined as (() => void) | undefined,
    onStart: undefined as (() => void) | undefined,
    confirmed: undefined as undefined | CliRuntimeConfirmation,
  };
  const port: CliRuntimeChooserPort = {
    current: () => state.current,
    latest: async () => options.latest ?? { note: 'The latest Claude CLI version was not looked up.' },
    candidates: () => {
      did.push('list');
      return [
        { path: 'C:\\old\\claude.cmd', source: 'npm global install', route: 'npm-cmd' },
        { path: 'C:\\new\\claude.exe', source: 'native installer', route: 'native' },
      ];
    },
    lastCheck: (program) => (options.checks ?? []).find((check) => check.program === program),
    pick: async (items, placeHolder) => {
      state.listed = items;
      state.placeHolder = placeHolder;
      return options.pick ? options.pick(items) : items.find((item) => item.kind === 'candidate' && !item.current);
    },
    browse: async () => options.browse,
    prepare: (chosen) => {
      did.push(`prepare ${chosen}`);
      return options.prepare ? options.prepare(chosen) : { settingValue: chosen, program: chosen, route: 'native', source: 'native installer', stamp: stampOf(chosen) };
    },
    facts: async (prepared) => {
      factCalls += 1;
      did.push(`facts ${prepared.program}`);
      state.onFacts?.();
      const facts = options.facts?.(prepared, factCalls) ?? { verdict: 'external', closureDigest: 'digest-1', version: '2.1.301' };
      if (facts instanceof Error) throw facts;
      return facts;
    },
    diagnose: (prepared) => { did.push('diagnose ' + prepared.program); state.onStart?.(); if (options.version instanceof Error) throw options.version; },
    confirm: async (question) => {
      state.confirmed = question;
      did.push(`confirm ${question.kind} ${question.next.program}`);
      return options.confirm ?? true;
    },
    persist: async (value) => { did.push(`persist ${value}`); },
    blocked: () => state.blocked,
    runningAgents: () => options.running ?? 0,
    report: (kind, message) => { reports.push([kind, message]); },
    now: () => new Date('2026-10-18T12:00:00Z'),
    samePath: (a, b) => a.toLowerCase() === b.toLowerCase(),
  };
  const starts = () => did.filter((step) => step.startsWith('START'));
  /** Every start came after the confirmation (and there was one). */
  const startedOnlyAfterConfirm = () => {
    const confirm = did.findIndex((step) => step.startsWith('confirm'));
    return confirm >= 0 && did.every((step, index) => !step.startsWith('START') || index > confirm);
  };
  return { port, did, reports, state, stamps, starts, startedOnlyAfterConfirm };
}

const externalFacts = (digest = 'digest-1'): CliProgramFacts => ({ verdict: 'external', closureDigest: digest });

describe('Check / choose CLI: nothing starts before the confirmation (v0.9.97)', () => {
  it('lists the current program first and the others without starting any of them', async () => {
    const e = editor({ pick: () => undefined });
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.did).toEqual(['list']);
    expect(e.state.placeHolder).toMatch(/Not installed\? See Install help on the card\.$/);
    expect(e.state.listed.map((item) => item.kind === 'candidate' ? [item.path, item.current] : ['browse'])).toEqual([
      ['C:\\old\\claude.cmd', true],
      ['C:\\new\\claude.exe', false],
      ['browse'],
    ]);
  });

  it('deduplicates physical aliases across discovery sources without changing the saved selection', async () => {
    const e = editor({ current: { program: '/selected/claude', origin: 'configured', settingValue: '/selected/claude' }, pick: () => undefined });
    e.port.candidates = () => [
      { path: '/alias/claude', source: 'PATH', route: 'native' },
      { path: '/first/claude', source: 'PATH', route: 'native' },
      { path: '/extension/claude', source: 'VS Code extension', route: 'native' },
    ];
    const identity = (file: string) => file === '/alias/claude' ? '/selected/claude' : file === '/extension/claude' ? '/first/claude' : file;
    e.port.sameCandidate = (a, b) => identity(a) === identity(b);
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.state.listed.map(item => item.kind === 'candidate' ? item.path : 'browse')).toEqual(['/selected/claude', '/first/claude', 'browse']);
    expect(e.did).toEqual([]);
  });

  it('selects unknown bytes after source confirmation, then schedules diagnostics', async () => {
    const e = editor({ facts: () => externalFacts(), running: 2 });
    expect(await chooseCliRuntime('claude-cli', e.port)).toMatchObject({ changed: true, version: 'not-yet-checked' });
    expect(e.state.confirmed).toMatchObject({ kind: 'use', next: { facts: { verdict: 'external' } } });
    expect(e.did.at(-2)).toMatch(/^persist /);
    expect(e.did.at(-1)).toMatch(/^diagnose /);
  });

  it('starts nothing, records nothing and saves nothing on "Not now"', async () => {
    for (const facts of [externalFacts(), undefined]) {
      const e = editor({ confirm: false, ...(facts ? { facts: () => facts } : {}) });
      expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
      expect(e.starts()).toEqual([]);
      expect(e.did.at(-1)).toMatch(/^confirm /);
      expect(e.did.some((step) => /^(adopt|record|persist)/.test(step))).toBe(false);
    }
  });

  it('checks the already selected source without a new confirmation or version approval', async () => {
    const e = editor({ facts: () => externalFacts(), pick: items => items.find(item => item.kind === 'candidate' && item.current) });
    expect(await chooseCliRuntime('claude-cli', e.port)).toMatchObject({ changed: false, version: 'not-yet-checked' });
    expect(e.state.confirmed).toBeUndefined();
    expect(e.did.at(-1)).toMatch(/^diagnose /);
    expect(e.did.some(step => step.startsWith('persist'))).toBe(false);
  });

  it('an unavailable diagnostic cannot prevent persisting either source', async () => {
    for (const provider of ['claude-cli', 'codex-cli'] as const) {
      const e = editor({ facts: () => externalFacts(), version: new Error('unavailable') });
      expect(await chooseCliRuntime(provider, e.port)).toMatchObject({ changed: true });
      expect(e.did.at(-2)).toMatch(/^persist /);
    }
  });

  it('starts nothing when the program\'s files changed while the user decided', async () => {
    const e = editor({ facts: (_prepared, call) => externalFacts(call === 1 ? 'digest-1' : 'digest-2') });
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.starts()).toEqual([]);
    expect(e.reports.at(-1)).toEqual(['warning', 'The files of the Claude CLI program at C:\\new\\claude.exe changed while you decided. Nothing was started; check it again.']);
    const qualifiedNow = editor({ facts: (_prepared, call) => (call === 1 ? externalFacts() : { verdict: 'blocked-bad', closureDigest: 'digest-1', reason: 'bad' }) });
    expect(await chooseCliRuntime('claude-cli', qualifiedNow.port)).toBeUndefined();
    expect(qualifiedNow.starts()).toEqual([]);
  });

  it('starts nothing and asks nothing for a program a release marked bad where Run anyway cannot be recorded, or one it refuses to read', async () => {
    const bad = editor({ facts: () => ({ verdict: 'blocked-bad', closureDigest: 'd', reason: 'it skips the approval gate' }) });
    expect(await chooseCliRuntime('codex-cli', bad.port)).toBeUndefined();
    expect(bad.did.some((step) => step.startsWith('confirm') || step.startsWith('START'))).toBe(false);
    expect(bad.reports.at(-1)?.[1]).toMatch(/marked this version bad \(it skips the approval gate\)\. Nothing was started\./);

    const inStore = editor({ facts: () => new Error('The program is inside UnodeAi\'s CLI store, where only managed Codex runs.') });
    expect(await chooseCliRuntime('codex-cli', inStore.port)).toBeUndefined();
    expect(inStore.did.some((step) => step.startsWith('confirm') || step.startsWith('START'))).toBe(false);
    expect(inStore.reports.at(-1)?.[1]).toMatch(/inside UnodeAi's CLI store.*Nothing was started\./);
  });

  it('changes nothing when the program cannot be used or its check fails', async () => {
    const refused = editor({ prepare: () => { throw new Error('inside workspace-owned path'); } });
    expect(await chooseCliRuntime('claude-cli', refused.port)).toBeUndefined();
    expect(refused.did).toEqual(['list', 'prepare C:\\new\\claude.exe']);
    expect(refused.reports[0]).toEqual(['warning', expect.stringContaining('workspace-owned')]);

    const failed = editor({ version: new Error('diagnostic failed') });
    expect(await chooseCliRuntime('claude-cli', failed.port)).toMatchObject({ changed: true });
  });

  it('asks nothing when the setting changed while the program was read, and saves nothing when it changed during the check', async () => {
    const reading = editor();
    reading.state.onFacts = () => { reading.state.current = { ...reading.state.current, settingValue: 'C:\\other\\claude.exe' }; };
    expect(await chooseCliRuntime('claude-cli', reading.port)).toBeUndefined();
    expect(reading.did.some((step) => step.startsWith('confirm') || step.startsWith('START'))).toBe(false);
    expect(reading.reports.at(-1)?.[1]).toMatch(/Claude CLI setting changed during the lookup/);

    const checking = editor();
    checking.port.confirm = async () => { checking.state.current = { ...checking.state.current, settingValue: 'changed' }; return true; };
    expect(await chooseCliRuntime('claude-cli', checking.port)).toBeUndefined();
    expect(checking.did.some(step => step.startsWith('persist'))).toBe(false);
  });

  it('does nothing more once the window is closing or the workspace changed', async () => {
    const reading = editor();
    reading.state.onFacts = () => { reading.state.blocked = true; };
    expect(await chooseCliRuntime('codex-cli', reading.port)).toBeUndefined();
    expect(reading.did.some((step) => /^(confirm|START|record|persist)/.test(step))).toBe(false);

    const confirming = editor();
    confirming.port.confirm = async () => { confirming.state.blocked = true; return true; };
    expect(await chooseCliRuntime('codex-cli', confirming.port)).toBeUndefined();
    expect(confirming.did.some(step => step.startsWith('persist') || step.startsWith('diagnose'))).toBe(false);
  });

  // v0.9.105 (P6, the Owner's decision of 2026-11-16): a field picker listed Codex 0.165 above 0.169. A checked program
  // is listed by version, newest first, whether or not it is the current one; an unchecked one keeps its place after.
  it('lists checked programs newest first, the current one included, and unchecked ones after them in their order', async () => {
    const checks = [
      { provider: 'claude-cli' as const, program: 'C:\\old\\claude.cmd', version: '2.1.209', checkedAt: '2026-10-18T09:30:00.000Z', stamp: 's' },
      { provider: 'claude-cli' as const, program: 'C:\\new\\claude.exe', version: '2.1.301', checkedAt: '2026-10-18T09:31:00.000Z', stamp: 's' },
    ];
    const both = editor({ checks, pick: () => undefined });
    await chooseCliRuntime('claude-cli', both.port);
    expect(both.state.listed.map((item) => item.kind === 'candidate' ? [item.path, item.current] : ['browse'])).toEqual([
      ['C:\\new\\claude.exe', false],
      ['C:\\old\\claude.cmd', true],
      ['browse'],
    ]);
    expect(both.state.listed[1]).toMatchObject({ label: expect.stringContaining('Current') });
    // Only the current one checked: it stays first; the unchecked one follows, as found.
    const one = editor({ checks: [checks[0]], pick: () => undefined });
    await chooseCliRuntime('claude-cli', one.port);
    expect(one.state.listed.map((item) => item.kind === 'candidate' ? item.path : 'browse')).toEqual(['C:\\old\\claude.cmd', 'C:\\new\\claude.exe', 'browse']);
    // Only the other one checked: the checked one comes first.
    const other = editor({ checks: [checks[1]], pick: () => undefined });
    await chooseCliRuntime('claude-cli', other.port);
    expect(other.state.listed.map((item) => item.kind === 'candidate' ? item.path : 'browse')).toEqual(['C:\\new\\claude.exe', 'C:\\old\\claude.cmd', 'browse']);
  });

  it('shows the latest published version, marks older programs, and says when a checked one is older', async () => {
    const latest = { version: '2.1.302', note: 'Latest published on npm: Claude CLI 2.1.302.' };
    const checks = [{ provider: 'claude-cli' as const, program: 'C:\\old\\claude.cmd', version: '2.1.209', checkedAt: '2026-10-18T09:30:00.000Z', stamp: 's' }];
    const current = editor({
      latest, checks, pick: (items) => items.find((item) => item.kind === 'candidate' && item.current),
      facts: () => ({ verdict: 'external', closureDigest: 'd', version: '2.1.209' }),
    });
    expect(await chooseCliRuntime('claude-cli', current.port)).toMatchObject({ program: 'C:\\old\\claude.cmd', version: '2.1.209', changed: false, latest: '2.1.302' });
    expect(current.state.placeHolder).toMatch(/^Latest published on npm: Claude CLI 2\.1\.302\. Choose a Claude CLI to check\./);
    expect(current.state.listed[0]).toMatchObject({ description: '2.1.209 · checked 2026-10-18. Newer version: 2.1.302' });

    const newer = editor({ latest });
    expect(await chooseCliRuntime('claude-cli', newer.port)).toMatchObject({ program: 'C:\\new\\claude.exe', version: '2.1.301', changed: true, latest: '2.1.302' });
    expect(newer.state.confirmed?.latest).toBe('2.1.302');

    const current_ = editor({ latest, version: '2.1.302', facts: () => ({ verdict: 'external', closureDigest: 'd', version: '2.1.302' }) });
    await chooseCliRuntime('claude-cli', current_.port);
  });

  it('says why no latest version is shown, and still lists and checks as before', async () => {
    const e = editor({ latest: { note: 'The latest Claude CLI version was not looked up, because registry.npmjs.org is not allowed.' } });
    const choice = await chooseCliRuntime('claude-cli', e.port);
    expect(choice).toMatchObject({ program: 'C:\\new\\claude.exe', version: '2.1.301', changed: true });
    expect(choice).not.toHaveProperty('latest');
    expect(e.state.placeHolder).toMatch(/^The latest Claude CLI version was not looked up, because registry\.npmjs\.org is not allowed\. Choose/);
    expect(e.state.confirmed?.latest).toBeUndefined();
  });

  it('does nothing when the window closes during the lookup', async () => {
    const e = editor();
    e.port.latest = async () => { e.state.blocked = true; return { note: 'n' }; };
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.did).toEqual([]);
  });

  it('saves a stable launcher only if it still starts the program that was read and confirmed', async () => {
    // A launcher (a link, or the native installer's claude.exe) that resolves to a versioned program.
    const launcher = 'C:\\bin\\claude.exe';
    let target = 'C:\\versions\\A\\claude.exe';
    let refuse = false;
    const resolving = (onConfirm: () => void) => {
      const e = editor({
        pick: (items) => items.find((item) => item.kind === 'browse'),
        browse: launcher,
        prepare: (chosen) => {
          if (refuse) throw new Error('inside workspace-owned path');
          return { settingValue: chosen, program: target, route: 'native', source: 'native installer', stamp: e.stamps.get(target) ?? `stamp of ${target}` };
        },
      });
      e.port.confirm = async (question) => { e.did.push(`confirm ${question.next.program}`); onConfirm(); return true; };
      return e;
    };

    const unchanged = resolving(() => undefined);
    expect(await chooseCliRuntime('claude-cli', unchanged.port)).toMatchObject({ program: 'C:\\versions\\A\\claude.exe', changed: true });
    expect(unchanged.did).toContain(`persist ${launcher}`);

    const retargeted = resolving(() => { target = 'C:\\versions\\B\\claude.exe'; });
    expect(await chooseCliRuntime('claude-cli', retargeted.port)).toBeUndefined();
    expect(retargeted.did.some((step) => step.startsWith('persist') || step.startsWith('START'))).toBe(false);
    expect(retargeted.reports.at(-1)).toEqual(['warning',
      `The Claude CLI program at ${launcher} changed while you decided. It now starts C:\\versions\\B\\claude.exe. Nothing was saved; check it again.`]);

    target = 'C:\\versions\\A\\claude.exe';
    const replaced = resolving(() => { replaced.stamps.set(target, 'another file at the same path'); });
    expect(await chooseCliRuntime('claude-cli', replaced.port)).toBeUndefined();
    expect(replaced.did.some((step) => step.startsWith('persist') || step.startsWith('START'))).toBe(false);
    expect(replaced.reports.at(-1)).toEqual(['warning',
      `The Claude CLI program at ${launcher} changed while you decided. Nothing was saved; check it again.`]);

    const refused = resolving(() => { refuse = true; });
    expect(await chooseCliRuntime('claude-cli', refused.port)).toBeUndefined();
    expect(refused.did.some((step) => step.startsWith('persist') || step.startsWith('START'))).toBe(false);
    expect(refused.reports.at(-1)).toEqual(['warning', 'UnodeAi will not use that Claude CLI now: inside workspace-owned path Nothing was saved.']);
  });

  it('compares the program itself too, not only the identity the port reports', async () => {
    let target = 'C:\\versions\\A\\claude.exe';
    const e = editor({
      pick: (items) => items.find((item) => item.kind === 'browse'),
      browse: 'C:\\bin\\claude.exe',
      // An identity that names no path: two programs can share it.
      prepare: (chosen) => ({ settingValue: chosen, program: target, route: 'native', source: 'native installer', stamp: 'same identity' }),
    });
    e.port.confirm = async () => { target = 'C:\\versions\\B\\claude.exe'; return true; };
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.did.some((step) => step.startsWith('persist') || step.startsWith('START'))).toBe(false);
    expect(e.reports.at(-1)?.[1]).toMatch(/It now starts C:\\versions\\B\\claude\.exe\. Nothing was saved/);
  });

  it('schedules the exact static identity after selection', async () => {
    const e = editor({ facts: () => externalFacts('exact') });
    let digest: string | undefined;
    e.port.diagnose = (_prepared, facts) => { digest = facts.closureDigest; };
    await chooseCliRuntime('codex-cli', e.port);
    expect(digest).toBe('exact');
  });

  it('says that it checks the selected program in the background', async () => {
    for (const provider of ['claude-cli', 'codex-cli'] as const) {
      const e = editor({ pick: () => undefined });
      await chooseCliRuntime(provider, e.port);
      expect(e.state.placeHolder).toMatch(new RegExp(`Choose a ${provider === 'claude-cli' ? 'Claude' : 'Codex'} CLI to check\\. UnodeAi reads its files first, then checks the selected program in the background\\. Not installed\\? See Install help on the card\\.$`));
    }
    const claude = editor();
    await chooseCliRuntime('claude-cli', claude.port);
    expect(claude.state.confirmed?.startsAfterOk).toBe('background idle check');
  });

  it('checks a browsed file the same way, and nothing when browsing is cancelled', async () => {
    const browsed = editor({ pick: (items) => items.find((item) => item.kind === 'browse'), browse: 'D:\\portable\\claude.exe', facts: () => externalFacts() });
    await chooseCliRuntime('claude-cli', browsed.port);
    expect(browsed.startedOnlyAfterConfirm()).toBe(true);
    const cancelled = editor({ pick: (items) => items.find((item) => item.kind === 'browse') });
    expect(await chooseCliRuntime('claude-cli', cancelled.port)).toBeUndefined();
    expect(cancelled.did).toEqual(['list']);
  });

  it('saves the stable launcher, not the resolved target', async () => {
    const e = editor({ prepare: (chosen) => ({ settingValue: chosen, program: 'C:\\versions\\2.1.301\\claude.exe', route: 'native', source: 'native installer', stamp: 's' }) });
    await chooseCliRuntime('claude-cli', e.port);
    expect(e.did).toContain('persist C:\\new\\claude.exe');
  });

  it('shows a measured version beside a program, and says when none was measured', async () => {
    const e = editor({
      pick: () => undefined,
      checks: [{ provider: 'claude-cli', program: 'C:\\old\\claude.cmd', version: '2.1.209', checkedAt: '2026-10-17T08:00:00Z', stamp: 's' }],
    });
    await chooseCliRuntime('claude-cli', e.port);
    const described = e.state.listed.flatMap((item) => (item.kind === 'candidate' ? [item.description] : []));
    expect(described).toEqual(['2.1.209 · checked 2026-10-17', 'Version not checked yet.']);
  });
});

describe('v0.9.99 B17: a version a release marked bad gets a warning and Run anyway', () => {
  const badFacts = (runAnyway = false): CliProgramFacts => ({
    verdict: 'blocked-bad', closureDigest: 'bad-digest', reason: 'its tool gate does not load', version: '2.1.300',
    compatibilityPolicyId: '0.9.99-0#claude-cli/2.1.300/win32-x64', runAnyway,
  });
  function withRunAnyway(options: Parameters<typeof editor>[0]) {
    const e = editor(options);
    e.port.recordRunAnyway = async (prepared, facts) => { e.did.push(`run anyway ${prepared.program} ${facts.closureDigest} ${facts.compatibilityPolicyId}`); };
    return e;
  }

  it('records Run anyway before scheduling any diagnostic, without requiring a pass', async () => {
    const e = withRunAnyway({ facts: () => badFacts(), version: new Error('idle failed') });
    expect(await chooseCliRuntime('claude-cli', e.port)).toMatchObject({ changed: true });
    expect(e.did.findIndex(step => step.startsWith('run anyway'))).toBeGreaterThan(-1);
    expect(e.did.at(-1)).toMatch(/^diagnose /);
  });

  it('Not now saves nothing', async () => {
    const e = withRunAnyway({ facts: () => badFacts(), confirm: false });
    expect(await chooseCliRuntime('claude-cli', e.port)).toBeUndefined();
    expect(e.did.some(step => step.startsWith('run anyway') || step.startsWith('persist'))).toBe(false);
  });

  it('a program already run anyway and in use is reported with its warning, and nothing is started', async () => {
    const e = withRunAnyway({ facts: () => badFacts(true), pick: (items) => items.find((item) => item.kind === 'candidate' && item.current), current: { program: 'C:\\new\\claude.exe', origin: 'configured', source: 'native installer', settingValue: 'C:\\new\\claude.exe' } });
    expect(await chooseCliRuntime('claude-cli', e.port)).toMatchObject({ changed: false, version: '2.1.300' });
    expect(e.starts()).toEqual([]);
  });
});

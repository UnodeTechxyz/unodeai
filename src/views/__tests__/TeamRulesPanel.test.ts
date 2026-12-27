import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { readFile, writeFile } from 'fs/promises';
import { temporaryFolder, removeTemporaryFolders } from '../../backend/__tests__/pathSafetyFixtures';
import { bootWebviewScript, type WebviewElement } from './support/webviewBoot';

const panel = vi.hoisted(() => ({
  webview: { cspSource: 'fixture:', html: '', onDidReceiveMessage: vi.fn(), postMessage: vi.fn() },
  onDidDispose: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock('vscode', () => ({
  ViewColumn: { Active: 1 },
  window: { createWebviewPanel: () => panel, showInformationMessage: vi.fn(), showErrorMessage: vi.fn() },
}));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

import { window } from 'vscode';

import {
  defaultTeamRules,
  generatedTeamRoster,
  syncTeamRulesWithRoster,
  TEAM_ROSTER_END,
  TEAM_ROSTER_START,
  TEAM_RULES_PRESETS,
  rulesResetForKind,
  teamKindFromSkills,
  upsertGeneratedTeamRoster,
  BUILT_IN_PROTECTIONS,
  closeTeamRulesPanel,
  openTeamRulesPanel,
} from '../TeamRulesPanel';

afterEach(async () => {
  closeTeamRulesPanel();
  panel.webview.onDidReceiveMessage.mockClear();
  await removeTemporaryFolders();
});

it('does not render or attach message handlers if the panel closes while reading the rules file', async () => {
  const rulesFilePath = join(await temporaryFolder('unode-rule-dispose-'), 'rules.md');
  await writeFile(rulesFilePath, 'Saved team rules', 'utf8');
  const pending = openTeamRulesPanel({ rulesFilePath });
  panel.onDidDispose.mock.lastCall![0]();
  const writeClosed = vi.fn(() => { throw new Error('Webview is disposed'); });
  const html = Object.getOwnPropertyDescriptor(panel.webview, 'html')!;
  Object.defineProperty(panel.webview, 'html', { set: writeClosed });
  try {
    await expect(pending).resolves.toBeUndefined();
    expect(writeClosed).not.toHaveBeenCalled();
    expect(panel.webview.onDidReceiveMessage).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(panel.webview, 'html', html);
  }
});

it.each([
  { result: 'successful', error: undefined, message: 'Team policy and advisory guidance saved.' },
  { result: 'failed', error: new Error('Write failed.'), message: 'Could not save team rules: Write failed.' },
])('reports a $result Team Rules write after closing', async ({ error, message }) => {
  vi.clearAllMocks();
  const rulesFilePath = join(await temporaryFolder('unode-rule-save-close-'), 'rules.md');
  const onSaved = vi.fn();
  await openTeamRulesPanel({ rulesFilePath, onSaved });
  let resolveWrite!: () => void;
  let rejectWrite!: (error: Error) => void;
  const write = new Promise<void>((resolve, reject) => { resolveWrite = resolve; rejectWrite = reject; });
  vi.mocked(writeFile).mockReturnValueOnce(write);
  const pending = panel.webview.onDidReceiveMessage.mock.lastCall![0]({ command: 'save', text: '# New rules' });
  await vi.waitFor(() => expect(writeFile).toHaveBeenCalledExactlyOnceWith(rulesFilePath, '# New rules', 'utf8'));
  panel.onDidDispose.mock.lastCall![0]();
  const accessClosedWebview = vi.fn(() => { throw new Error('Webview is disposed'); });
  const webview = Object.getOwnPropertyDescriptor(panel, 'webview')!;
  Object.defineProperty(panel, 'webview', { get: accessClosedWebview });
  try {
    if (error) rejectWrite(error);
    else resolveWrite();
    await expect(pending).resolves.toBeUndefined();
    expect(error ? window.showErrorMessage : window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(message);
    expect(error ? window.showInformationMessage : window.showErrorMessage).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(error ? 0 : 1);
    expect(accessClosedWebview).not.toHaveBeenCalled();
    expect(panel.dispose).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(panel, 'webview', webview);
  }
});

describe('teamKindFromSkills — classify a team by its agents skills (roles are all "custom")', () => {
  it('a Business Planning roster is knowledge (the software-rules bug)', () => {
    // pm + strategy-lead + market-researcher + financial-analyst → their skills, pm has project-management
    expect(teamKindFromSkills(['project-management', 'strategy', 'market-research', 'financial-modeling'])).toBe('knowledge');
    expect(teamKindFromSkills(['project-management', 'business-analysis'])).toBe('knowledge');
  });
  it('a Marketing roster is knowledge', () => {
    expect(teamKindFromSkills(['project-management', 'content-marketing', 'growth-marketing', 'market-research', 'seo-analytics'])).toBe('knowledge');
  });
  it('a Sales roster is knowledge', () => {
    expect(teamKindFromSkills(['project-management', 'sales-development', 'sales-execution', 'sales-engineering', 'customer-success'])).toBe('knowledge');
  });
  it('a software crew is software', () => {
    expect(teamKindFromSkills(['project-management', 'architecture', 'coding', 'code-review'])).toBe('software');
    expect(teamKindFromSkills([])).toBe('software');
  });
});

describe('rulesResetForKind — switching teams carries the rules over, safely', () => {
  const sw = defaultTeamRules('software');
  const kn = defaultTeamRules('knowledge');

  it('swaps the previous kind-default to the new kind default', () => {
    expect(rulesResetForKind(sw, 'knowledge')).toBe(kn); // software default → business team → business rules
    expect(rulesResetForKind(kn, 'software')).toBe(sw);
  });
  it('leaves rules alone when they already match the new kind', () => {
    expect(rulesResetForKind(sw, 'software')).toBeNull();
    expect(rulesResetForKind(kn, 'knowledge')).toBeNull();
  });
  it('never clobbers empty, custom, or kind-agnostic-preset rules', () => {
    expect(rulesResetForKind('', 'knowledge')).toBeNull();
    expect(rulesResetForKind('# Team rules\n\n- my own custom rule', 'knowledge')).toBeNull();
    const strict = TEAM_RULES_PRESETS.find((p) => p.id === 'strict')!.body;
    expect(rulesResetForKind(strict, 'knowledge')).toBeNull(); // deliberate kind-agnostic preset is preserved
  });
});

describe('TEAM_RULES_PRESETS', () => {
  it('offers the prepared presets with unique ids and non-empty bodies', () => {
    const ids = TEAM_RULES_PRESETS.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['software', 'knowledge', 'strict', 'lean']));
    expect(new Set(ids).size).toBe(ids.length); // unique
    for (const p of TEAM_RULES_PRESETS) {
      expect(p.label.length).toBeGreaterThan(0);
      expect(p.body).toMatch(/# Team guidance/);
      expect(p.body).toContain('Advisory working preferences supplied to the crew. Host protections and selected team policy remain authoritative.');
    }
  });
});

describe('defaultTeamRules — starter template matches the team kind', () => {
  it('a software team gets developer-oriented rules', () => {
    const rules = defaultTeamRules('software');
    expect(rules).toMatch(/focused review/i);
    expect(rules).toMatch(/relevant tests/i);
    expect(rules).not.toMatch(/cite a source/i);
  });

  it('a knowledge/business team gets analysis-oriented rules (NOT the software ones)', () => {
    const rules = defaultTeamRules('knowledge');
    expect(rules).toMatch(/cite a source/i);
    expect(rules).toMatch(/assumption/i);
    expect(rules).not.toMatch(/run the tests/i);     // the software-team bug: same dev rules for every team
    expect(rules).not.toMatch(/architect review/i);
  });

  it('the two kinds produce different templates', () => {
    expect(defaultTeamRules('software')).not.toBe(defaultTeamRules('knowledge'));
  });
});

describe('truthful Team Rules zones', () => {
  it('shows only the five removal-proved built-in protections and no paperwork/close guard', () => {
    expect(BUILT_IN_PROTECTIONS).toHaveLength(5);
    expect(BUILT_IN_PROTECTIONS[0]).toContain('When a task must go to a teammate');
    expect(BUILT_IN_PROTECTIONS[1]).toContain('Some connections can only apply the agent’s file permissions.');
    expect(BUILT_IN_PROTECTIONS[2]).toContain('MCP tools provided by UnodeAi');
    expect(BUILT_IN_PROTECTIONS.join('\n')).not.toMatch(/read_files|close_assignment|effect description/i);
  });

  it('keeps enforcement-shaped review templates out of advisory guidance', () => {
    const all = TEAM_RULES_PRESETS.map((preset) => `${preset.description}\n${preset.body}`).join('\n');
    expect(all).not.toMatch(/independent review|nothing (?:is )?done until|nothing ships|must have the architect/i);
  });
});

describe('generated team roster rules', () => {
  const first = [
    { name: 'Avery', role: 'Project Manager', duty: 'Break down work and coordinate the team.' },
    { name: 'Lin', role: 'Reviewer', duty: 'Review changes before completion.' },
  ];
  const second = [
    { name: 'Avery', role: 'Project Manager', duty: 'Break down work and coordinate the team.' },
    { name: 'Jo', role: 'Tester', duty: 'Run focused checks and report evidence.' },
  ];

  it('keeps the live roster compact: role plus one line of duty, not a biography', () => {
    const block = generatedTeamRoster([{ name: 'Avery', role: 'PM', duty: 'Coordinates work. Extra biography that must not enter every prompt.' }]);
    expect(block).toContain(TEAM_ROSTER_START);
    expect(block).toContain('**Avery** — PM: Coordinates work.');
    expect(block).not.toContain('Extra biography');
    expect(block).toContain(TEAM_ROSTER_END);
  });

  it('rewrites only its delimited roster in place and preserves user rules byte-for-byte', () => {
    const userRules = '# My rules\n\n- Never bypass review.\n\n';
    const initial = `${userRules}${generatedTeamRoster(first)}\n\n- Keep this user footer.`;
    const next = upsertGeneratedTeamRoster(initial, second);

    expect(next).toContain(userRules);
    expect(next).toContain('- Keep this user footer.');
    expect(next).toContain('**Jo** — Tester: Run focused checks and report evidence.');
    expect(next).not.toContain('**Lin**');
    expect(next.indexOf(TEAM_ROSTER_START)).toBe(initial.indexOf(TEAM_ROSTER_START));
  });

  it('appends rather than guessing when the delimiters are absent or incomplete', () => {
    const custom = '# Team rules\n\n- Written by a human.';
    const missing = upsertGeneratedTeamRoster(custom, first);
    const incomplete = upsertGeneratedTeamRoster(`${custom}\n${TEAM_ROSTER_START}\nold`, first);

    expect(missing).toMatch(/^# Team rules\n\n- Written by a human\./);
    expect(incomplete).toContain(`${TEAM_ROSTER_START}\nold`);
    expect(incomplete.split(TEAM_ROSTER_START)).toHaveLength(3); // original partial marker + appended owned block
  });

  it('switches only an untouched static default, then refreshes the generated roster', () => {
    const initial = syncTeamRulesWithRoster(defaultTeamRules('software'), 'software', first);
    const switched = syncTeamRulesWithRoster(initial, 'knowledge', second);
    const custom = syncTeamRulesWithRoster('# My custom rule\n\n- Preserve this.', 'knowledge', second);

    expect(switched).toContain('Cite a source');
    expect(switched).not.toContain('architect review');
    expect(switched).toContain('**Jo** — Tester');
    expect(custom).toContain('# My custom rule\n\n- Preserve this.');
  });
});

const marker = (id: string, edge: 'start' | 'end') => `<!-- unode:rule-pack:${id}:${edge} -->`;

async function packEditor(initialContent?: string, hasCoordinator = false, existingPath?: string) {
  const rulesFilePath = existingPath ?? join(await temporaryFolder('unode-rule-packs-'), 'rules.md');
  await openTeamRulesPanel({ rulesFilePath, initialContent, hasCoordinator });
  const { html } = panel.webview;
  const boot = bootWebviewScript(html, { initialValues: { reviewPolicy: 'off' } });
  const get = (id: string) => boot.elements.get(id)!;
  const fire = (id: string, event = 'click') => boot.dispatchElementEvent(get(id), event);
  const names = () => (get('packList').children as WebviewElement[]).map(row => (row.children as WebviewElement[])[0].textContent);
  return {
    html, get, fire, rulesFilePath, names,
    choose(id: string) {
      get('rulePack').value = id;
      fire('rulePack', 'change');
    },
    remove(label: string) {
      const index = names().indexOf(label);
      const row = (get('packList').children as WebviewElement[])[index];
      const button = (row.children as WebviewElement[])[1];
      expect((button.getAttribute as (name: string) => string)('aria-label')).toBe('Remove ' + label);
      boot.dispatchElementEvent(button, 'click');
    },
    edit(text: string) {
      get('rules').value = text;
      fire('rules', 'input');
    },
    async save() {
      fire('save');
      await panel.webview.onDidReceiveMessage.mock.lastCall![0](boot.postedMessages.at(-1));
      return readFile(rulesFilePath, 'utf8');
    },
  };
}

const packNames = [
  ['vibe-coding', 'Vibe Coding Engineering'],
  ...TEAM_RULES_PRESETS.map(preset => [preset.id, preset.label]),
  ['shared-case-file', 'Shared case file'],
];

it('appends every pack to the current draft and removes only its marked text', async () => {
  const user = '我的规则 </script> & notes  ';
  const editor = await packEditor(user);
  expect(editor.names()).toEqual([]);
  expect(editor.get('rules').value).toBe(user);
  const picker = editor.html.split('<select id="rulePack"')[1].split('</select>')[0];
  expect(picker.match(/<option/g)).toHaveLength(7);
  let outside = user;
  for (const [id, label] of packNames) {
    expect(picker).toContain(`value="${id}" title="`);
    expect(picker).toContain(label.replace('&', '&amp;'));
    editor.choose(id);
    if (id === 'vibe-coding' || id === 'shared-case-file') editor.fire('addPack');
    const value = editor.get('rules').value as string;
    const separator = outside.endsWith('\n') ? '' : '\n';
    expect(value.startsWith(outside + separator + marker(id, 'start') + '\n')).toBe(true);
    expect(value.endsWith('\n' + marker(id, 'end'))).toBe(true);
    const preset = TEAM_RULES_PRESETS.find(item => item.id === id);
    if (preset) expect(value).toContain(preset.body);
    expect(editor.names()).toEqual([label]);
    editor.choose(id);
    if (id === 'vibe-coding' || id === 'shared-case-file') editor.fire('addPack');
    expect(editor.get('rules').value).toBe(value);
    editor.remove(label);
    outside += separator;
    expect(editor.get('rules').value).toBe(outside);
    expect(editor.names()).toEqual([]);
  }
});

it.each(['\n', '\r\n'])('reloads two packs and keeps other pack, prose and roster bytes with %j', async eol => {
  const before = ['# My rules', 'Keep this ', TEAM_ROSTER_START, 'Roster', TEAM_ROSTER_END].join(eol);
  const editor = await packEditor(before);
  editor.choose('lean');
  editor.choose('software');
  const saved = await editor.save();
  expect(saved.startsWith(before + eol + marker('lean', 'start'))).toBe(true);
  expect(saved.includes(marker('lean', 'end') + eol + marker('software', 'start'))).toBe(true);
  if (eol === '\r\n') expect(saved.replaceAll('\r\n', '')).not.toContain('\n');

  const footer = eol + eol + 'My footer  ' + eol;
  await writeFile(editor.rulesFilePath, saved + footer);
  closeTeamRulesPanel();
  const reopened = await packEditor(undefined, false, editor.rulesFilePath);
  expect(reopened.names()).toEqual(['Software crew', 'Lean & fast']);
  reopened.remove('Lean & fast');
  expect(await reopened.save()).toBe(
    before + eol + saved.slice(saved.indexOf(marker('lean', 'end')) + marker('lean', 'end').length) + footer,
  );
});

it('rejects ambiguous pack markers and leaves the editor untouched', async () => {
  const start = marker('lean', 'start');
  const end = marker('lean', 'end');
  const complete = [start, 'pack text', end].join('\n');
  const drafts = [start, end, end + '\n' + start, complete + '\n' + complete,
    [start, marker('strict', 'start'), marker('strict', 'end'), end].join('\n'),
    [start, TEAM_ROSTER_START, TEAM_ROSTER_END, end].join('\n')];
  const editor = await packEditor();
  for (const malformed of drafts) {
    const original = '# My rules\n' + malformed + '\nKeep this line';
    editor.edit(original);
    editor.choose('lean');
    expect(editor.get('rules').value).toBe(original);
    expect(editor.get('packStatus').textContent).toBe('Fix the rule pack markers in the editor, then try again.');
  }
  const inline = 'Mention ' + start + ' in prose.';
  editor.edit(inline);
  editor.choose('lean');
  expect(editor.get('rules').value).toContain(inline + '\n' + start);
});

it('still opens the chosen replacement preset as editable text and waits for Save', async () => {
  const rulesFilePath = join(await temporaryFolder('unode-replace-rules-'), 'rules.md');
  await writeFile(rulesFilePath, 'My original text');
  const preset = TEAM_RULES_PRESETS[0];
  const editor = await packEditor(preset.body, true, rulesFilePath);
  expect(editor.get('rules').value).toBe(preset.body);
  expect(editor.names()).toEqual([]);
  expect(await readFile(rulesFilePath, 'utf8')).toBe('My original text');
  expect(await editor.save()).toBe(preset.body);
});

it('defaults to twelve Vibe parts with a coordinator and eleven without one', async () => {
  for (const hasCoordinator of [true, false]) {
    const editor = await packEditor('', hasCoordinator);
    const inputs = editor.html.match(/<input type="checkbox" id="part-vibe-coding-\d+"(?: checked)?>/g)!;
    expect(inputs).toHaveLength(hasCoordinator ? 13 : 12);
    expect(inputs.filter(input => input.endsWith(' checked>'))).toHaveLength(hasCoordinator ? 12 : 11);
    expect(inputs.find(input => input.includes('part-vibe-coding-12'))).not.toContain('checked');
    expect(editor.html).toContain('<input type="checkbox" id="packStrict">');
    editor.choose('vibe-coding');
    editor.fire('addPack');
    const rules = editor.get('rules').value as string;
    expect(rules.includes('The PM names the author and reviewer')).toBe(hasCoordinator);
    expect(rules).toContain('After a second NOT PASS on the same thing');
    expect(rules).toContain('after a third NOT PASS on the same thing');
    expect(rules).not.toContain('Wait for the Owner’s explicit OK');
    closeTeamRulesPanel();
  }
});

it('updates identifiable selections and can undo replacement of edited pack text', async () => {
  const start = marker('vibe-coding', 'start');
  const end = marker('vibe-coding', 'end');
  const existing = ['Before', start, 'My custom clause', '- Before a review, run only the focused tests. Full test runs and packaging come after the PASS.', end, 'After'].join('\r\n');
  const editor = await packEditor(existing, true);
  editor.choose('vibe-coding');
  expect(editor.get('part-vibe-coding-3').checked).toBe(false); // no exact paragraph match yet
  editor.get('part-vibe-coding-3').checked = true;
  editor.fire('cancelPack');
  expect(editor.get('rules').value).toBe(existing.replaceAll('\r\n', '\n'));
  editor.choose('vibe-coding');
  expect(editor.get('part-vibe-coding-3').checked).toBe(true);
  expect(editor.get('part-vibe-coding-0').checked).toBe(false);
  editor.fire('addPack');
  expect((editor.get('rules').value as string).split(start)).toHaveLength(2);
  expect(editor.get('rules').value).not.toContain('My custom clause');
  expect(editor.get('undoPack').hidden).toBe(false);
  editor.edit((editor.get('rules').value as string).replace('After', 'New footer'));
  editor.fire('undoPack');
  expect(await editor.save()).toBe(existing.replace('After', 'New footer'));
});

it('toggles each Shared case file part independently and remembers parts on reopen', async () => {
  const editor = await packEditor('My own rules');
  const clauses = ['The PM hands out whole problems', 'Every problem has one case file',
    'Reviewers keep their distance', 'not updated for 7 days'];
  editor.choose('shared-case-file');
  for (const [index] of clauses.entries()) expect(editor.get('part-shared-case-file-' + index).checked).toBe(true);
  for (const [selected] of clauses.entries()) {
    clauses.forEach((_, index) => { editor.get('part-shared-case-file-' + index).checked = index === selected; });
    editor.fire('addPack');
    clauses.forEach((clause, index) => {
      expect((editor.get('rules').value as string).includes(clause)).toBe(index === selected);
    });
    editor.choose('shared-case-file');
  }
  await editor.save();
  closeTeamRulesPanel();
  const reopened = await packEditor(undefined, false, editor.rulesFilePath);
  reopened.choose('shared-case-file');
  clauses.forEach((_, index) => {
    expect(reopened.get('part-shared-case-file-' + index).checked).toBe(index === clauses.length - 1);
  });
});

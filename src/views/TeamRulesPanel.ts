/*---------------------------------------------------------------------------------------------
 *  UnodeAi - TeamRulesPanel  (#4b Team Rules)
 *  Three truthful zones: display-only host protections, human-selected host policy, and advisory
 *  guidance persisted to `.unode/rules.md` for agent judgement.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { nonce, csp, esc, escAttr } from './webviewSecurity';
import { isReviewPolicyMode, reviewPolicyMode, type TeamPolicy, type ReviewPolicyMode } from '../policy/TeamPolicy';
import { showResultNotice } from '../resultNotice';

import type { TeamRulesKind } from '../state/TeamKind';
export { KNOWLEDGE_TEAM_SKILLS, teamKindFromSkills, type TeamRulesKind } from '../state/TeamKind';

/**
 * The roster portion of `.unode/rules.md` maintained by UnodeAi. Keep these markers deliberately plain:
 * a person can see, edit around, or remove the generated roster without needing a special editor.
 */
export const TEAM_ROSTER_START = '<!-- unode:team-roster:start -->';
export const TEAM_ROSTER_END = '<!-- unode:team-roster:end -->';

/** The small, per-turn roster fact an agent needs; this is intentionally not a biography. */
export interface TeamRosterMember {
  name: string;
  role: string;
  duty: string;
}

export interface TeamRulesPanelDeps {
  rulesFilePath: string;
  /** Kind-appropriate starter template to seed when no rules exist yet (software vs knowledge/business). */
  defaultTemplate?: string;
  /** A chosen preset's body. When set, it OVERRIDES the saved rules in the editor (the "use a preset"
   *  flow), so the user reviews it and Saves to replace the current rules. */
  initialContent?: string;
  hasCoordinator?: boolean;
  /** Called after a successful save so the live RulesFile cache can reload. */
  onSaved?: () => void;
  currentPolicy?: () => TeamPolicy;
  setReviewPolicyFromHumanPanel?: (mode: ReviewPolicyMode) => Promise<boolean>;
  latestPolicyChangeAt?: () => string | undefined;
  /** Re-check immediately before saving so a folder switch cannot write through a captured path. */
  canSave?: () => boolean;
}

/** Display-only rows backed by host enforcement and removal proof. */
export const BUILT_IN_PROTECTIONS = [
  'When a task must go to a teammate, UnodeAi will not give it back to the Project Manager instead.',
  'A task’s own file limits never add to what the agent is allowed to access. Some connections can only apply the agent’s file permissions.',
  'Agents can use MCP tools provided by UnodeAi only where access was granted.',
  'Once UnodeAi ends a task attempt, agents cannot reopen it.',
  'UnodeAi runs hooks only when their settings, and where they are set, match what you approved.',
] as const;

let currentPanel: vscode.WebviewPanel | undefined;

/** Close a panel whose captured project binding is no longer valid. */
export function closeTeamRulesPanel(): void {
  currentPanel?.dispose();
  currentPanel = undefined;
}

/** Open (or reveal) the Team Rules editor. */
export async function openTeamRulesPanel(deps: TeamRulesPanelDeps): Promise<void> {
  if (currentPanel) {
    currentPanel.reveal();
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'unode.teamRules',
    'Team Rules',
    vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  currentPanel = panel;
  panel.onDidDispose(() => { if (currentPanel === panel) currentPanel = undefined; });

  const seed = deps.defaultTemplate?.trim() ? deps.defaultTemplate : defaultTeamRules('software');
  const saved = await readRules(deps.rulesFilePath);
  if (currentPanel !== panel) return;
  // Priority: a chosen preset (override, so "use a preset" swaps the text) → saved rules → the
  // kind-appropriate starter template. Seeded as *real* editable text so the user can tweak + Save.
  const content = deps.initialContent !== undefined
    ? deps.initialContent
    : saved.trim() ? saved : seed;
  const scriptNonce = nonce();
  const policy = deps.currentPolicy?.();
  panel.webview.html = getHtml(
    panel.webview,
    scriptNonce,
    content,
    policy ? reviewPolicyMode(policy) : 'off',
    deps.latestPolicyChangeAt?.(),
    deps.hasCoordinator ?? false,
  );

  panel.webview.onDidReceiveMessage(async (msg: { command?: string; text?: unknown; reviewPolicy?: unknown }) => {
    if (msg?.command === 'save' && typeof msg.text === 'string') {
      try {
        if (deps.canSave && !deps.canSave()) {
          throw new Error('the first workspace folder changed; reload the window before saving');
        }
        if (isReviewPolicyMode(msg.reviewPolicy)) {
          await deps.setReviewPolicyFromHumanPanel?.(msg.reviewPolicy);
        }
        await writeRules(deps.rulesFilePath, msg.text);
        deps.onSaved?.();
        if (currentPanel === panel) await panel.webview.postMessage({ command: 'saved' });
        showResultNotice('information', 'Team policy and advisory guidance saved.');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        showResultNotice('error', `Could not save team rules: ${message}`);
      }
    }
  });
}

async function readRules(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

async function writeRules(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
}

const SOFTWARE_RULES = `# Team guidance

Advisory working preferences supplied to the crew. Host protections and selected team policy remain authoritative.

Examples:
- Prefer a focused review when a change crosses a public boundary.
- Keep edits within the files named by the task and report necessary spillover.
- Run the relevant tests before reporting a task complete.
- Follow the existing code style; avoid new dependencies without a clear reason.`;

const KNOWLEDGE_RULES = `# Team guidance

Advisory working preferences supplied to the crew. Host protections and selected team policy remain authoritative.

Examples:
- State assumptions explicitly, and keep facts, analysis, and recommendations clearly separated.
- Cite a source for external figures or claims; label estimates and give a range where useful.
- Mark unverifiable material as an assumption rather than fabricating data.
- Quantify trade-offs where useful and surface the largest risks and unknowns.
- The PM should synthesize specialist findings into one coherent answer.`;

const STRICT_RULES = `# Team guidance

Advisory working preferences supplied to the crew. Host protections and selected team policy remain authoritative.

- Prefer a second set of eyes for high-risk changes and run the relevant project checks.
- Keep work within the assigned set; flag necessary spillover to the PM.
- Avoid new dependencies, frameworks, or public-API changes without explicit sign-off.
- On failure, report the observed command and output before offering a diagnosis.
- If blocked, ask rather than silently working around the issue.`;

const LEAN_RULES = `# Team guidance

Advisory working preferences supplied to the crew. Host protections and selected team policy remain authoritative.

- Keep changes small and focused on the requested outcome.
- Match the existing code and style; avoid dependencies without a good reason.
- For ambiguity, make the smallest reasonable choice and state it.
- Say clearly when a task is done and what changed.`;

/** The starter Team Rules template appropriate to the kind of team (software crew vs knowledge/business). */
export function defaultTeamRules(kind: TeamRulesKind): string {
  return kind === 'knowledge' ? KNOWLEDGE_RULES : SOFTWARE_RULES;
}

/**
 * Decide whether switching to a team of `kind` should reset the current rules. Returns the new rules body
 * to write, or null to leave them untouched. Only a recognized KIND default (software ↔ knowledge) that no
 * longer matches the new kind is swapped — empty, custom, or kind-agnostic-preset (strict/lean) rules are
 * always preserved, so a user's deliberate rules are never clobbered on a team switch.
 */
export function rulesResetForKind(current: string, kind: TeamRulesKind): string | null {
  const cur = (current ?? '').trim();
  const target = defaultTeamRules(kind);
  if (!cur || cur === target.trim()) { return null; }
  const kindDefaults = new Set([defaultTeamRules('software').trim(), defaultTeamRules('knowledge').trim()]);
  return kindDefaults.has(cur) ? target : null;
}

/**
 * Build the live roster block appended to team rules. It contains one role and one short duty per
 * member because this file is attached to every turn; richer agent descriptions belong in the Team UI.
 */
export function generatedTeamRoster(members: readonly TeamRosterMember[]): string {
  const rows = members.length === 0
    ? ['- No active agents.']
    : members.map((member) => {
      const name = oneLine(member.name, 'Team member');
      const role = oneLine(member.role, 'Team member');
      const duty = oneLine(member.duty, 'Contribute within the assigned scope.');
      return `- **${name}** — ${role}: ${duty}`;
    });
  return [
    TEAM_ROSTER_START,
    '## Active team roster (generated)',
    'Current roles and one-line responsibilities. This section is refreshed when the roster changes; edit rules outside these markers.',
    '',
    ...rows,
    TEAM_ROSTER_END,
  ].join('\n');
}

/**
 * Replace only a complete generated block. A missing, incomplete, or reversed pair of markers is
 * treated as user content and left intact; append a new block rather than guessing at ownership.
 */
export function upsertGeneratedTeamRoster(current: string, members: readonly TeamRosterMember[]): string {
  const source = current ?? '';
  const start = source.indexOf(TEAM_ROSTER_START);
  const end = start >= 0 ? source.indexOf(TEAM_ROSTER_END, start + TEAM_ROSTER_START.length) : -1;
  const generated = generatedTeamRoster(members);
  if (start >= 0 && end >= 0) {
    return source.slice(0, start) + generated + source.slice(end + TEAM_ROSTER_END.length);
  }
  const before = source.trimEnd();
  return before ? `${before}\n\n${generated}\n` : `${generated}\n`;
}

/**
 * Reconcile the static team template with the live roster. Only an untouched built-in default may
 * change kind on a switch; every other user-authored byte remains as-is and gains/refreshes the
 * bounded generated block.
 */
export function syncTeamRulesWithRoster(
  current: string,
  kind: TeamRulesKind,
  members: readonly TeamRosterMember[],
): string {
  const withoutRoster = removeCompleteGeneratedRoster(current ?? '');
  const bare = withoutRoster.trim();
  const kindDefaults = new Set([defaultTeamRules('software').trim(), defaultTeamRules('knowledge').trim()]);
  const base = !bare || kindDefaults.has(bare) ? defaultTeamRules(kind) : current;
  return upsertGeneratedTeamRoster(base, members);
}

function removeCompleteGeneratedRoster(current: string): string {
  const start = current.indexOf(TEAM_ROSTER_START);
  const end = start >= 0 ? current.indexOf(TEAM_ROSTER_END, start + TEAM_ROSTER_START.length) : -1;
  if (start < 0 || end < 0) {
    return current;
  }
  return (current.slice(0, start) + current.slice(end + TEAM_ROSTER_END.length)).trim();
}

function oneLine(value: string | undefined, fallback: string): string {
  const compact = String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!compact) {
    return fallback;
  }
  const sentence = compact.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() || compact;
  return sentence.length > 140 ? `${sentence.slice(0, 139).trimEnd()}…` : sentence;
}

export interface TeamRulesPreset {
  id: string;
  label: string;
  description: string;
  body: string;
}

/** Prepared Team Rules presets offered from the Rules button's "use a preset" option. */
export const TEAM_RULES_PRESETS: readonly TeamRulesPreset[] = [
  { id: 'software', label: 'Software crew', description: 'Focused review, tests, and code-style guidance', body: SOFTWARE_RULES },
  { id: 'knowledge', label: 'Business & analysis', description: 'Cite sources, separate facts from recommendations, quantify', body: KNOWLEDGE_RULES },
  { id: 'strict', label: 'Careful delivery', description: 'High-risk review and checks; restrained scope', body: STRICT_RULES },
  { id: 'lean', label: 'Lean & fast', description: "Minimal ceremony — small focused changes, don't overreach", body: LEAN_RULES },
];

interface RulePackPart {
  label: string;
  text: string;
  defaultOn?: false;
  needsCoordinator?: true;
}

type RulePack = Omit<TeamRulesPreset, 'body'> & { body: string; parts?: readonly RulePackPart[] };

const RULE_PACKS: readonly RulePack[] = [
  {
    id: 'vibe-coding',
    label: 'Vibe Coding Engineering',
    description: 'One agent writes, another reviews. Each step waits for a pass. For coding projects. Reviews can add time and model use.',
    body: '## Vibe Coding Engineering: one writes, another reviews (every task)',
    parts: [
      {
        label: 'Design is reviewed before code starts',
        text: '- Design: the author writes the design note (goal, scope, out of scope, every route it reaches, user cost, tests). A reviewer on a different model family returns a written PASS or numbered findings. Start code only after that PASS.',
      },
      {
        label: 'Code is reviewed as one exact commit',
        text: '- Code: the author implements the design, runs the focused tests, and hands over the exact commit. A reviewer on a different model family audits that commit. Start the next stage only after the written PASS.',
      },
      {
        label: 'The test plan is reviewed before it runs; the reviewer judges the results',
        text: '- Test plan: the author writes the test or smoke steps and expected evidence. A reviewer on a different model family gives a written PASS before anyone runs the plan, then judges the results row by row.',
      },
      {
        label: 'Focused tests before review; full test runs and packaging only after a pass',
        text: '- Before a review, run only the focused tests. Full test runs and packaging come after the PASS.',
      },
      {
        label: 'After a second failed review, reproduce or measure before another patch',
        text: '- Findings go back to the author, who fixes them; the same reviewer checks again. After a second NOT PASS on the same thing, do not patch again: first reproduce or measure to learn what is really happening, or redesign around one invariant.',
      },
      {
        label: 'Small changes stay light: still reviewed, design can be one line',
        text: '- Keep it light for small changes: a typo or a single test still gets a reviewer, but its design can be one line.',
      },
      {
        label: 'The coordinator records each verdict and never reviews its own work',
        text: '- The PM names the author and reviewer before each stage, assigns who runs the focused tests and who runs the smoke, and records the design, exact-commit, smoke-plan and smoke-result verdicts in the status file. The PM never reviews its own work and starts the next stage only when the written PASS exists.',
        needsCoordinator: true,
      },
      {
        label: 'Ask me about product decisions, paid or outward actions, or a third failed review',
        text: '- Ask the Owner only for a product decision (scope, limits on users, money, or authorization to push, merge or tag) or after a third NOT PASS on the same thing.',
      },
      {
        label: 'Tests that need a window run in a separate test window, never in mine',
        text: '- Run tests that need a window in a separate test window. Keep the user’s working window free.',
      },
      {
        label: 'Before writing a test step, check that a member can actually do it (for example click a button); otherwise say which steps need me',
        text: '- Before writing a test step, check that the teammate can perform it. Identify any steps that require the user and what the user needs to do.',
      },
      {
        label: 'After a fix, retest only what the fix affects',
        text: '- After a fix, retest only what the fix affects. Reuse passing evidence for the other steps.',
      },
      {
        label: 'A PASS covers only the work that was reviewed',
        text: '- A PASS covers only what was reviewed. Any change after it needs a new review.',
      },
      {
        label: 'Wait for my OK before code starts',
        text: '- Wait for the Owner’s explicit OK before code starts.',
        defaultOn: false,
      },
    ],
  },
  ...TEAM_RULES_PRESETS,
  {
    id: 'shared-case-file',
    label: 'Shared case file',
    description: 'Every task keeps one shared notes file that everyone working on it reads and updates. Reviewers judge the result without the working notes.',
    body: '## Whole problems and the case file (applies to every role)',
    parts: [
      {
        label: 'Whole problems instead of file fragments',
        text: '- The PM hands out whole problems, not file fragments: one problem from cause through design and code to its tests. Several teammates may work on one problem; the PM says who does which part.',
      },
      {
        label: 'Keep one shared case file',
        text: [
          '- Every problem has one case file: `.unode/cases/<short-name>.md`. The PM creates it when the problem starts. It holds: goal and scope, evidence (with where it came from), hypotheses tried (VERIFIED / ruled out / still unknown), decisions (who decided, when), files changed, current state and open questions.',
          "- Everyone who works on the problem reads the case file and the PM's brief before starting, and adds what they learned and did when they finish a step. The case file is the shared context; do not rely on the PM's memory.",
          '- Never put keys, tokens, passwords or personal data in a case file.',
          '- Layout: "Current state" at the top and "Decisions" are kept by the PM only. Everyone else appends to their own dated section. When the file gets long (about 300 lines), the PM condenses the older sections into a short summary.',
          '- When several teammates change code for one problem, the PM names one of them to integrate the changes.',
        ].join('\n'),
      },
      {
        label: 'Reviewers keep their distance',
        text: '- Reviewers keep their distance: review from the goal, the acceptance criteria, the exact commit or deliverable and its evidence, plus the case file\'s "Decisions" section so a deliberate choice is not reported as a defect. Do not read its hypotheses or working notes before giving the first verdict, so you can see what the people who did the work could not. You may check a claim against the case file afterwards.',
      },
      {
        label: 'Clean up closed case files and check for files idle for 7 days',
        text: '- Clean-up: when a problem is closed (released, dropped or handed back), the PM copies its decisions and final evidence into the status or release record, then deletes the case file. Each time a PM session starts, it lists `.unode/cases/`; a case file not updated for 7 days is closed this way or its owner is asked whether it is still active.',
      },
    ],
  },
];

interface RulePackBlock {
  start: number;
  end: number;
  body: string;
}

/** Offsets include the two exact marker lines, but exclude the newline after the end marker. */
function findRulePackBlocks(source: string): Map<string, RulePackBlock> | undefined {
  const blocks = new Map<string, RulePackBlock>();
  let open: { id: string; start: number; bodyStart: number } | undefined;
  for (const line of source.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    if (open && /^<!-- unode:team-roster:(?:start|end) -->$/.test(line[1])) return undefined;
    const marker = /^<!-- unode:rule-pack:([a-z0-9-]+):(start|end) -->$/.exec(line[1]);
    if (!marker) continue;
    const [, id, kind] = marker;
    if (kind === 'start') {
      if (open || blocks.has(id)) return undefined;
      open = { id, start: line.index!, bodyStart: line.index! + line[0].length };
    } else {
      if (open?.id !== id) return undefined;
      blocks.set(id, {
        start: open.start,
        end: line.index! + line[1].length,
        body: source.slice(open.bodyStart, line.index).replace(/(?:\r\n|\n|\r)$/, ''),
      });
      open = undefined;
    }
  }
  return open ? undefined : blocks;
}

/** Update in place or append, keeping every character outside the marked block. */
function updateRulePack(source: string, block: RulePackBlock | undefined, replacement: string, newline: string): string {
  if (block) return source.slice(0, block.start) + replacement + source.slice(block.end);
  const separator = source && !/[\r\n]$/.test(source) ? newline : '';
  return source + separator + replacement;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function getHtml(
  webview: vscode.Webview,
  scriptNonce: string,
  content: string,
  reviewMode: ReviewPolicyMode,
  latestPolicyChangeAt?: string,
  hasCoordinator = false,
): string {
  const packs = RULE_PACKS.map(pack => ({
    ...pack,
    parts: pack.parts?.map(part => ({
      ...part,
      available: !part.needsCoordinator || hasCoordinator,
      checked: part.defaultOn !== false,
    })),
  }));
  const blocks = findRulePackBlocks(content);
  return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp(webview, scriptNonce)}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Team Rules</title>
  <style>
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    body {
      display: flex; flex-direction: column; gap: 10px; padding: 14px;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      background: var(--vscode-editor-background);
    }
    h2 { margin: 0; font-size: 15px; }
    h3 { margin: 0 0 6px; font-size: 13px; }
    section { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px; }
    ul { margin: 6px 0 0; padding-left: 20px; }
    .policy { display: flex; align-items: flex-start; gap: 8px; }
    #reviewPolicy {
      max-width: 100%;
      margin: 4px 0 6px;
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, var(--vscode-panel-border)));
    }
    #reviewPolicy:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
    #rulePack {
      max-width: 100%;
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-dropdown-background, var(--vscode-input-background));
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, var(--vscode-panel-border)));
    }
    #rulePack:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
    #packOptions { margin-top: 8px; }
    #packOptions fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
    #packOptions label { display: flex; align-items: baseline; gap: 6px; margin: 3px 0; }
    #packOptions .row { margin-top: 8px; }
    #packList { list-style: none; margin: 0; padding: 0; }
    #packList li { margin-top: 6px; }
    #packStatus { color: var(--vscode-descriptionForeground); margin: 4px 0; }
    #packStatus:empty { margin: 0; }
    p.hint { margin: 0; color: var(--vscode-descriptionForeground); font-size: 12px; line-height: 1.4; }
    textarea {
      flex: 1 1 auto; min-height: 280px; resize: vertical;
      padding: 10px; border-radius: 6px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 13px; line-height: 1.5;
    }
    .row { display: flex; align-items: center; gap: 10px; }
    button {
      padding: 5px 14px; border-radius: 4px; cursor: pointer;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background);
      border: 1px solid var(--vscode-button-background);
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    .saved { color: var(--vscode-charts-green, #3fb950); font-size: 12px; opacity: 0; transition: opacity 0.15s; }
    .saved.show { opacity: 1; }
  </style>
</head>
<body>
  <h2>Team Rules</h2>
  <section>
    <h3>Built-in protections</h3>
    <p class="hint">Always on. You cannot turn these off.</p>
    <ul>${BUILT_IN_PROTECTIONS.map((row) => `<li>${esc(row)}</li>`).join('')}</ul>
  </section>
  <section>
    <h3>Team policy</h3>
    <label class="policy" for="reviewPolicy">Review by a different model</label>
    <select id="reviewPolicy">
      <option value="off" ${reviewMode === 'off' ? 'selected' : ''}>Off</option>
      <option value="different-when-author-known" ${reviewMode === 'different-when-author-known' ? 'selected' : ''}>Different when author known (recommended)</option>
      <option value="strict-different-reported-model" ${reviewMode === 'strict-different-reported-model' ? 'selected' : ''}>Strict: require known, different reported models</option>
    </select>
    <p class="hint">Applies to tasks marked as reviews of specific work. Recommended: the reviewer’s model name must differ from the writer’s. If the writer’s model name is unknown, this setting allows the review. Strict: both model names must be known and different.</p>
    <p class="hint">UnodeAi compares the model names it has for the writer and reviewer. Two different names can still be the same model.${latestPolicyChangeAt ? ` Last changed here: ${esc(latestPolicyChangeAt)}.` : ''}</p>
  </section>
  <h3 id="rulesHeading">This project's rules</h3>
  <p class="hint">Your project's own text, in any language. Agents can use it as advice. It cannot change permissions or the settings above. Saved in <code>.unode/rules.md</code>.</p>
  <section aria-label="Rule packs">
    <select id="rulePack" aria-label="Add a rule pack">
      <option value="">Add a rule pack</option>
      ${packs.map(pack => `<option value="${pack.id}" title="${escAttr(pack.description)}">${esc(pack.label)}</option>`).join('')}
    </select>
    <ul id="packList" aria-label="Added rule packs"></ul>
    <div id="packOptions" hidden>
      ${packs.filter(pack => pack.parts).map(pack => {
        const body = blocks?.get(pack.id)?.body.replace(/\r\n|\r/g, '\n');
        const knownParts = body?.split('\n\n');
        return `<fieldset id="options-${pack.id}" hidden>
          <legend title="${escAttr(pack.description)}">${esc(pack.label)}</legend>
          ${pack.parts!.map((part, index) => part.available
            ? `<label><input type="checkbox" id="part-${pack.id}-${index}"${(knownParts ? knownParts.includes(part.text) : part.checked) ? ' checked' : ''}>${esc(part.label)}</label>`
            : '').join('')}
          ${pack.id === 'vibe-coding' ? '<label title="Sets the Team policy above to Strict when saved. Both model names must be known and different."><input type="checkbox" id="packStrict">Also require review by a different model</label>' : ''}
        </fieldset>`;
      }).join('')}
      <div class="row">
        <button id="addPack" type="button">Add</button>
        <button id="cancelPack" type="button">Cancel</button>
      </div>
    </div>
    <div class="row">
      <p id="packStatus" role="status"></p>
      <button id="undoPack" type="button" hidden>Undo</button>
    </div>
  </section>
  <textarea id="rules" aria-labelledby="rulesHeading" placeholder="Write your team's rules here…" spellcheck="false">${esc(content)}</textarea>
  <div class="row">
    <button id="save" type="button">Save</button>
    <span id="saved" class="saved">Saved ✓</span>
  </div>
  <script nonce="${scriptNonce}">
    const vscode = acquireVsCodeApi();
    const ta = document.getElementById('rules');
    const reviewPolicy = document.getElementById('reviewPolicy');
    const saveBtn = document.getElementById('save');
    const savedLabel = document.getElementById('saved');
    const packs = ${scriptJson(packs)};
    const findRulePackBlocks = ${findRulePackBlocks.toString()};
    const updateRulePack = ${updateRulePack.toString()};
    const picker = document.getElementById('rulePack');
    const options = document.getElementById('packOptions');
    const packStrict = document.getElementById('packStrict');
    const addButton = document.getElementById('addPack');
    const status = document.getElementById('packStatus');
    const undoButton = document.getElementById('undoPack');
    const list = document.getElementById('packList');
    const markerHelp = 'Fix the rule pack markers in the editor, then try again.';
    const choices = new Set();
    let currentPack;
    let undo;
    let undoAtSave;
    let previousPolicy;
    let draft = ${scriptJson(content)};
    const display = text => text.replace(/\\r\\n|\\r/g, '\\n');
    const newlineOf = text => text.match(/\\r\\n|\\n|\\r/)?.[0] ?? '\\n';
    ta.value = display(draft);

    // A textarea normalizes line endings. Keep original bytes for the unchanged part of each edit.
    function readDraft() {
      const before = display(draft);
      const after = ta.value;
      if (before === after) return draft;
      let start = 0;
      while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
      let end = before.length;
      let newEnd = after.length;
      while (end > start && newEnd > start && before[end - 1] === after[newEnd - 1]) {
        end--;
        newEnd--;
      }
      function rawOffset(offset) {
        let raw = offset;
        for (const match of draft.matchAll(/\\r\\n/g)) {
          if (match.index >= raw) break;
          raw++;
        }
        return raw;
      }
      draft = draft.slice(0, rawOffset(start))
        + after.slice(start, newEnd).replace(/\\n/g, newlineOf(draft))
        + draft.slice(rawOffset(end));
      return draft;
    }

    function writeDraft(text) {
      draft = text;
      ta.value = display(text);
    }

    function fieldset(pack) {
      return document.getElementById('options-' + pack.id);
    }

    function partBox(pack, index) {
      return document.getElementById('part-' + pack.id + '-' + index);
    }

    function blockText(source, block) {
      return source.slice(block.start, block.end);
    }

    function refreshPacks() {
      const blocks = findRulePackBlocks(draft);
      list.replaceChildren();
      if (!blocks) status.textContent = markerHelp;
      for (const pack of packs) {
        if (!blocks?.has(pack.id)) continue;
        const row = document.createElement('li');
        row.className = 'row';
        const name = document.createElement('span');
        name.textContent = pack.label;
        name.title = pack.description;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', 'Remove ' + pack.label);
        remove.addEventListener('click', () => {
          const source = readDraft();
          const current = findRulePackBlocks(source);
          if (!current) {
            refreshPacks();
            return;
          }
          const block = current.get(pack.id);
          if (block) writeDraft(updateRulePack(source, block, '', newlineOf(source)));
          if (undo?.id === pack.id) undo = undefined;
          choices.delete(pack.id);
          status.textContent = pack.label + ' removed. Save to keep this change.';
          refreshPacks();
          picker.focus();
        });
        row.append(name, remove);
        list.append(row);
      }
      undoButton.hidden = !undo;
    }

    function closeOptions() {
      if (currentPack?.parts) fieldset(currentPack).hidden = true;
      options.hidden = true;
      picker.value = '';
      currentPack = undefined;
      packStrict.checked = false;
      previousPolicy = undefined;
      picker.focus();
    }

    function bodyFor(pack, checked) {
      return [pack.body, ...(pack.parts ?? []).filter(checked).map(part => part.text)].join('\\n\\n');
    }

    function applyPack(pack) {
      const source = readDraft();
      const blocks = findRulePackBlocks(source);
      if (!blocks) {
        status.textContent = markerHelp;
        return;
      }
      const newline = newlineOf(source);
      const block = blocks.get(pack.id);
      const prefix = '<!-- unode:rule-pack:' + pack.id;
      const body = bodyFor(pack, (part, index) => part.available && partBox(pack, index).checked);
      const replacement = [prefix + ':start -->', body, prefix + ':end -->'].join('\\n').replace(/\\n/g, newline);
      const changed = !block || blockText(source, block) !== replacement;
      if (block && changed) {
        const paragraphs = display(block.body).split('\\n\\n');
        const generated = bodyFor(pack, part => paragraphs.includes(part.text));
        if (display(block.body) !== generated) {
          undo = { id: pack.id, before: blockText(source, block), after: replacement };
        } else if (undo?.id === pack.id) {
          // Keep the original edited text recoverable through further generated updates.
          undo = { ...undo, after: replacement };
        }
      }
      if (changed) writeDraft(updateRulePack(source, block, replacement, newline));
      status.textContent = !changed ? pack.label + ' is already added.'
        : pack.label + (block ? ' updated. Save to keep this change.' : ' added. Save to keep this change.');
      if (undo?.id === pack.id) status.textContent = 'Edited pack text replaced. You can undo this before saving.';
      closeOptions();
      refreshPacks();
    }

    picker.addEventListener('change', () => {
      const pack = packs.find(pack => pack.id === picker.value);
      if (currentPack) closeOptions();
      if (!pack) return;
      status.textContent = '';
      if (!pack.parts) {
        applyPack(pack);
        picker.value = '';
        return;
      }
      currentPack = pack;
      picker.value = pack.id;
      if (!choices.has(pack.id)) {
        const block = findRulePackBlocks(readDraft())?.get(pack.id);
        const paragraphs = block && display(block.body).split('\\n\\n');
        pack.parts.forEach((part, index) => {
          if (part.available) partBox(pack, index).checked = paragraphs ? paragraphs.includes(part.text) : part.checked;
        });
        choices.add(pack.id);
      }
      fieldset(pack).hidden = false;
      options.hidden = false;
    });
    addButton.addEventListener('click', () => {
      if (currentPack) applyPack(currentPack);
    });
    document.getElementById('cancelPack').addEventListener('click', closeOptions);
    packStrict.addEventListener('change', () => {
      if (packStrict.checked) {
        previousPolicy = reviewPolicy.value;
        reviewPolicy.value = 'strict-different-reported-model';
      } else if (previousPolicy !== undefined) {
        reviewPolicy.value = previousPolicy;
        previousPolicy = undefined;
      }
    });
    reviewPolicy.addEventListener('change', () => {
      packStrict.checked = false;
      previousPolicy = undefined;
    });
    undoButton.addEventListener('click', () => {
      if (!undo) return;
      const source = readDraft();
      const block = findRulePackBlocks(source)?.get(undo.id);
      if (block && blockText(source, block) === undo.after) {
        writeDraft(updateRulePack(source, block, undo.before, newlineOf(source)));
        choices.delete(undo.id);
        closeOptions();
        status.textContent = 'Edited pack text restored.';
      } else {
        status.textContent = 'This pack changed again. Edit its text directly.';
        picker.focus();
      }
      undo = undefined;
      refreshPacks();
    });
    ta.addEventListener('input', () => {
      readDraft();
      status.textContent = '';
      refreshPacks();
    });
    refreshPacks();
    saveBtn.addEventListener('click', () => {
      undoAtSave = undo;
      vscode.postMessage({ command: 'save', text: readDraft(), reviewPolicy: reviewPolicy.value });
    });
    window.addEventListener('message', (event) => {
      if (event.data && event.data.command === 'saved') {
        if (undo === undoAtSave) undo = undefined;
        status.textContent = '';
        refreshPacks();
        savedLabel.classList.add('show');
        setTimeout(() => savedLabel.classList.remove('show'), 1500);
      }
    });
  </script>
</body>
</html>`;
}

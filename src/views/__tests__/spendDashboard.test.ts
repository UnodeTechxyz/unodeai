import { describe, expect, it } from 'vitest';
import { renderReferenceSavings, renderSpendSection, SPEND_DASHBOARD_STYLES } from '../spendDashboard';
import type { SpendViewModel } from '../../host/SpendCoordinator';

describe('Dashboard savings (v0.9.89)', () => {
  const priced = (actualUsd: number, premiumUsd: number) => ({ usage: { turns: 1, savings: { actualUsd, premiumUsd, source: 'Unode reference captured 2026-09-27' } } });

  it('prices both sides from the same dated reference and says so', () => {
    const html = renderReferenceSavings([priced(1, 4), priced(0.5, 2)]);
    expect(html).toContain('saved about <b>$4.50</b>');
    expect(html).toContain('Unode reference captured 2026-09-27');
  });

  it('makes no savings claim when any side is missing a price', () => {
    expect(renderReferenceSavings([priced(1, 4), { usage: { turns: 1, savings: 'unavailable' as const } }])).toBe('');
    expect(renderReferenceSavings([priced(1, 4), { usage: { turns: 2 } }])).toBe('');
  });
});

describe('Dashboard Spend section', () => {
  it('keeps token counts on one line without a horizontal scroller', () => {
    expect(SPEND_DASHBOARD_STYLES).toContain('grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr));');
    expect(SPEND_DASHBOARD_STYLES).toContain('.spend-counter { min-width: 0;');
    expect(SPEND_DASHBOARD_STYLES).toContain('.spend-usage-row { display: flex; flex-wrap: wrap;');
    expect(SPEND_DASHBOARD_STYLES).toContain('.spend-usage-row > * { min-width: 0; max-width: 100%; }');
    const tokenRule = SPEND_DASHBOARD_STYLES.match(/\.spend-usage-row \.spend-token \{([^}]+)\}/)?.[1];
    expect(tokenRule).toContain('white-space: nowrap;');
    expect(tokenRule, 'the token cell has no horizontal scroller').not.toMatch(/\boverflow(?:-x)?\s*:/);
  });

  const view: SpendViewModel = {
    folderless: false, trackedSince: '2026-09-27', controlState: 'ok', remindersPaused: false, diagnostics: [],
    referenceMode: 'unselected', catalogs: [{ provider: 'unode', catalogId: 'u', capturedAt: '2026-09-27T21:13:20.000Z', stale: false, models: 94 }],
    requests: [], agents: [], openUnits: 0, coverageGaps: 2, pendingWrites: 0,
    targets: { request: {}, agents: {} }, targetDiagnostics: [], targetRevision: 'r', overTarget: false, overTargetAgents: [],
    project: {
      kind: 'project-period', title: 'Project, today', periodId: '2026-09-28@UTC', eligibleTokens: 150, eligibleNanoUsd: 0n,
      tokens: { input: 100, cached: 0, output: 50, total: 150 },
      rows: [{ label: 'Billed', tokens: 100, costText: '$0.01' }, { label: 'Estimated usage (not reported)', tokens: 50, costText: 'Price unknown' }],
      unattributedUnits: 0, target: { tokens: { value: 100, repositoryNarrowed: false } }, percent: 150, counterEpoch: 'initial',
      reset: { scope: 'project-period', periodId: '2026-09-28@UTC' },
    },
    repository: { state: 'proposed' },
  };

  it('keeps provenance rows separate, says work continues and carries no ids in its links', () => {
    const html = renderSpendSection(view);
    expect(html).toContain('Reminders only');
    expect(html).toContain('Project, today — over target');
    expect(html).not.toContain('over target, work is continuing');
    expect(html).toContain('<span role="cell" class="spend-label">Billed</span><span role="cell" class="spend-token">100 tok</span><span role="cell" class="spend-cost">$0.01</span>');
    expect(html).toContain('<span role="cell" class="spend-label">Estimated usage (not reported)</span><span role="cell" class="spend-token">50 tok</span><span role="cell" class="spend-cost">Price unknown</span>');
    expect(html).toContain('2 turn(s) may have used tokens');
    expect(html).toContain('Tracked since v0.9.89 (2026-09-27)');
    expect(html).toContain('command:unode.reviewRepositorySpendTargets');
    for (const href of html.match(/href="command:[^"]*"/g) ?? []) {
      expect(href).not.toContain('?');
    }
  });

  it('names each usage table with its card heading and keeps the empty message standalone', () => {
    const project = view.project!;
    const html = renderSpendSection({ ...view, requests: [{ ...project, title: 'Recent request' }, { ...project, rows: [] }] });
    expect([...html.matchAll(/role="table" aria-labelledby="([^"]+)"/g)].map(([, id]) => id))
      .toEqual(['spend-counter-title-0', 'spend-counter-title-1']);
    expect(html).toContain('<h3 id="spend-counter-title-0">Project, today — over target</h3>');
    expect(html).toContain('<h3 id="spend-counter-title-1">Recent request — over target</h3>');
    expect(html).toContain('<div class="spend-usage spend-usage-empty">No usage in this counter yet.</div>');
  });

  it('says usage is updating while settled usage is still being saved', () => {
    expect(renderSpendSection(view)).not.toContain('could not be saved yet');
    expect(renderSpendSection({ ...view, pendingWrites: 2 })).toContain('Usage updating: 2 usage record(s) could not be saved yet and are being retried');
  });

  it('marks only the Unode date and puts the cache estimate below the Spend note', () => {
    const [unode] = view.catalogs;
    const roam = { ...unode, provider: 'roam' as const };
    const html = renderSpendSection({ ...view, catalogs: [{ ...unode, estimatedLongContextCache: true }, roam] });
    expect(html).toContain('Unode reference captured 2026-09-27* · Roam reference captured 2026-09-27.');
    expect(html).toMatch(/class="spend-note"[^>]*>[^<]+<\/div>\s*<div[^>]*>\* For very long input/);
    expect(html.match(/Unode doesn’t publish this price\./g)).toHaveLength(1);
    for (const catalogs of [[], [unode], [roam]]) {
      expect(renderSpendSection({ ...view, catalogs })).not.toContain('For very long input');
    }
  });
});

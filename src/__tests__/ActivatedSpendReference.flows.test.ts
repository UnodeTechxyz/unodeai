import { expect, it, vi } from 'vitest';
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
import { context, fakeFetch, installActivatedExtension } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { SettingsPanel } from '../views/SettingsPanel';
import { DashboardProvider } from '../views/DashboardProvider';

await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }]);
const panels = recordPanels(host);
installActivatedExtension(host, () => {});

it('does not render the closed Dashboard when its snapshot finishes after a replacement opens', async () => {
  let resolveOld!: (html: string) => void;
  const pending = new Promise<string>(resolve => { resolveOld = resolve; });
  const render = vi.spyOn(DashboardProvider.prototype, 'getDashboardHtml').mockReturnValueOnce(pending);
  const show = host.commands.get('unode.showDashboard')!;
  const initial = show();
  try {
    await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
    const closed = panels.findLast(p => p.viewType === 'unodeDashboard')!;
    closed.dispose();
    const writeClosed = vi.fn(() => { throw new Error('Webview is disposed'); });
    Object.defineProperty(closed.webview, 'html', { set: writeClosed });
    render.mockResolvedValueOnce('replacement dashboard');
    await show();
    const replacement = panels.findLast(p => p.viewType === 'unodeDashboard')!;
    expect(replacement).not.toBe(closed);
    resolveOld('closed dashboard');
    await initial;
    expect(writeClosed).not.toHaveBeenCalled();
    expect(replacement.webview.html).toBe('replacement dashboard');
  } finally {
    resolveOld('');
    await initial;
    render.mockRestore();
    panels.findLast(p => p.viewType === 'unodeDashboard')?.dispose();
  }
});

it('marks only the winning Unode capture in activated Spend Settings', async () => {
  const model = { model_name: 'spend-reference-fixture', quota_type: 0, model_ratio: 1, cache_ratio: 0 };
  const long = { ...model, long_context_ratio: { enabled: true, threshold: 100, input_multiplier: 2, output_multiplier: 3 } };
  let row: typeof model = long;
  const fixtureFetch = vi.fn(async (input: unknown, init?: RequestInit) =>
    String(input) === 'https://www.unodetech.xyz/api/pricing'
      ? new Response(JSON.stringify({ success: true, data: [row] }))
      : fakeFetch(input, init));
  const realNow = Date.now;
  const offset = Date.parse('2027-01-02T00:00:00Z') - realNow();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
  vi.stubGlobal('fetch', fixtureFetch);
  const update = host.commands.get('unode.updateUnodeReferencePrices')!;
  const showDashboard = host.commands.get('unode.showDashboard')!;
  try {
    await host.commands.get('unode.openSettings')!('spend');
    const panel = panels.findLast(p => p.viewType === 'unodeSettings')!;
    await vi.waitFor(() => {
      expect(panel.webview.html).toContain('Unode reference: 112 models, captured 2026-12-22*</li>');
      expect(panel.webview.html).toContain('Roam reference: 23 models, captured 2026-12-22</li>');
      expect(panel.webview.html.match(/For very long input/g)).toHaveLength(1);
    }, { timeout: 5_000 });
    await showDashboard();
    const dashboard = panels.findLast(p => p.viewType === 'unodeDashboard')!;
    expect(dashboard.webview.html).toContain('Unode reference captured 2026-12-22* · Roam reference captured 2026-12-22.');
    expect(dashboard.webview.html.match(/For very long input/g)).toHaveLength(1);

    await update();
    await vi.waitFor(() => expect(panel.webview.html).toMatch(/Unode reference: 1 models, captured \d{4}-\d{2}-\d{2}\*/), { timeout: 5_000 });
    expect(panel.webview.html).toContain('For very long input');
    row = model;
    await update();
    await vi.waitFor(() => expect(panel.webview.html).not.toContain('For very long input'), { timeout: 5_000 });
    expect(panel.webview.html).toMatch(/Unode reference: 1 models, captured \d{4}-\d{2}-\d{2}<\/li>/);
    await showDashboard();
    expect(dashboard.webview.html).toContain('Unode reference captured 2027-01-02 · Roam reference captured 2026-12-22.');
    expect(dashboard.webview.html).not.toContain('For very long input');
  } finally {
    clock.mockRestore();
    vi.stubGlobal('fetch', fakeFetch);
    SettingsPanel.current?.dispose();
    panels.findLast(p => p.viewType === 'unodeDashboard')?.dispose();
  }
});

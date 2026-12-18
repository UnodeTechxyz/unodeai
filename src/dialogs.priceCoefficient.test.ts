import { beforeEach, describe, expect, it, vi } from 'vitest';

const update = vi.fn();
let stored: unknown = {};

vi.mock('vscode', () => ({
  QuickPickItemKind: { Separator: -1 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    getConfiguration: () => ({
      get: () => stored,
      inspect: () => ({ globalValue: stored, defaultValue: {} }),
      update: (...args: unknown[]) => update(...args),
    }),
    workspaceFolders: [],
  },
  window: {
    showQuickPick: vi.fn().mockResolvedValue(undefined),
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parsePriceCoefficient, writeKeyPriceMultiplier } from './dialogs';

describe('price coefficient input', () => {
  beforeEach(() => { stored = {}; });

  /**
   * The behaviour above was correct and the manual said the opposite for 21 releases.
   *
   * 2999a45 (2026-08-21) fixed "blank means free" by REFUSING blank, and documented that accurately.
   * f9a6f72 (v0.9.58, the next day) changed blank to mean list price — so the empty initial box could stay,
   * which is what stops an Enter bleeding through from the key prompt — and left USAGE.md and both wiki
   * pages describing the refusal that no longer existed. Nothing caught it: `check:docs` compares version
   * stamps, not claims, and a behavioural sentence in the manual has no gate of its own.
   *
   * This ties the sentence to the behaviour in the suite that owns the rule. It is deliberately narrow —
   * it guards this claim, not the manual in general.
   */
  it('is described accurately by every shipped document', () => {
    expect(parsePriceCoefficient('')).toEqual({ ok: true, value: 1 });
    const docs = [
      'USAGE.md',
      join('docs', 'wiki', 'index.html'),
      join('docs', 'wiki', 'README.md'),
    ];
    for (const relative of docs) {
      const text = readFileSync(resolve(process.cwd(), relative), 'utf8');
      expect(text, `${relative} must not claim an empty coefficient box is refused`)
        .not.toMatch(/empty box is refused/i);
    }
  });

  it('writes a supplied custom connection id without needing its profile to have reloaded yet', async () => {
    update.mockClear();
    const connectionId = 'custom:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

    await writeKeyPriceMultiplier(connectionId, 0.33);

    expect(update).toHaveBeenCalledWith(
      'priceMultiplier',
      { [connectionId]: 0.33 },
      1,
    );
  });

  it('refuses what is not a coefficient', () => {
    for (const input of ['half', '-1', 'NaN', '1.5']) expect(parsePriceCoefficient(input).ok).toBe(false);
  });

  it('keeps the coefficients of other connections when it writes one', async () => {
    stored = { roam: 0.8 };
    await writeKeyPriceMultiplier('unode', 0.33);
    expect(update).toHaveBeenLastCalledWith('priceMultiplier', { roam: 0.8, unode: 0.33 }, 1);
  });

  it('retains the legacy scalar rate for other connections when setting a per-key coefficient', async () => {
    stored = 0.4;
    await writeKeyPriceMultiplier('unode', 1, ['unode', 'roam', 'custom:lab']);
    expect(update).toHaveBeenLastCalledWith('priceMultiplier', { unode: 1, roam: 0.4, 'custom:lab': 0.4 }, 1);
  });

  it('uses the same blank rule for validation and storage', () => {
    expect(parsePriceCoefficient('')).toEqual({ ok: true, value: 1 });
    expect(parsePriceCoefficient('   ')).toEqual({ ok: true, value: 1 });
    expect(parsePriceCoefficient('0')).toEqual({ ok: true, value: 0 });
    expect(parsePriceCoefficient('1')).toEqual({ ok: true, value: 1 });
  });
});

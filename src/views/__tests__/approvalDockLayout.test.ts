import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

import { APPROVAL_DOCK_HYSTERESIS_PX, shouldInlineApprovalDock } from '../approvalDockLayout';
import { evaluateWiring, extensionFunction } from './support/extensionWiring';

describe('content-aware Workbench approval dock', () => {
  it('offers a single session choice on the native install dialog', async () => {
    const seen: string[][] = [];
    const choose = evaluateWiring<(...args: unknown[]) => Promise<{ action: string }>>(
      extensionFunction('nativeCommandApprovalChoice'), { vscode: { window: {
        showWarningMessage: async (_message: string, _options: unknown, ...actions: string[]) => {
          seen.push(actions);
          return 'Allow this session';
        },
      } } });
    expect(await choose('npm install sample', 'npm install', undefined, false, 'Bash', false,
      undefined, 'Your yes covers ordinary package installs.')).toEqual({ action: 'once' });
    expect(seen).toEqual([['Deny', 'Allow this session', 'Allow for project']]);
  });

  it('reuses the one-time decision when a native command card changes to Run and continue', () => {
    const source = readFileSync(join(process.cwd(), 'src/views/ChatViewProvider.ts'), 'utf8');
    const start = source.indexOf('    function approvalActions(req) {');
    const end = source.indexOf('\n    function ', start + 1);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const actions = new Function(`${source.slice(start, end)}\nreturn approvalActions;`)();
    const offer = { kind: 'command', singleUseOnly: true, codexGrantFolder: 'fixture folder' };
    expect(actions(offer)[0]).toMatchObject({ action: 'once', label: 'Allow once' });
    const remembered = { ...offer, conversationApproval: 'Your yes covers later ordinary pushes.' };
    expect(actions(remembered)).toEqual([
      { ...actions(offer)[0], label: 'Allow in this conversation' },
      ...actions(offer).slice(1),
    ]);
    const packages = { kind: 'command', packageSessionApproval: 'Package scope' };
    expect(actions(packages).map(({ label }: { label: string }) => label))
      .toEqual(['Allow this session', 'Allow for project', 'Deny']);
    expect(actions({ ...offer, ...packages })[0]).toMatchObject({ action: 'once', label: 'Allow this session' });
    expect(actions({ ...packages, nativeCommandPaused: true })).toEqual([
      { action: 'once', label: 'Run and continue', cls: 'primary' },
      { action: 'deny', label: 'Deny', cls: 'danger' },
    ]);
  });

  it.each([
    { viewportHeight: 500, columnRequiredHeight: 689, expected: true },
    { viewportHeight: 540, columnRequiredHeight: 689, expected: true },
    { viewportHeight: 600, columnRequiredHeight: 733, expected: true },
    { viewportHeight: 660, columnRequiredHeight: 733, expected: true },
    { viewportHeight: 800, columnRequiredHeight: 733, expected: false },
  ])(
    'chooses the safe dock layout at the $viewportHeight px field-repro height',
    ({ viewportHeight, columnRequiredHeight, expected }) => {
      expect(shouldInlineApprovalDock({
        viewportHeight,
        columnRequiredHeight,
        hasPendingDecision: true,
        currentlyInline: false,
      })).toBe(expected);
    },
  );

  it('enters only when a pending decision makes the column exceed the viewport', () => {
    const atBoundary = {
      viewportHeight: 700,
      columnRequiredHeight: 700,
      hasPendingDecision: true,
      currentlyInline: false,
    };

    expect(shouldInlineApprovalDock(atBoundary)).toBe(false);
    expect(shouldInlineApprovalDock({ ...atBoundary, columnRequiredHeight: 701 })).toBe(true);
    expect(shouldInlineApprovalDock({ ...atBoundary, columnRequiredHeight: 900, hasPendingDecision: false })).toBe(false);
  });

  it('requires 24 px of clearance before returning an inline dock to floating', () => {
    const inline = {
      viewportHeight: 800,
      hasPendingDecision: true,
      currentlyInline: true,
    };

    expect(shouldInlineApprovalDock({
      ...inline,
      columnRequiredHeight: 800 - APPROVAL_DOCK_HYSTERESIS_PX + 1,
    })).toBe(true);
    expect(shouldInlineApprovalDock({
      ...inline,
      columnRequiredHeight: 800 - APPROVAL_DOCK_HYSTERESIS_PX,
    })).toBe(false);
  });

  it('keeps every class-triggered declaration identical to the short-viewport fallback', () => {
    const source = readFileSync(join(process.cwd(), 'src/views/ChatViewProvider.ts'), 'utf8');
    expect(source).toContain('const shouldInlineApprovalDock = ${shouldInlineApprovalDock.toString()};');
    expect(source).toContain("document.body.classList.toggle('approval-dock-inline', shouldInlineApprovalDock({");
    expect(source).toContain('columnRequiredHeight: hasPendingDecision ? minimumApprovalColumnHeight() : 0');
    const mediaStart = source.indexOf('@media (max-height: 560px)');
    const mediaEnd = source.indexOf('@media (max-width: 620px)', mediaStart);
    expect(mediaStart).toBeGreaterThan(0);
    expect(mediaEnd).toBeGreaterThan(mediaStart);
    const media = source.slice(mediaStart, mediaEnd);

    const pairs = [
      ['body.container-workbench:where(.approval-dock-inline)', 'body.container-workbench'],
      ['body.container-workbench:where(.approval-dock-inline) .composer-dock', 'body.container-workbench .composer-dock'],
      ['body.container-workbench:where(.approval-dock-inline) .composer-shell', 'body.container-workbench .composer-shell'],
      ['body.container-workbench:where(.approval-dock-inline) .composer-shell textarea', 'body.container-workbench .composer-shell textarea'],
      ['body.container-workbench:where(.approval-dock-inline) #transcript', 'body.container-workbench #transcript'],
      ['body.container-workbench:where(.approval-dock-inline).rail-open .inspector', 'body.container-workbench.rail-open .inspector'],
      // v0.9.106: a dock back in the column keeps no floating reservation below the decision either.
      ['body.container-workbench:where(.approval-dock-inline) #approvals:not([hidden])', 'body.container-workbench #approvals:not([hidden])'],
    ] as const;

    for (const [classSelector, mediaSelector] of pairs) {
      expect(ruleDeclarations(source, classSelector), classSelector)
        .toBe(ruleDeclarations(media, mediaSelector));
    }
  });

  it('gives a dock that returned to the column the width of the column', () => {
    // Field report, 2026-10-10: with the bottom panel open the Workbench was under 560 px tall, and the
    // composer stood in the middle at the width of its own buttons. The dock is a flex item of a column
    // whose children are centred; with the floating rule's width: auto it shrinks to its content there.
    const source = readFileSync(join(process.cwd(), 'src/views/ChatViewProvider.ts'), 'utf8');
    const column = 'width: min(100%, 1040px)';
    expect(source).toContain(`body.container-workbench > *, body.container-workbench > .chat-header > * { ${column}; align-self: center; }`);
    // The floating dock spans the viewport and must keep doing so; only the dock in flow takes the column.
    const floatingStart = source.indexOf('body.container-workbench .composer-dock {');
    expect(source.slice(floatingStart, source.indexOf('}', floatingStart))).toContain('position: fixed; left: 0; right: 0; bottom: 0; width: auto;');

    const mediaStart = source.indexOf('@media (max-height: 560px)');
    const media = source.slice(mediaStart, source.indexOf('@media (max-width: 620px)', mediaStart));
    for (const declarations of [
      ruleDeclarations(source, 'body.container-workbench:where(.approval-dock-inline) .composer-dock'),
      ruleDeclarations(media, 'body.container-workbench .composer-dock'),
    ]) {
      expect(declarations).toContain('position: static;');
      expect(declarations).toContain(`${column};`);
      expect(declarations).not.toContain('width: auto');
    }
  });
});

function ruleDeclarations(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) {
    throw new Error(`CSS rule not found: ${selector}`);
  }
  const open = source.indexOf('{', start);
  const close = source.indexOf('}', open);
  if (open < 0 || close < 0) {
    throw new Error(`CSS rule is incomplete: ${selector}`);
  }
  return source.slice(open + 1, close).replace(/\s+/g, ' ').trim();
}

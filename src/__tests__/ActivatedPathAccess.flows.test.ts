import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { WebviewElement } from '../views/__tests__/support/webviewBoot';
import {
  type chatScreen, elsewhere, installActivatedExtension, lastToolResult, pumpWhile, replies, scripts,
} from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The running request waits for the refusal, the grant receipt, and the retried read.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => { screen = ready.screen; });

describe('outside file access through activation', () => {
  it.each(['running', 'ended'] as const)('offers Read first for a refused read with the request %s', async (state) => {
    const folder = fs.mkdtempSync(path.join(elsewhere, 'skill-'));
    const target = path.join(folder, 'SKILL.md');
    const contents = `Synthetic skill for the ${state} request.`;
    fs.writeFileSync(target, contents);
    const running = state === 'running';
    const reply = `Finished the ${state} skill request.`;
    const calls = [{ name: 'read_file', args: { path: target } }];
    let refused: string | undefined;
    let retried: string | undefined;
    let release!: () => void;
    const retry = new Promise<void>((resolve) => { release = resolve; });
    scripts.set('dev-model', async (request) => {
      const result = lastToolResult(request);
      if (!result) return { calls };
      if (refused === undefined) {
        refused = result;
        if (running) { await retry; return { calls }; }
      } else {
        retried = result;
      }
      return { text: reply };
    });

    const pickKey = 'vscode.window.showQuickPick';
    const previousPick = host.overrides[pickKey];
    const picker = vi.fn(async (items: Array<{ label: string }>) => running ? items[0] : items.find(item => item.label === 'Read + Write — For this session'));
    host.overrides[pickKey] = picker;
    const warningStart = host.warnings.length;
    try {
      await screen.select('dev');
      await screen.send(`Read the synthetic skill for the ${state} request.`);
      await pumpWhile(() => running ? refused === undefined : !replies('dev').includes(reply), screen.pump);
      expect(refused).not.toContain(contents);
      expect.soft(host.warnings.slice(warningStart), 'notice identifies the refused read').toEqual([expect.stringContaining(`couldn’t read it. Work continues without it.\nChoose Grant access. A grant won’t restart the request. ${target}`)]);
      const descendants = (node: WebviewElement): WebviewElement[] => {
        const children = Array.isArray(node.children) ? node.children as WebviewElement[] : [];
        return children.flatMap(child => [child, ...descendants(child)]);
      };
      const card = descendants(screen.page().elements.get('transcript')!).reverse().find(node =>
        String(node.className).includes('outcome-repair') && descendants(node).some(child => String(child.textContent).includes(target)));
      expect(card).toBeDefined();
      const items = descendants(card!);
      expect.soft(items.some(node => String(node.textContent).includes('Read access is needed')), 'read operation on the card').toBe(true);
      const button = items.find(node => node.textContent === 'Grant access');
      expect(button).toBeDefined();
      screen.page().dispatchElementEvent(button!, 'click');
      await screen.pump();
      expect(picker).toHaveBeenCalledTimes(1);
      expect(picker.mock.calls[0][0].map(item => item.label), 'Read options precede Read + Write options').toEqual(running
        ? ['Read — For this request', 'Read — For this session', 'Read + Write — For this request', 'Read + Write — For this session']
        : ['Read — For this session', 'Read + Write — For this session']);
      const receipt = running ? 'File SKILL.md — Read access granted' : 'File SKILL.md — Read + Write access granted';
      await pumpWhile(() => !screen.transcript().includes(receipt), screen.pump);
      release();
      if (running) {
        await pumpWhile(() => !replies('dev').includes(reply), screen.pump);
        expect(retried).toContain(contents);
      }
    } finally {
      release();
      host.overrides[pickKey] = previousPick;
    }
  });
});

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import { WebSocket } from 'ws';
import { projectionFixture } from './transcriptFixture';
import type { WebviewBootResult } from './webviewBoot';

interface Fixture {
  html: string;
  boot: WebviewBootResult;
  base: Record<string, unknown>;
}

/** Run with UNODE_TRANSCRIPT_BROWSER set to an installed Edge or Chromium executable. */
export async function checkTranscriptChromium(executable: string, fixture: (container: 'sidebar' | 'workbench') => Fixture) {
  const profile = await mkdtemp(join(tmpdir(), 'unode-transcript-profile-'));
  const browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostics = '';
  let launchError: Error | undefined;
  browser.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
  browser.on('error', error => { launchError = error; });
  let socket: WebSocket | undefined;
  try {
    const target = await vi.waitFor(async () => {
      if (launchError) throw launchError;
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
      const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json() as Array<{
        type: string; webSocketDebuggerUrl: string;
      }>;
      const tab = targets.find(candidate => candidate.type === 'page');
      if (!tab) throw new Error('Chromium page target is not ready');
      return tab;
    }, { timeout: 12_000 });
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, 'open');
    const page = socket;
    let sequence = 0;
    function cdp(method: string, params: object = {}): Promise<any> {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { page.off('message', receive); reject(new Error(method + ' timed out')); }, 6000);
        const receive = (raw: Buffer) => {
          const message = JSON.parse(raw.toString());
          if (message.id !== id) return;
          clearTimeout(timeout);
          page.off('message', receive);
          if (message.error) reject(new Error(method + ' ' + message.error.message));
          else resolve(message.result);
        };
        page.on('message', receive);
        page.send(JSON.stringify({ id, method, params }));
      });
    }
    async function evaluate(expression: string): Promise<any> {
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
    await cdp('Network.enable');
    await cdp('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
    await cdp('Page.enable');
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.messages = [];
      window.acquireVsCodeApi = () => ({ getState: () => undefined, setState() {}, postMessage: message => messages.push(message) });
      window.deliver = data => window.dispatchEvent(new MessageEvent('message', { data }));
    ` });

    for (const container of ['sidebar', 'workbench'] as const) {
      const { html, boot, base } = fixture(container);
      const file = join(profile, container + '.html');
      await writeFile(file, html);
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: container === 'sidebar' ? 310 : 950, height: 480, deviceScaleFactor: 1, mobile: false,
      });
      await cdp('Page.navigate', { url: pathToFileURL(file).href });
      const request = await vi.waitFor(async () => {
        const pending = await evaluate('location.pathname.endsWith(' + JSON.stringify('/' + container + '.html') +
          ') && window.messages?.find(m => m.command === "transcriptSnapshotRequest")');
        expect(pending, container).toBeTruthy();
        return pending;
      });
      const now = new Date().toISOString();
      const reply = (seq: number) => {
        const text = 'Earlier reply ' + seq;
        return { kind: 'message', role: 'agent', ts: now, seq, text,
          blocks: [{ type: 'paragraph', spans: [{ type: 'text', text }] }] };
      };
      const history = Array.from({ length: 65 }, (_, index) => reply(index + 1));
      const card = { kind: 'tool', id: 'write', phase: 'result', ts: now, seq: 66,
        name: 'write_file', category: 'edit', title: 'Write notes', ok: true };
      const initialRows = [...history, card];
      const running = { ...base, runningAgentIds: ['dev'], smoothStreaming: false };
      const initial = projectionFixture(boot, running, initialRows);
      expect(initial).toMatchObject({ command: 'transcriptSnapshot', page: request.page, selection: request.selection });
      await evaluate(`
        window.chat = document.getElementById('transcript');
        window.line = () => document.getElementById('thinking-indicator');
        window.readView = () => ({ top: chat.scrollTop, gap: chat.scrollHeight - chat.clientHeight - chat.scrollTop });
        window.raf = () => new Promise(resolve => requestAnimationFrame(resolve));
        window.wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        window.quietBottom = async () => {
          await wait(550);
          chat.scrollTop = chat.scrollHeight;
          await raf();
        };
        window.sample = async (message, count = 16) => {
          const before = readView();
          deliver(message);
          const frames = [];
          for (let i = 0; i < count; i++) { await raf(); frames.push(readView()); }
          return { before, frames, line: line().textContent, lineHeight: line().getBoundingClientRect().height };
        };
        deliver(${JSON.stringify(initial)});
      `);
      await vi.waitFor(async () => expect(await evaluate('chat.querySelectorAll("[data-projection-ids]").length')).toBe(initialRows.length));
      await evaluate(`(async () => {
        await quietBottom();
        window.control = chat.querySelector('.tool-expand');
        control.focus({ preventScroll: true });
        await raf();
      })()`);
      expect(await evaluate('document.activeElement === control && chat.contains(control)')).toBe(true);
      expect((await evaluate('readView()')).top, container).toBeGreaterThan(600);

      let previousHeight = await evaluate('line().getBoundingClientRect().height');
      let heightChanged = false;
      for (const follow of [true, false]) {
        if (!follow) await evaluate(`(async () => { chat.scrollTop = Math.floor(chat.scrollTop / 2); await raf(); })()`);
        for (const step of [1, 2, 3]) {
          const kb = step + (follow ? 10 : 20);
          const phase = { phase: 'responding', preparingTool: true, phaseStartedAt: now, turnStartedAt: now,
            toolInput: { target: 'notes.txt', bytes: kb * 1024 }, progressSummary: step === 2 ? 'Writing notes\n'.repeat(12) : '' };
          const tick = projectionFixture(boot, { ...running, turnPhases: { dev: phase } }, initialRows, false, { delta: true });
          expect(tick.command).toBe('transcriptDelta');
          const sample = await evaluate('sample(' + JSON.stringify(tick) + ')');
          expect(sample.line, container).toContain(kb + ' KB so far');
          expect(await evaluate('document.activeElement === control && chat.contains(control)')).toBe(true);
          if (follow) expect(Math.abs(sample.before.gap), container).toBeLessThanOrEqual(1);
          else expect(sample.before.gap, container).toBeGreaterThan(48);
          const distances = sample.frames.map((frame: { top: number; gap: number }) => follow ? frame.gap : frame.top - sample.before.top);
          const description = follow ? ' bottom gaps' : ' reader offset changes';
          expect(Math.max(...distances.map(Math.abs)), container + description + ': ' + distances.join(', ')).toBeLessThanOrEqual(1);
          heightChanged ||= previousHeight !== sample.lineHeight;
          previousHeight = sample.lineHeight;
        }
      }
      expect(heightChanged, container + ' live line height changed').toBe(true);

      const progressTick = (kb: number) => projectionFixture(boot, { ...running, turnPhases: { dev: {
        phase: 'responding', preparingTool: true, phaseStartedAt: now, turnStartedAt: now,
        toolInput: { target: 'notes.txt', bytes: kb * 1024 },
      } } }, initialRows, false, { delta: true });
      const scrolled = await evaluate(`(async () => {
        await quietBottom();
        const before = readView();
        deliver(${JSON.stringify(progressTick(31))});
        chat.scrollTop = Math.floor(before.top / 2);
        const chosen = chat.scrollTop;
        const end = performance.now() + 700;
        let drift = 0;
        do { await raf(); drift = Math.max(drift, Math.abs(chat.scrollTop - chosen)); } while (performance.now() < end);
        return { before, chosen, drift, line: line().textContent };
      })()`);
      expect(scrolled.line, container).toContain('31 KB so far');
      expect(Math.abs(scrolled.before.gap), container).toBeLessThanOrEqual(1);
      expect(scrolled.before.top - scrolled.chosen, container).toBeGreaterThan(48);
      expect(scrolled.drift, container + ' immediate upward scroll drift').toBeLessThanOrEqual(1);

      const keyStart = await evaluate(`(async () => {
        await quietBottom();
        control.focus({ preventScroll: true });
        const before = readView();
        deliver(${JSON.stringify(progressTick(32))});
        window.keySample = (async () => {
          const deadline = performance.now() + 1500;
          let movedAt;
          let lowest = before.top;
          let rebound = 0;
          do {
            await raf();
            lowest = Math.min(lowest, chat.scrollTop);
            if (lowest < before.top - 1) movedAt ??= performance.now();
            if (movedAt !== undefined) rebound = Math.max(rebound, chat.scrollTop - lowest);
          } while (performance.now() < (movedAt === undefined ? deadline : movedAt + 700));
          return { moved: before.top - lowest, rebound };
        })();
        return { before, focused: document.activeElement === control, line: line().textContent };
      })()`);
      const pageUp = { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 };
      await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...pageUp });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...pageUp });
      const keyed = await evaluate('keySample');
      expect(keyStart.line, container).toContain('32 KB so far');
      expect(keyStart.focused, container).toBe(true);
      expect(Math.abs(keyStart.before.gap), container).toBeLessThanOrEqual(1);
      expect(keyed.moved, container + ' Page Up movement').toBeGreaterThan(48);
      expect(keyed.rebound, container + ' Page Up rebound').toBeLessThanOrEqual(1);

      const idleUpdate = projectionFixture(boot, base, initialRows, false, { delta: true });
      const growth = await evaluate(`(async () => {
        await quietBottom();
        const before = readView();
        deliver(${JSON.stringify(idleUpdate)});
        await wait(120);
        const spacer = document.createElement('div');
        spacer.style.flex = '0 0 160px';
        chat.appendChild(spacer);
        const grown = readView();
        await wait(550);
        const settled = readView();
        spacer.remove();
        return { before, grown, settled };
      })()`);
      expect(Math.abs(growth.before.gap), container).toBeLessThanOrEqual(1);
      expect(growth.grown.gap, container + ' late content growth').toBeGreaterThan(48);
      expect(Math.abs(growth.settled.gap), container + ' gap after late growth settles').toBeLessThanOrEqual(1);

      for (const remove of [false, true]) {
        await evaluate(`(async () => { chat.scrollTop = chat.scrollHeight; await raf();
          window.control = chat.querySelector('.tool-expand'); control.focus({ preventScroll: true }); await raf(); })()`);
        expect(await evaluate('document.activeElement === control')).toBe(true);
        const rowsAfter = remove ? [...history, reply(67), reply(68)] : [...history, { ...card, title: 'Updated notes' }, reply(67)];
        const update = projectionFixture(boot, running, rowsAfter, false, { delta: true });
        const sample = await evaluate('sample(' + JSON.stringify(update) + ', 42)');
        expect(await evaluate('!control.isConnected && chat.contains(document.activeElement)')).toBe(true);
        expect(await evaluate(`chat.textContent.includes(${JSON.stringify(remove ? 'Earlier reply 68' : 'Updated notes')})`)).toBe(true);
        expect(Math.abs(sample.before.gap)).toBeLessThanOrEqual(1);
        const offsets = sample.frames.map((frame: { top: number }) => Math.round(frame.top - sample.before.top));
        expect(Math.min(...offsets), container + ' offsets after focused card ' + (remove ? 'removal' : 'replacement') + ': ' + offsets.join(', ')).toBeGreaterThanOrEqual(-1);
        expect(Math.abs(sample.frames.at(-1).gap)).toBeLessThanOrEqual(1);
      }
      expect(await evaluate('messages.filter(m => m.command === "transcriptSnapshotRequest").length')).toBe(1);

      await cdp('Emulation.setDeviceMetricsOverride', {
        width: 325, height: container === 'sidebar' ? 210 : 500, deviceScaleFactor: 1, mobile: false,
      });
      const compact = projectionFixture(boot, { ...base, pendingApprovals: [{
        id: 'layout-only', kind: 'command', agentId: 'dev', agentName: 'Developer', command: 'echo report',
        warning: 'Details about the command to review. '.repeat(18),
      }] }, initialRows, false, { delta: true });
      const layout = await evaluate(`(async () => {
        deliver(${JSON.stringify(compact)});
        await raf(); await raf();
        const mode = document.querySelector('.mode-toggle').getBoundingClientRect();
        const topbar = document.querySelector('.topbar').getBoundingClientRect();
        const facts = document.querySelector('.session-summary').getBoundingClientRect();
        const latest = document.getElementById('backToLatest');
        latest.hidden = false;
        return { modeBottom: mode.bottom, modeRight: mode.right, topbarBottom: topbar.bottom, topbarRight: topbar.right,
          factsTop: facts.top, latestTop: latest.getBoundingClientRect().top };
      })()`);
      expect(layout.modeRight, container).toBeLessThanOrEqual(layout.topbarRight + 1);
      if (container === 'workbench') expect(layout.modeBottom).toBeLessThanOrEqual(layout.factsTop + 1);
      else expect(layout.latestTop).toBeGreaterThanOrEqual(layout.topbarBottom - 1);
    }
  } catch (error) {
    throw new Error('Chromium transcript check failed. ' + diagnostics, { cause: error });
  } finally {
    socket?.close();
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      const exited = once(browser, 'exit');
      browser.kill();
      await exited;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import { WebSocket } from 'ws';

interface BrowserFixture {
  html: string;
  generation: string;
  projection: unknown;
}

/** Run with UNODE_PREVIEW_BROWSER set to an installed Edge or Chromium executable. */
export async function checkVoicePreviewChromium(executable: string, fixture: (container: 'sidebar' | 'workbench') => BrowserFixture) {
  const profile = await mkdtemp(join(tmpdir(), 'unode-preview-profile-'));
  const screenshots = await mkdtemp(join(tmpdir(), 'unode-preview-screenshots-'));
  const browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostics = '';
  browser.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
  let launchError: Error | undefined;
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
    async function cdp(method: string, params: object = {}): Promise<any> {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { page.off('message', receive); reject(new Error(method + ' timed out')); }, 5000);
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
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
    await cdp('Network.enable');
    await cdp('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
    await cdp('Page.enable');
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.messages = [];
      window.snapshots = [];
      window.acquireVsCodeApi = () => ({ getState: () => undefined, setState: state => snapshots.push(state),
        postMessage: message => messages.push(message) });
      window.deliver = data => window.dispatchEvent(new MessageEvent('message', { data }));
    ` });
    const themes = [
      { name: 'light', className: 'vscode-light', bg: '#ffffff', fg: '#171717', muted: '#555555' },
      { name: 'dark', className: 'vscode-dark', bg: '#242424', fg: '#eeeeee', muted: '#aaaaaa' },
      { name: 'high-contrast', className: 'vscode-high-contrast', bg: '#000000', fg: '#ffffff', muted: '#d0d0d0' },
    ];
    for (const container of ['sidebar', 'workbench'] as const) {
      const { html, generation, projection } = fixture(container);
      const file = join(profile, container + '.html');
      await writeFile(file, html);
      for (const theme of themes) {
        const testName = container + '-' + theme.name;
        await cdp('Emulation.setDeviceMetricsOverride', {
          width: container === 'sidebar' ? 310 : 950,
          height: theme.name === 'high-contrast' ? 360 : 760, deviceScaleFactor: 1, mobile: false,
        });
        await cdp('Page.navigate', { url: pathToFileURL(file).href + '?' + theme.name });
        await vi.waitFor(async () => {
          expect(await evaluate(`document.readyState === "complete" && location.search === ${JSON.stringify('?' + theme.name)} && !!document.getElementById("voiceStart")`)).toBe(true);
        });
        const header = { generation, agentId: 'member', attempt: 1, sessionId: 'browser-fixture' };
        await evaluate(`
          window.pick = id => document.getElementById(id);
          document.body.classList.add(${JSON.stringify(theme.className)});
          for (const [name, value] of Object.entries(${JSON.stringify({
            'input-background': theme.bg, 'input-foreground': theme.fg, 'input-border': theme.muted,
            'descriptionForeground': theme.muted, 'editor-background': theme.bg, 'foreground': theme.fg, 'focusBorder': '#007aff',
          })})) document.body.style.setProperty('--vscode-' + name, value);
          deliver(${JSON.stringify(projection)});
          deliver(${JSON.stringify({ ...header, command: 'voiceAvailability', revision: 100, disclosure: 'Synthetic dictation' })});
          pick('input').focus();
          window.draftState = () => { const input = pick('input'); return { value: input.value, start: input.selectionStart,
            end: input.selectionEnd, direction: input.selectionDirection, focused: document.activeElement === input }; };
        `);
        // The empty case paints only speech. The middle case also tests that an ordinary native edit survives cancellation.
        const empty = container === 'sidebar' && theme.name === 'light';
        const draft = empty ? '' : 'draft prefix ' + 'a long draft suffix '.repeat(65);
        if (draft) await cdp('Input.insertText', { text: draft });
        await evaluate(`pick('input').setSelectionRange(0, ${empty ? 0 : 12}, 'backward');`);
        const before = await evaluate('draftState()');
        expect(before.value).toBe(draft);
        expect(before.focused).toBe(true);
        await evaluate(`pick('voiceStart').click(); deliver(${JSON.stringify({ ...header, command: 'voiceState',
          state: 'recording', status: 'Listening', elapsedMs: 0 })});`);
        expect(await evaluate('messages.some(m => m.command === "voiceStart")')).toBe(true);
        const preview = theme.name === 'high-contrast' ? 'wrapping preview '.repeat(57) + 'newest' : 'visible words';
        await evaluate(`
          pick('input').scrollIntoView({ block: 'nearest' });
          deliver(${JSON.stringify({ ...header, command: 'voicePreview', text: preview })});
          pick('input').dispatchEvent(new Event('selectionchange'));
        `);
        await vi.waitFor(async () => {
          expect(await evaluate('!pick("voiceDraftPreview").hidden && !!pick("voiceDraftWords").firstChild')).toBe(true);
        }, { timeout: 2500 });
        const geometry = await evaluate(`(() => {
          const box = pick('voiceDraftPreview'), words = pick('voiceDraftWords'), input = pick('input');
          const viewport = box.getBoundingClientRect(), textarea = input.getBoundingClientRect();
          const range = document.createRange();
          range.setStart(words.firstChild, words.textContent.trimEnd().length - 1);
          range.setEnd(words.firstChild, words.textContent.trimEnd().length);
          const glyph = range.getBoundingClientRect();
          const x = (glyph.left + glyph.right) / 2, y = (glyph.top + glyph.bottom) / 2;
          const transparentToPointer = document.elementFromPoint(x, y) === input;
          box.style.pointerEvents = 'auto';
          const hit = box.contains(document.elementFromPoint(x, y));
          box.style.pointerEvents = '';
          let clipped = false;
          for (let node = box.parentElement; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            if (style.clipPath !== 'none' || (style.overflowY !== 'visible' && (y < rect.top || y > rect.bottom)) ||
              (style.overflowX !== 'visible' && (x < rect.left || x > rect.right))) clipped = true;
          }
          return { hit, transparentToPointer, clipped, y, top: viewport.top, bottom: viewport.bottom, width: viewport.width,
            height: viewport.height, scroll: box.scrollTop, glyphWidth: glyph.width, color: getComputedStyle(words).color,
            draftColor: getComputedStyle(box).color, focusBorder: getComputedStyle(box).borderTopColor,
            coversInput: ['left', 'top', 'right', 'bottom'].every(edge => Math.abs(viewport[edge] - textarea[edge]) < 1),
            prefix: pick('voiceDraftBefore').textContent, suffix: pick('voiceDraftAfter').textContent };
        })()`);
        expect(geometry, testName).toMatchObject({ hit: true, transparentToPointer: true, clipped: false, coversInput: true,
          focusBorder: 'rgb(0, 122, 255)', prefix: draft.slice(0, before.end), suffix: draft.slice(before.end) });
        expect(geometry.y).toBeGreaterThan(geometry.top);
        expect(geometry.y).toBeLessThan(geometry.bottom);
        expect(geometry.glyphWidth).toBeGreaterThan(0);
        expect(geometry.width).toBeGreaterThan(100);
        expect(geometry.height).toBeLessThanOrEqual(200);
        expect(geometry.color).not.toBe(geometry.draftColor);
        if (theme.name === 'high-contrast') expect(geometry.scroll).toBeGreaterThan(0);
        const screenshot = await cdp('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(screenshots, testName + '.png'), Buffer.from(screenshot.data, 'base64'));
        await evaluate(`pick('voiceDraftWords').style.visibility = 'hidden';`);
        const withoutGlyphs = await cdp('Page.captureScreenshot', { format: 'png' });
        expect(screenshot.data).not.toBe(withoutGlyphs.data);
        await evaluate(`pick('voiceDraftWords').style.visibility = ''; pick('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));`);
        expect(await evaluate('pick("voiceDraftPreview").hidden')).toBe(true);
        expect(await evaluate('draftState()')).toEqual(before);
        if (draft) {
          expect(await evaluate('document.execCommand("undo")')).toBe(true);
          expect((await evaluate('draftState()')).value).toBe('');
        }
      }
    }
    console.log('Voice preview screenshots saved in ' + screenshots);
  } catch (error) {
    throw new Error('Chromium voice preview check failed. ' + diagnostics, { cause: error });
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

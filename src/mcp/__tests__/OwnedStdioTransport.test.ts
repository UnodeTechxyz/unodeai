import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { ReadBuffer, STDIO_DEFAULT_MAX_BUFFER_SIZE, deserializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { McpStdioLineBuffer } from '../McpStdioLineBuffer';
import { OwnedStdioTransport } from '../OwnedStdioTransport';
import { stdioChildEnvironment } from '../stdioChildEnvironment';
import { captureChildProcessTree, HostShutdown, terminateCapturedChildTree } from '../../backend/processTree';
import { minimalInheritedEnv, createRealMcpClient } from '../RealMcpClient';
import { testMcpConnection } from '../McpConnectionTest';
import { MCPHub } from '../MCPHub';

// These cases exercise the actual spawn and SDK protocol, but substitute the OS observer.
// The native tree assertions remain in RealMcpLifecycle.integration.test.ts.
vi.mock('../../backend/processTree', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../backend/processTree')>(),
  captureChildProcessTree: vi.fn(),
  terminateCapturedChildTree: vi.fn(),
}));
const capture = vi.mocked(captureChildProcessTree);
const stop = vi.mocked(terminateCapturedChildTree);

beforeEach(() => {
  capture.mockReset();
  capture.mockImplementation(async child => ({ child, rows: [],
    ...(child.exitCode !== null || child.signalCode !== null ? { problem: 'the root had already ended' } : {}) }));
  stop.mockReset();
  stop.mockImplementation(async ({ child, problem }) => {
    if (problem) return { status: 'unknown', detail: problem };
    if (child.exitCode !== null || child.signalCode !== null) return { status: 'confirmed-stopped' };
    child.kill(); // only the single owned test fixture; no native process-list call
    return { status: 'confirmed-stopped' };
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('MCP stdio framing', () => {
  it('matches SDK results and parse errors at every byte split', () => {
    const packet = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"text":"é漢😀"}}\r\nbad line\n{"jsonrpc":"2.0","method":"ping"}\n');
    const captureResult = (read: () => unknown): unknown => {
      try { return read(); } catch (error) { return String(error); }
    };
    for (let split = 0; split <= packet.length; split++) {
      const old = new ReadBuffer();
      const current = new McpStdioLineBuffer();
      for (const chunk of [packet.subarray(0, split), packet.subarray(split)]) {
        old.append(chunk);
        const expected: unknown[] = [];
        for (let value = captureResult(() => old.readMessage()); value !== null; value = captureResult(() => old.readMessage())) {
          expected.push(value);
        }
        const actual = [...current.readLines(chunk)].map(line => captureResult(() => deserializeMessage(line)));
        expect(actual).toEqual(expected);
      }
    }
  });

  it('keeps the SDK cap and clears the partial line after an overrun', () => {
    const current = new McpStdioLineBuffer();
    const max = STDIO_DEFAULT_MAX_BUFFER_SIZE;
    expect([...current.readLines(Buffer.alloc(max - 1, 'x'))]).toEqual([]);
    expect([...current.readLines(Buffer.from('\n'))][0]).toHaveLength(max - 1);
    expect([...current.readLines(Buffer.alloc(max, 'x'))]).toEqual([]);
    expect(() => [...current.readLines(Buffer.from('\n'))]).toThrow(`ReadBuffer exceeded maximum size of ${max} bytes`);
    expect([...current.readLines(Buffer.from('next\n'))]).toEqual(['next']);
  });
});

describe('stdio child environment', () => {
  const inherited = { First: 'one', Path: 'inherited', MiXeD: 'unchanged' };
  const configured = { PATH: 'configured', Last: 'two' };

  it('normalizes Windows names with later entries winning and unrelated names in order', () => {
    expect(Object.entries(stdioChildEnvironment('win32', { ...inherited, ...configured })))
      .toEqual([['First', 'one'], ['Path', 'configured'], ['MiXeD', 'unchanged'], ['Last', 'two']]);
    expect(stdioChildEnvironment('win32', { PATH: 'inherited', Path: 'inherited' }, { PATH: 'configured' }))
      .toEqual({ PATH: 'configured' });
    expect(stdioChildEnvironment('win32', { PATH: 'inherited' }, { Path: 'configured' }))
      .toEqual({ PATH: 'configured' });
  });

  it.each(['darwin', 'linux'] as const)('keeps distinct names and insertion order on %s', platform => {
    expect(Object.entries(stdioChildEnvironment(platform, { ...inherited, ...configured })))
      .toEqual(Object.entries({ ...inherited, ...configured }));
  });

  it('does not return duplicate inherited Windows aliases before configured overrides', () => {
    expect(minimalInheritedEnv({ PATH: 'inherited', Path: 'inherited', SYSTEMROOT: 'windows', SystemRoot: 'windows' }, 'win32'))
      .toEqual({ PATH: 'inherited', SYSTEMROOT: 'windows' });
  });
});

describe('owned stdio connection', () => {
  it('refuses a new spawn after host shutdown begins', async () => {
    const shutdown = new HostShutdown();
    shutdown.begin();
    const transport = new OwnedStdioTransport({
      command: process.execPath, args: ['-e', ''], env: minimalInheritedEnv(),
    }, shutdown);
    try {
      await expect(transport.start()).rejects.toThrow('Stdio transport already started or closed.');
      expect(transport).toHaveProperty('child', undefined);
    } finally {
      await transport.close();
    }
  });

  it.each(['starting', 'mounted'] as const)('lets a %s server handle EOF at host shutdown', async state => {
    const shutdown = new HostShutdown();
    const transport = new OwnedStdioTransport({
      command: process.execPath,
      args: ['-e', 'process.stdin.on("end", () => { process.exitCode = 37; }); process.stdin.resume();'],
      env: minimalInheritedEnv(),
    }, shutdown);
    const onclose = vi.fn();
    transport.onclose = onclose;
    capture.mockImplementationOnce(async child => {
      expect(child.stdin?.writableEnded).toBe(false);
      return { child, rows: [] };
    });
    const starting = transport.start();
    try {
      if (state === 'mounted') await starting;
      shutdown.begin();
      // A mounted client also closes through the hub. A still-starting client relies on onBegin.
      if (state === 'mounted') await transport.close();
      await expect.poll(() => onclose.mock.calls.length, { timeout: 5_000 }).toBe(1);
      await starting;
      expect(capture).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      const { child } = stop.mock.calls[0][0];
      expect(child.stdin?.writableEnded).toBe(true);
      expect(child.exitCode).toBe(37);
    } finally {
      await transport.close();
    }
  });

  it('uses SDK framing and waits for the original child stop before releasing pipes, once', async () => {
    const transport = new OwnedStdioTransport({ command: process.execPath, env: minimalInheritedEnv(), args: ['-e',
      'process.stdin.on("data", data => { const m=JSON.parse(data); process.stdout.write("{\\"jsonrpc\\":\\"2.0\\","); process.stdout.write("\\"id\\":"+m.id+",\\"result\\":{}}\\n"); });'] });
    const onclose = vi.fn();
    const onmessage = vi.fn();
    transport.onclose = onclose;
    transport.onmessage = onmessage;
    let finish!: () => void;
    stop.mockImplementationOnce(({ child }) => new Promise(resolve => {
      expect(child.pid).toBeGreaterThan(0);
      expect(child.stdin?.writableEnded).toBe(true);
      finish = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); resolve({ status: 'confirmed-stopped' }); };
    }));
    try {
      await transport.start();
      await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
      await expect.poll(() => onmessage.mock.calls).toEqual([[{ jsonrpc: '2.0', id: 1, result: {} }]]);
      expect(stop).not.toHaveBeenCalled();
      const closing = transport.close();
      expect(transport.close()).toBe(closing);
      await expect.poll(() => stop.mock.calls.length).toBe(1);
      expect(onclose).not.toHaveBeenCalled();
      await expect(transport.send({ jsonrpc: '2.0', id: 2, method: 'ping' })).rejects.toThrow('Not connected');
      finish();
      await closing;
      expect(onclose).toHaveBeenCalledTimes(1);
    } finally {
      finish?.();
      await transport.close();
    }
  });

  it('keeps a private Test startup error and redacted early stderr', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(testMcpConnection({ id: 'fixture', name: 'fixture', transport: 'stdio', command: process.execPath,
      args: ['-e', 'process.stderr.write("fixture-secret failed\\n", () => process.exit(3));'],
      env: { FIXTURE_TOKEN: '${TOKEN}' },
    }, () => 'fixture-secret', new AbortController().signal)).rejects.toThrow(/Starting the test connection failed.*\[redacted\] failed/s);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith('[MCP] Process tree stop was not confirmed:', 'the root had already ended');
  });

  it('lets a real stdio server save its state 200 ms after EOF before close returns', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode-mcp-eof-'));
    const saved = path.join(dir, 'saved');
    const transport = new OwnedStdioTransport({ command: process.execPath, env: minimalInheritedEnv(), args: ['-e',
      `process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(saved)}, 'saved'), 200));`] });
    capture.mockImplementationOnce(async child => {
      expect(child.stdin?.writableEnded).toBe(false);
      expect(child.exitCode).toBeNull();
      return { child, rows: [] };
    });
    try {
      await transport.start();
      await transport.close();
      expect(await readFile(saved, 'utf8')).toBe('saved');
      expect(capture).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop.mock.calls[0][0]).toBe(await capture.mock.results[0].value);
    } finally {
      await transport.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('gives a hung root both published grace periods before observed forced stop', async () => {
    const transport = new OwnedStdioTransport({ command: process.execPath, env: minimalInheritedEnv(), args: ['-e',
      'process.stdin.resume(); setInterval(() => {}, 1000);'] });
    let signal!: ReturnType<typeof vi.spyOn>;
    capture.mockImplementationOnce(async child => {
      expect(child.stdin?.writableEnded).toBe(false);
      signal = vi.spyOn(child, 'kill').mockReturnValue(true); // simulate an ignored SIGTERM on every OS
      return { child, rows: [] };
    });
    stop.mockImplementationOnce(async ({ child }) => {
      signal.mockRestore();
      child.kill('SIGKILL'); // the single real test fixture, not a production fallback
      return { status: 'confirmed-stopped' };
    });
    await transport.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = transport.close();
    try {
      await vi.advanceTimersByTimeAsync(1999);
      expect(signal).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(1999);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      await vi.advanceTimersByTimeAsync(4000);
      vi.useRealTimers();
      await closing;
    }
  });

  it('reports an unconfirmed stop and releases local pipes without another kill', async () => {
    const transport = new OwnedStdioTransport({ command: process.execPath, env: minimalInheritedEnv(),
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'] });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let kill: ReturnType<typeof vi.spyOn> | undefined;
    capture.mockImplementationOnce(async child => {
      kill = vi.spyOn(child, 'kill');
      return { child, rows: [] };
    });
    stop.mockResolvedValueOnce({ status: 'unknown', detail: 'fixture list unavailable' });
    await transport.start();
    await transport.close();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('[MCP] Process tree stop was not confirmed:', 'fixture list unavailable');
  });

  it('cancels a private Test during hung initialize and awaits the owned stop', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode-mcp-cancel-'));
    const log = path.join(dir, 'started');
    const controller = new AbortController();
    let finish!: () => void;
    stop.mockImplementationOnce(({ child }) => new Promise(resolve => {
      finish = () => { if (child.exitCode === null && child.signalCode === null) child.kill(); resolve({ status: 'confirmed-stopped' }); };
    }));
    const tested = testMcpConnection({ id: 'fixture', name: 'fixture', transport: 'stdio', command: process.execPath,
      args: ['-e', `process.stdin.on('data', () => require('node:fs').writeFileSync(${JSON.stringify(log)}, 'ready'));`],
    }, () => undefined, controller.signal);
    let settled = false;
    const failed = expect(tested).rejects.toMatchObject({ name: 'AbortError' }).then(() => { settled = true; });
    try {
      await expect.poll(() => readFile(log, 'utf8').catch(() => '')).toBe('ready');
      controller.abort();
      await expect.poll(() => stop.mock.calls.length).toBe(1);
      expect(settled).toBe(false);
      finish();
      await failed;
    } finally {
      controller.abort();
      if (!finish) await expect.poll(() => stop.mock.calls.length).toBe(1);
      finish?.();
      await tested.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps missing command errors on the real factory path', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const command = path.join(os.tmpdir(), 'unode-fixture-missing-mcp', 'missing-command');
    await expect(createRealMcpClient({ id: 'fixture', name: 'fixture', transport: 'stdio', command }, {}, []))
      .rejects.toThrow(process.platform === 'win32' ? /Connection closed|ENOENT/ : /ENOENT/);
  });

  it('preserves configured wrapper lookup and argument boundaries', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode-mcp-wrapper-'));
    const bin = path.join(dir, 'bin with spaces');
    await mkdir(bin);
    const script = path.join(bin, 'fixture.cjs');
    const command = process.platform === 'win32' ? 'fixture.cmd' : 'fixture';
    const args = ['two words', 'plain'];
    const wrapper = process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`;
    try {
      await writeFile(script, 'process.stdout.write(JSON.stringify({ jsonrpc:"2.0", id:1, result:{ args:process.argv.slice(2),cwd:process.cwd() }} )+"\\n");');
      await writeFile(path.join(bin, command), wrapper, { mode: 0o700 });
      const transport = new OwnedStdioTransport({ command, args, env: stdioChildEnvironment(process.platform, minimalInheritedEnv(), { PATH: bin }) });
      const onmessage = vi.fn();
      transport.onmessage = onmessage;
      const closed = new Promise<void>(resolve => { transport.onclose = resolve; });
      try {
        await transport.start();
        await expect.poll(() => onmessage.mock.calls).toEqual([[{ jsonrpc: '2.0', id: 1, result: { args, cwd: process.cwd() } }]]);
        await closed;
      } finally {
        await transport.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('round trips ordinary arguments through a Windows batch shim in a spaced path', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode mcp argv-'));
    const command = path.join(dir, 'fixture.cmd');
    const args = ['two words', 'first', 'second', 'café', 'folder name\\file.txt'];
    const transport = new OwnedStdioTransport({ command, args, env: minimalInheritedEnv() });
    const onmessage = vi.fn();
    transport.onmessage = onmessage;
    try {
      await writeFile(path.join(dir, 'fixture.cjs'),
        'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{args:process.argv.slice(2)}})+"\\n");');
      await writeFile(command, `@echo off\r\n"${process.execPath}" "%~dp0fixture.cjs" %*\r\n`);
      await transport.start();
      await expect.poll(() => onmessage.mock.calls).toEqual([[{ jsonrpc: '2.0', id: 1, result: { args } }]]);
    } finally {
      await transport.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.runIf(process.platform === 'win32')('rejects a multiline batch argument before retaining a child and closes cleanly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode mcp multiline-'));
    const command = path.join(dir, 'fixture.cmd');
    const transport = new OwnedStdioTransport({ command, args: ['first line\nsecond line'], env: minimalInheritedEnv() });
    const onclose = vi.fn();
    transport.onclose = onclose;
    try {
      await writeFile(command, '@echo off\r\n');
      const starting = transport.start();
      await expect(starting).rejects.toThrow(TypeError);
      await expect(starting).rejects.toThrow(/cannot contain line breaks.*cmd\.exe/i);
      expect(transport).toHaveProperty('child', undefined);
      await expect(transport.close()).resolves.toBeUndefined();
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(capture).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally {
      await transport.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it.runIf(process.platform === 'win32')('round trips literal punctuation and whitespace through the direct node executable', async () => {
    const args = ['two words', 'first', 'second', 'café', 'folder name\\file.txt', 'Research & Development',
      '^', '|', '<', '>', '%PATH%', '!x!', 'a "quote"', 'backslash\\"quote', 'first line\nsecond line'];
    const transport = new OwnedStdioTransport({ command: process.execPath, env: minimalInheritedEnv(), args: ['-e',
      'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{args:process.argv.slice(1)}})+"\\n");', '--', ...args] });
    const onmessage = vi.fn();
    transport.onmessage = onmessage;
    try {
      await transport.start();
      await expect.poll(() => onmessage.mock.calls).toEqual([[{ jsonrpc: '2.0', id: 1, result: { args } }]]);
    } finally {
      await transport.close();
    }
  });

  it('Test enumerates tools and joins owned cleanup, retaining the explicit env and secret order', async () => {
    const fixture = path.join(__dirname, 'fixtures', 'stdio-mcp-server.cjs');
    const config = { id: 'fixture', name: 'fixture', transport: 'stdio' as const, command: process.execPath,
      args: [fixture], env: { UNODE_MCP_FIXTURE_TOKEN: '${TOKEN}' } };
    await expect(testMcpConnection(config, () => 'fixture-secret', new AbortController().signal)).resolves.toBe(3);
    expect(stop).toHaveBeenCalledTimes(1);
    const client = await createRealMcpClient(config, { UNODE_MCP_FIXTURE_TOKEN: 'fixture-secret' }, ['fixture-secret']);
    try {
      await expect(client.callTool('token_status', {})).resolves.toMatchObject({ output: '{"present":true,"length":14}' });
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('does not stop a shared connection until the other active call completes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'unode-mcp-shared-'));
    const log = path.join(dir, 'calls.jsonl');
    const fixture = path.join(__dirname, 'fixtures', 'stdio-mcp-server.cjs');
    const hub = new MCPHub(createRealMcpClient, () => undefined);
    const grants = [{ serverId: 'fixture', toolFilter: 'all' as const }];
    const controller = new AbortController();
    try {
      await hub.register({ id: 'fixture', name: 'fixture', transport: 'stdio', command: process.execPath,
        args: [fixture], env: { UNODE_MCP_FIXTURE_LOG: log } });
      const cancelled = hub.executeTool('fixture__slow_echo', { ms: 30000, text: 'cancelled' }, grants, controller.signal);
      const survivor = hub.executeTool('fixture__slow_echo', { ms: 1000, text: 'survived' }, grants);
      await expect.poll(async () => (await readFile(log, 'utf8')).match(/"tool":"slow_echo"/g)?.length).toBe(2);
      controller.abort();
      await expect(cancelled).resolves.toMatchObject({ status: 'failed', failureKind: 'outcome_unknown' });
      expect(stop).not.toHaveBeenCalled();
      await expect(survivor).resolves.toMatchObject({ status: 'success', output: 'survived' });
      await expect.poll(() => stop.mock.calls.length).toBeGreaterThan(0);
    } finally {
      controller.abort();
      await hub.stopAll();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

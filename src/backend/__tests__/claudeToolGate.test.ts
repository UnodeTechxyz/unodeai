import { mergeEnvironment } from '../../host/mergeEnvironment';
import { spawn } from 'child_process';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  })));
});

describe('claudeToolGate fail-closed hook process', () => {
  it('emits a Claude PreToolUse allow/deny decision for a valid authenticated endpoint response', async () => {
    const server = await serve((_req, res) => respond(res, 200, { allow: false, reason: 'user denied' }));
    const result = await runHook(server.port);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'user denied',
      },
    });
  });

  it.each([
    ['endpoint down', undefined],
    ['malformed response', async (_req: http.IncomingMessage, res: http.ServerResponse) => respond(res, 200, { nope: true })],
    ['non-200 response', async (_req: http.IncomingMessage, res: http.ServerResponse) => respond(res, 503, { error: 'down' })],
  ])('exits 2 rather than fail-open when %s', async (_name, handler) => {
    const port = handler ? (await serve(handler)).port : 9;
    const result = await runHook(port);

    expect(result.code).toBe(2);
  });

  it('self-times out and exits 2 when the gate never responds', async () => {
    const server = await serve(() => undefined);
    const result = await runHook(server.port, { UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '50' });

    expect(result.code).toBe(2);
  });

  it('uses a global watchdog and exits 2 when Claude never closes stdin', async () => {
    const result = await runHook(9, { UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '50' }, false);

    expect(result.code).toBe(2);
  });

  it('keeps a human decision alive when the authenticated gate ACKs and heartbeats', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('{"type":"ack"}\n');
      // Keep this on a seconds-scale liveness window like production. The former 25/100 ms pair
      // measured Windows scheduler latency under the complete-suite stress job: one otherwise healthy
      // child missed that artificial window. The decision still spans multiple liveness intervals and
      // many authenticated heartbeats; the next test independently pins fast fail-closed behavior.
      const heartbeat = setInterval(() => res.write('{"type":"heartbeat"}\n'), 100);
      setTimeout(() => {
        clearInterval(heartbeat);
        res.end('{"allow":false,"reason":"nobody approved"}\n');
      }, 2_500);
      res.once('close', () => clearInterval(heartbeat));
    });
    const result = await runHook(server.port, {
      UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '4000',
      UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: '1000',
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('fails closed quickly when an ACK is not followed by a liveness heartbeat', async () => {
    const server = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('{"type":"ack"}\n');
    });
    const result = await runHook(server.port, {
      UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '600',
      UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: '100',
    });

    expect(result.code).toBe(2);
  });
});

async function serve(handler: http.RequestListener): Promise<{ port: number }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return { port: (server.address() as AddressInfo).port };
}

function respond(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function runHook(
  port: number,
  env: Record<string, string> = {},
  closeStdin = true,
  stdin?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [path.resolve(process.cwd(), 'src', 'claudeToolGate.cjs')], {
      env: mergeEnvironment(process.platform, process.env, { UNODE_CLAUDE_TOOL_GATE_URL: `http://127.0.0.1:${port}/gate`, UNODE_CLAUDE_TOOL_GATE_TOKEN: 'test-token' }, env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => (stdout += chunk));
    proc.stderr.on('data', (chunk) => (stderr += chunk));
    proc.once('error', reject);
    proc.once('exit', (code) => {
      if (code === null && stderr) {
        reject(new Error(stderr));
        return;
      }
      resolve({ code, stdout, stderr });
    });
    const input = stdin ?? JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi' } });
    if (closeStdin) {
      proc.stdin.end(input);
    } else {
      proc.stdin.write(input);
    }
  });
}

// v0.9.111 (Codex's card of 2026-11-28, F1): a failed check says why, at a fixed stage, on stderr, and leaks nothing.
const SECRET = 'SECRET-MARKER-7f3a';
function expectStage(result: { code: number | null; stdout: string; stderr: string }, stage: string): void {
  expect(result.code).toBe(2);
  expect(result.stdout).toBe('');
  const lines = result.stderr.trim().split('\n');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(new RegExp(`^UnodeAi could not check this tool call: .+ \\(${stage}, after \\d+\\.\\d s\\)\\. The call was not run; it can be tried again\\.$`));
  for (const leaked of [SECRET, 'test-token', 'Bearer', 'echo hi', 'Error:', '    at ']) expect(result.stderr).not.toContain(leaked);
}

describe('claudeToolGate failure diagnostics', () => {
  it('writes nothing on stderr for a normal allow or deny', async () => {
    for (const allow of [true, false]) {
      const server = await serve((_req, res) => respond(res, 200, { allow, reason: allow ? 'ok' : 'user denied' }));
      const result = await runHook(server.port);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    }
  });

  it('names an unreachable gate', async () => {
    expectStage(await runHook(9), 'connection-failed');
  });

  it('names a refused request without its status body', async () => {
    const server = await serve((_req, res) => respond(res, 503, { error: SECRET }));
    expectStage(await runHook(server.port), 'gate-status');
  });

  it('names an unreadable answer without echoing it', async () => {
    const server = await serve((_req, res) => respond(res, 200, { nope: SECRET }));
    expectStage(await runHook(server.port), 'response-invalid');
    const garbled = await serve((_req, res) => { res.writeHead(200); res.end(`not json ${SECRET}\n`); });
    expectStage(await runHook(garbled.port), 'response-invalid');
  });

  it('tells a gate that never acknowledged from one that stopped heartbeating, and one that ended without a decision', async () => {
    const silent = await serve(() => undefined);
    expectStage(await runHook(silent.port, { UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '600', UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: '100' }), 'gate-silent');
    const lost = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); res.write('{"type":"ack"}\n'); });
    expectStage(await runHook(lost.port, { UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '600', UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: '100' }), 'heartbeat-lost');
    const ended = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); res.end('{"type":"ack"}\n'); });
    expectStage(await runHook(ended.port), 'gate-ended');
    // Codex's audit of 2ebf75f5, N1: the stream torn down after the ACK, as the host's server does when its decision throws.
    const torn = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write('{"type":"ack"}\n');
      setTimeout(() => res.destroy(new Error(SECRET)), 50);
    });
    expectStage(await runHook(torn.port), 'gate-ended');
  });

  it('names input that arrives late, is too large, or is not an object, without echoing it', async () => {
    expectStage(await runHook(9, { UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: '50' }, false), 'stdin-late');
    const large = JSON.stringify({ tool_name: 'Write', tool_input: { content: SECRET.repeat(5_000) } });
    expectStage(await runHook(9, {}, true, large), 'input-too-large');
    expectStage(await runHook(9, {}, true, `{"tool_input": "${SECRET}"`), 'input-invalid');
    expectStage(await runHook(9, {}, true, JSON.stringify([SECRET])), 'input-invalid');
  });

  it('keeps production PreToolUse stdin at 3.25 seconds when transport waits ten', async () => {
    const hook = await runHook(9, { UNODE_CLAUDE_TOOL_GATE_EVENT: 'PreToolUse', UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: '10000' }, false);
    expectStage(hook, 'stdin-late');
    const seconds = Number(/after (\d+\.\d) s/.exec(hook.stderr)?.[1]);
    expect(seconds).toBeGreaterThanOrEqual(3.2);
    expect(seconds).toBeLessThan(4.0);
  }, 6_000);

  it('names missing or invalid connection details without printing them', async () => {
    expectStage(await runHook(9, { UNODE_CLAUDE_TOOL_GATE_TOKEN: '' }), 'credentials-missing');
    expectStage(await runHook(9, { UNODE_CLAUDE_TOOL_GATE_URL: `http://example.com:9/${SECRET}` }), 'endpoint-invalid');
  });
});

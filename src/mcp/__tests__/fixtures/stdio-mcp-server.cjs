'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const logPath = process.env.UNODE_MCP_FIXTURE_LOG;
const pending = new Map();
const testMode = process.env.UNODE_MCP_FIXTURE_MODE || process.argv[2];
let detachedChild;

function log(event) {
  if (!logPath) return;
  fs.appendFileSync(logPath, `${JSON.stringify({ at: Date.now(), ...event })}\n`, 'utf8');
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, message) {
  send({ jsonrpc: '2.0', id, error: { code: -32000, message } });
}

async function handle(message) {
  const { id, method, params = {} } = message;
  if (method === 'initialize') {
    if (testMode === 'detached-on-eof') {
      const child = detachedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      child.once('spawn', () => log({ method: 'fixture/detached', pid: process.pid, childPid: child.pid }));
      child.unref();
    }
    if (testMode === 'owned-tree') {
      const child = spawn(process.execPath, ['-e', `
        const { spawn } = require('node:child_process');
        const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
        leaf.once('spawn', () => process.send(leaf.pid));
        setInterval(() => {}, 1000);
      `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
      child.once('message', leafPid => log({ method: 'fixture/tree', pid: process.pid, childPid: child.pid, leafPid }));
    }
    if (testMode === 'hang-initialize') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      child.once('spawn', () => log({ method, pid: process.pid, childPid: child.pid }));
      return;
    }
    log({ method, pid: process.pid, ...(testMode === 'env-report' ? {
      environment: {
        configuredHome: process.env.HOME === 'configured-fixture-home',
        hostTmp: process.env.TMPDIR === 'fixture-tmp',
        hostLocale: process.env.LANG === 'fixture-locale',
        hostXdg: process.env.XDG_CONFIG_HOME === 'fixture-xdg',
        unrelated: process.env.UNODE_MCP_UNRELATED_FIXTURE !== undefined,
      },
    } : {}) });
    if (testMode === 'exit-on-initialize') process.exit(3);
    result(id, {
      protocolVersion: params.protocolVersion || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'unode-real-mcp-fixture', version: '1.0.0' },
    });
    return;
  }
  if (method === 'notifications/initialized') {
    log({ method });
    return;
  }
  if (method === 'notifications/cancelled') {
    const requestId = params.requestId;
    log({ method, requestId, reason: params.reason });
    const timer = pending.get(requestId);
    if (timer) {
      clearTimeout(timer);
      pending.delete(requestId);
      error(requestId, 'cancelled by client');
    }
    return;
  }
  if (method === 'tools/list') {
    log({ method });
    if (testMode === 'hang-list') return;
    if (testMode === 'refuse-list') return error(id, 'fixture refused enumeration');
    if (testMode === 'empty-list') return result(id, { tools: [] });
    result(id, { tools: [
      { name: 'lookup_code', description: 'Return a deterministic fixture code.', inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] } },
      { name: 'token_status', description: 'Report token presence and length only.', inputSchema: { type: 'object', properties: {} } },
      { name: 'slow_echo', description: 'Echo after a bounded delay.', inputSchema: { type: 'object', properties: { ms: { type: 'number' }, text: { type: 'string' } }, required: ['ms', 'text'] } },
    ] });
    return;
  }
  if (method === 'tools/call') {
    const name = String(params.name || '');
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    log({ method, requestId: id, tool: name, args: name === 'token_status' ? {} : args });
    if (name === 'lookup_code') {
      result(id, { content: [{ type: 'text', text: `code:${String(args.topic || '')}` }] });
      return;
    }
    if (name === 'token_status') {
      const token = process.env.UNODE_MCP_FIXTURE_TOKEN;
      result(id, { content: [{ type: 'text', text: JSON.stringify({ present: token !== undefined, length: token?.length || 0 }) }] });
      return;
    }
    if (name === 'slow_echo') {
      const timer = setTimeout(() => {
        pending.delete(id);
        result(id, { content: [{ type: 'text', text: String(args.text || '') }] });
      }, Math.max(0, Math.min(30_000, Number(args.ms) || 0)));
      pending.set(id, timer);
      return;
    }
    error(id, `unknown tool: ${name}`);
    return;
  }
  if (id !== undefined && id !== null) error(id, `unknown method: ${method}`);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  try {
    void handle(JSON.parse(line));
  } catch (cause) {
    log({ method: 'fixture/error', message: String(cause) });
  }
});
lines.on('close', () => {
  if (testMode === 'detached-on-eof') {
    // The root exits successfully only after saving state, leaving the detached child alive.
    setTimeout(() => {
      let childAlive = false;
      try { process.kill(detachedChild.pid, 0); childAlive = true; } catch { /* already gone */ }
      log({ method: 'fixture/eof-saved', childAlive });
      process.exit(0);
    }, 200);
  } else process.exit(0);
});

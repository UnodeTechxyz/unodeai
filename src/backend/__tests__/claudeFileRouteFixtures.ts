import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';

export function fakeSpawn() {
  const calls: Array<{ args: string[] }> = [];
  let spawnedProcess: any;
  const fn = (_cmd: string, args: string[]) => {
    calls.push({ args });
    const proc = new EventEmitter() as any;
    spawnedProcess = proc;
    proc.pid = 1234;
    proc.exitCode = null;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.stdout.setEncoding = () => undefined;
    proc.stderr.setEncoding = () => undefined;
    proc.stdin = { write: () => true, end: () => undefined };
    proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0); return true; };
    setTimeout(() => proc.emit('spawn'), 0);
    return proc;
  };
  return { fn, calls, get process() { return spawnedProcess; } };
}

export async function filesBridge(dir: string): Promise<{ url: string; headers?: Record<string, string> }> {
  const root = path.join(dir, '.unode', 'claude');
  const [file] = existsSync(root) ? readdirSync(root).map((id) => path.join(root, id, 'mcp.json')).filter(existsSync) : [];
  const written = JSON.parse(await fs.readFile(file, 'utf8'));
  const id = Object.keys(written.mcpServers).find((key) => /^unode_files_[a-f0-9]{32}$/.test(key))!;
  return written.mcpServers[id];
}

export function rpc(spec: { url: string; headers?: Record<string, string> }, body: unknown): Promise<any> {
  const url = new URL(spec.url);
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: Number(url.port), path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), Authorization: String(spec.headers?.Authorization ?? '') },
    }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (out += chunk));
      res.on('end', () => resolve(out ? JSON.parse(out) : undefined));
    });
    req.on('error', reject);
    req.end(text);
  });
}

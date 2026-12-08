/**
 * v0.9.111 (slice B1, Codex's audit of 49f4f8d6, F1/F2): the Claude files bridge's write_file through the production
 * backend: a fake CLI process, the backend's real authenticated local MCP server and its real PreToolUse decision, the
 * real asset store and write path. The bridge saves a result reference only, as a known local file write.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TranscriptClaudeBackend as ClaudeHeadlessBackend } from './TranscriptClaudeBackend';
import { saveHost } from './attachmentSaveFixtures';
import { assertA3Schemas } from './a3SchemaFixture';
import { removeTemporaryFolders } from './pathSafetyFixtures';

afterEach(async () => { vi.unstubAllGlobals(); await removeTemporaryFolders(); });

function rpc(spec: { url: string; headers: { Authorization: string } }, body: unknown): Promise<any> {
  const text = JSON.stringify(body);
  const url = new URL(spec.url);
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: Number(url.port), path: '/mcp', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), Authorization: spec.headers.Authorization } }, (response) => {
      let out = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { out += chunk; });
      response.on('end', () => resolve(JSON.parse(out)));
    });
    request.on('error', reject);
    request.end(text);
  });
}

async function claude(allowedTools: string[] = ['read', 'write']) {
  const host = await saveHost();
  const tools = host.tools('claude-1');
  const launches: string[][] = [];
  const approvals: unknown[] = [];
  const backend = new ClaudeHeadlessBackend({ id: 'claude-1', name: 'Claude', role: 'developer', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'UNUSED' }, model: 'claude-sonnet-4-5', systemPrompt: '',
    autoApprove: true, allowedTools, backend: 'claude', workingDirectory: host.root } as never,
  undefined, undefined, { hostFileTools: tools, delegationContentAssets: host.assets, writeRoots: [host.root],
    requestToolApproval: async (input: unknown) => { approvals.push(input); return { allow: true }; },
    spawn: ((_command: string, args: string[]) => {
      launches.push(args);
      const child: any = new EventEmitter();
      child.pid = 4321; child.exitCode = null;
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.stdout.setEncoding = child.stderr.setEncoding = () => {};
      child.stdin = { write: () => true, end: () => {} };
      child.kill = () => { child.exitCode = 0; child.emit('exit', 0); return true; };
      setTimeout(() => child.emit('spawn'), 0);
      return child;
    }) as never } as never);
  await backend.start({}, { pin: 'take' } as never);
  backend.sendUserTurn('Save the result exactly.');
  const files = (backend as any).bridgeIds.files as string;
  const launchFolders = await fs.readdir(path.join(host.root, '.unode', 'claude'));
  const config = JSON.parse(await fs.readFile(path.join(host.root, '.unode', 'claude', launchFolders[0], 'mcp.json'), 'utf8'));
  const reference = async (text: string) => {
    const stored = await host.assets.storeText(text, 'public-url', 'claude-1');
    return host.assets.mintTextResultRef(stored.assetId, text, { producer: 'fetch_url', representation: 'extracted-text', complete: true })!.ref;
  };
  const call = (args: Record<string, unknown>) => rpc(config.mcpServers[files], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_file', arguments: args } });
  return { host, tools, backend, launches, approvals, spec: config.mcpServers[files], qualified: `mcp__${files}__write_file`, reference, call };
}

describe('the Claude bridge write_file saves a result reference as a known local file write', () => {
  it('is listed, launch-allowed and classified as a bridged write, so autoApprove asks nothing extra', async () => {
    const c = await claude();
    try {
      const list = await rpc(c.spec, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(list.result.tools.some((tool: { name: string }) => tool.name === 'write_file')).toBe(true);
      assertA3Schemas('Claude bridge', list.result.tools, (tool) => tool);
      await fs.writeFile(path.join(c.host.root, 'fixture.txt'), 'A3 harmless fixture');
      const read = await rpc(c.spec, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { file_path: 'fixture.txt' } } });
      expect(read.result.content[0].text).toContain('A3 harmless fixture');
      expect(c.launches[0].join(' ')).toContain(c.qualified);
      expect((c.backend as any).allowedLocalMcpTools().has(c.qualified.toLowerCase())).toBe(true);
      expect((c.backend as any).bridgedFileWrite(c.qualified.toLowerCase())).toBe('write_file');
      const decision = await (c.backend as any).decidePreToolUse(c.qualified, { path: 'saved.txt', content_ref: 'result-1' });
      expect(decision).toMatchObject({ allow: true });
      expect(c.approvals).toHaveLength(0);
    } finally { await c.backend.stop(50); await c.host.assets.dispose(); }
  });

  it('is not offered without Write', async () => {
    const c = await claude(['read']);
    try {
      const list = await rpc(c.spec, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(list.result.tools.some((tool: { name: string }) => tool.name === 'write_file')).toBe(false);
      expect(c.launches[0].join(' ')).not.toContain(c.qualified);
    } finally { await c.backend.stop(50); await c.host.assets.dispose(); }
  });

  it('refuses content, with or without a reference, before any effect; a reference alone writes exactly', async () => {
    const c = await claude();
    try {
      const ref = await c.reference('reference bytes');
      await fs.writeFile(path.join(c.host.root, 'target.txt'), 'original');
      await c.tools.run('read_file', { path: 'target.txt' });
      const both = await c.call({ path: 'target.txt', content: 'typed bytes', content_ref: ref });
      expect(both.result.isError).toBe(true);
      expect(JSON.stringify(both.result.content)).toContain('not content');
      const typed = await c.call({ path: 'target.txt', content: 'typed bytes' });
      expect(typed.result.isError).toBe(true);
      const extra = await c.call({ path: 'target.txt', content_ref: ref, encoding: 'latin1' });
      expect(extra.result.isError).toBe(true);
      expect(await fs.readFile(path.join(c.host.root, 'target.txt'), 'utf8')).toBe('original');

      const exact = await c.reference('exact\r\n文字  ');
      expect((await c.call({ path: 'target.txt', file_path: 'other.txt', content_ref: exact })).result.isError).toBe(true);
      expect((await c.call({ file_path: 'saved.txt', content_ref: exact })).result.isError).toBeFalsy();
      expect(await fs.readFile(path.join(c.host.root, 'saved.txt'), 'utf8')).toBe('exact\r\n文字  ');
      expect([...(c.backend as any).turnEvidence.changedFiles]).toContain('saved.txt');
    } finally { await c.backend.stop(50); await c.host.assets.dispose(); }
  });

  it('is refused in Plan, at the hook and at the bridge', async () => {
    const c = await claude();
    try {
      const ref = await c.reference('plan bytes');
      c.backend.sendUserTurn('Plan it', { mode: 'plan' } as never);
      const decision = await (c.backend as any).decidePreToolUse(c.qualified, { path: 'plan.txt', content_ref: ref });
      expect(decision).toMatchObject({ allow: false });
      expect((await c.call({ path: 'plan.txt', content_ref: ref })).result.isError).toBe(true);
      await expect(fs.stat(path.join(c.host.root, 'plan.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await c.backend.stop(50); await c.host.assets.dispose(); }
  });
});

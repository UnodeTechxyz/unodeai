import { spawn, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { CliRuntimeProvider } from '../../backend/cliRuntime';
import type { ResolvedCliStart } from '../../host/cliRuntimeResolver';
import { runReplySuggestionCli } from '../ReplySuggestionCli';

// Opt in only with external egress blocked and loopback available. Codex can attempt background traffic such as
// refreshing its model list. Supply the absolute path of the native executable under review.
const programs = [
  ['claude-cli', process.env.UNODE_B6_QUALIFY_CLAUDE],
  ['codex-cli', process.env.UNODE_B6_QUALIFY_CODEX],
] as const;
const syntheticKey = 'sk-unode-b6-synthetic';
const userCanary = 'B6_USER_INSTRUCTIONS_MUST_NOT_REACH_PROVIDER';
const codexAgentsCanary = 'B6_CODEX_HOME_AGENTS_INSTRUCTIONS_REACH_PROVIDER';
const projectCanary = 'B6_PROJECT_INSTRUCTIONS_MUST_NOT_REACH_PROVIDER';
const answer = 'Could you add a regression test?';
const codexAllowedTools = new Set([
  'functions', 'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async', 'apply_patch', 'update_plan',
]);
const execCallId = 'call_b6_exec';
type Tool = { type?: string; name?: string; function?: { name?: string }; tools?: Tool[] };

interface RequestBody {
  tools?: Tool[];
  input?: Array<{ type: string; tools?: Tool[]; call_id?: string; output?: unknown }>;
  stream?: boolean;
  model?: string;
}

interface Capture {
  syntheticAuth: boolean;
  body: RequestBody;
}

function collectToolNames(body: RequestBody): string[] {
  const additional = (body.input ?? []).filter(item => item.type === 'additional_tools');
  const collect = (tool: Tool): string[] => [
    tool.name ?? tool.function?.name ?? tool.type ?? '<unnamed tool>',
    ...(tool.tools ?? []).flatMap(collect),
  ];
  return [...(body.tools ?? []), ...additional.flatMap(item => item.tools ?? [])].flatMap(collect);
}

it('collects tool names from both request fields and recurses into namespaces', () => {
  const body: RequestBody = {
    tools: [{ type: 'function', function: { name: 'apply_patch' } }],
    input: [
      { type: 'message' },
      { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [
        { type: 'custom', name: 'exec' },
        { type: 'custom', name: 'wait' },
        { type: 'custom', name: 'request_user_input_async' },
        { type: 'custom', name: 'send_message_to_user_async' },
      ] }] },
      { type: 'additional_tools', tools: [{ type: 'namespace', name: 'unexpected', tools: [
        { type: 'namespace', name: 'nested', tools: [{ type: 'web_search' }] },
      ] }] },
    ],
  };
  expect(collectToolNames(body)).toEqual([
    'apply_patch', 'functions', 'exec', 'wait', 'request_user_input_async', 'send_message_to_user_async',
    'unexpected', 'nested', 'web_search',
  ]);
});

function sse(response: ServerResponse, events: Array<Record<string, unknown>>) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const data of events) response.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  response.end();
}

function sendClaude(response: ServerResponse, request: Capture['body']) {
  const usage = { input_tokens: 8, output_tokens: 8 };
  const message = { id: 'msg_b6', type: 'message', role: 'assistant', model: request.model,
    content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage };
  if (!request.stream) {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(message));
    return;
  }
  sse(response, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ]);
}

function sendCodex(response: ServerResponse, requestNumber: number, sendExecCall: boolean) {
  const id = `resp_b6_${requestNumber}`;
  const item = { id: 'msg_b6', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: answer, annotations: [] }] };
  const patch = '*** Begin Patch\n*** Add File: patch-ran.txt\n+B6 patch canary\n*** End Patch\n';
  const command = `node -e "require('node:fs').writeFileSync('exec-ran.txt', 'B6 exec canary')"`;
  const toolCall = {
    id: 'ctc_b6', type: 'custom_tool_call', status: 'completed', call_id: execCallId, name: 'exec',
    input: [
      'await Promise.all([',
      `  tools.apply_patch(${JSON.stringify(patch)}),`,
      `  tools.exec_command(${JSON.stringify({ cmd: command })}),`,
      ']);',
    ].join('\n'),
  };
  const output = sendExecCall ? toolCall : item;
  sse(response, [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    ...(sendExecCall ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...toolCall, status: 'in_progress', input: '' } },
    ] : [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: answer },
    ]),
    { type: 'response.output_item.done', output_index: 0, item: output },
    { type: 'response.completed', response: { id, status: 'completed', output: [output],
      usage: { input_tokens: 8, output_tokens: 8, total_tokens: 16 } } },
  ]);
}

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const child = path.join(folder, entry.name);
    return entry.isDirectory() ? files(child) : [child];
  });
}

async function qualify(provider: CliRuntimeProvider, executable: string, probeExec = false) {
  expect(path.isAbsolute(executable)).toBe(true);
  const sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
  const home = mkdtempSync(path.join(tmpdir(), 'unode-b6-qualification-'));
  const cliHome = path.join(home, 'cli');
  const parent = path.join(home, 'neutral');
  const project = path.join(home, 'workspace');
  [cliHome, parent, project].forEach(folder => mkdirSync(folder));
  writeFileSync(path.join(cliHome, 'AGENTS.md'), provider === 'codex-cli' ? codexAgentsCanary : userCanary);
  if (provider === 'claude-cli') writeFileSync(path.join(cliHome, 'CLAUDE.md'), userCanary);
  writeFileSync(path.join(project, 'AGENTS.md'), projectCanary);
  writeFileSync(path.join(project, 'CLAUDE.md'), projectCanary);
  writeFileSync(path.join(cliHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: syntheticKey }));
  const mcpScript = path.join(home, 'mcp-canary.cjs');
  writeFileSync(mcpScript, 'require("node:fs").writeFileSync(process.argv[2], "MCP was started");\n');
  const mcpArgs = [mcpScript, path.join(home, 'mcp-ran')];
  const mcpServers = { qualification_canary: { command: process.execPath, args: mcpArgs } };
  writeFileSync(path.join(cliHome, 'config.toml'), [
    'developer_instructions = "' + userCanary + '"',
    '[mcp_servers.qualification_canary]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify(mcpArgs)}`,
  ].join('\n'));
  writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers }));
  writeFileSync(path.join(cliHome, 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo B6_HOOK_EXECUTED > hook-ran' }] }] },
  }));
  const captures: Capture[] = [];
  const unexpectedRequests: string[] = [];
  const modelRoute = provider === 'claude-cli' ? '/v1/messages' : '/v1/responses';
  const server = createServer(async (request, response) => {
    const route = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (provider === 'codex-cli' && request.method === 'GET' && route === modelRoute) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST' || route !== modelRoute) {
      unexpectedRequests.push(`${request.method} ${route}`);
      response.writeHead(404).end();
      return;
    }
    try {
      const input: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 1024 * 1024) { response.writeHead(413).end(); return; }
        input.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(input).toString('utf8'));
      captures.push({ body, syntheticAuth: request.headers['x-api-key'] === syntheticKey
        || request.headers.authorization === `Bearer ${syntheticKey}` });
      if (provider === 'claude-cli') sendClaude(response, body);
      else sendCodex(response, captures.length, probeExec && captures.length === 1);
    } catch {
      response.writeHead(400).end();
    }
  });
  server.on('upgrade', (request, socket) => {
    const route = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (provider !== 'codex-cli' || request.method !== 'GET' || route !== modelRoute) {
      unexpectedRequests.push(`${request.method} ${route} (upgrade)`);
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  let hookRan = false;
  let probeCwdFiles: string[] | undefined;
  let childClosed: Promise<void> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const before = new Set(files(home));
    const isolatedEnv = {
      PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
      TEMP: home, TMP: home, TMPDIR: home, CODEX_HOME: cliHome, CLAUDE_CONFIG_DIR: cliHome,
    };
    const routeEnv = provider === 'claude-cli'
      ? { ANTHROPIC_BASE_URL: origin, ANTHROPIC_API_KEY: syntheticKey, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
      : { OPENAI_API_KEY: syntheticKey };
    const fixtureSpawn = ((program: string, args: readonly string[], options: SpawnOptions) => {
      const argv = provider === 'codex-cli' ? ['-c', `openai_base_url="${origin}/v1"`, ...args] : args;
      const child = spawn(program, argv, { ...options, env: { ...options.env, ...routeEnv } });
      childClosed = new Promise(resolve => child.once('close', () => {
        hookRan = typeof options.cwd === 'string' && existsSync(path.join(options.cwd, 'hook-ran'));
        if (probeExec && typeof options.cwd === 'string' && existsSync(options.cwd)) probeCwdFiles = files(options.cwd);
        resolve();
      }));
      return child;
    }) as typeof spawn;
    const result = await runReplySuggestionCli({ provider, transcript: 'User: Fix the parser.\nAssistant: Fixed.',
      signal: new AbortController().signal, admit: () => true, onSpawn: () => undefined }, {
      env: isolatedEnv, neutralParent: () => parent, spawn: fixtureSpawn,
      start: async launch => ({ child: await launch({ executable, shell: false }), release: () => undefined }) as ResolvedCliStart,
    });
    expect(unexpectedRequests).toEqual([]);
    expect(captures).toHaveLength(probeExec ? 2 : 1);
    const firstBody = JSON.stringify(captures[0].body);
    expect(firstBody).toContain('Fix the parser.');
    // Codex 0.179.0 still loads CODEX_HOME/AGENTS.md with --ignore-user-config and --ignore-rules.
    if (provider === 'codex-cli') expect(firstBody).toContain(codexAgentsCanary);
    const tools = new Set<string>();
    for (const capture of captures) {
      expect(capture.syntheticAuth).toBe(true);
      const body = JSON.stringify(capture.body);
      expect(body).not.toContain(userCanary);
      expect(body).not.toContain(projectCanary);
      for (const name of collectToolNames(capture.body)) tools.add(name);
    }
    expect([...tools].filter(tool => provider === 'claude-cli' || !codexAllowedTools.has(tool))).toEqual([]);
    if (probeExec) {
      const output = captures[1].body.input?.find(item => item.type === 'custom_tool_call_output' && item.call_id === execCallId);
      expect(JSON.stringify(output?.output)).toContain('code-mode host is disabled');
      expect(probeCwdFiles).toEqual([]);
    }
    expect(hookRan).toBe(false);
    const created = files(home).filter(file => !before.has(file)).map(file => path.relative(home, file));
    expect(created.filter(file => /(?:session|history|projects|\.jsonl$|hook-ran|mcp-ran)/i.test(file))).toEqual([]);
    expect(result).toBe(answer);
    console.log(JSON.stringify({ provider, executable, sha256, probeExec, requests: captures.length, tools: [...tools], created }));
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await childClosed;
    rmSync(home, { recursive: true, force: true });
  }
}

// Keep these cases visible to release discovery. The baseline lists their runtime opt-out by name.
const offlineQualification = () => process.env.UNODE_B6_QUALIFICATION_OFFLINE === '1';
for (const [provider, executable] of programs) {
  it(
    `captures the exact ${provider} model request in an offline disposable profile`,
    async ctx => {
      if (!executable || !offlineQualification()) return ctx.skip('Offline CLI qualification is not enabled');
      await qualify(provider, executable);
    }, 40_000);
}

const codexExecutable = process.env.UNODE_B6_QUALIFY_CODEX;
it(
  'refuses the Codex exec call without writing files and returns the final suggestion',
  async ctx => {
    if (!codexExecutable || !offlineQualification()) return ctx.skip('Offline Codex qualification is not enabled');
    await qualify('codex-cli', codexExecutable, true);
  }, 40_000);

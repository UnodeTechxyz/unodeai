'use strict';
// A fake `claude` program for the activation-level Claude flows: `node fakeClaudeRelay.cjs <port> <claude args...>`.
// It prints a version for `--version`, and ends at once for the CLI check's own session (a `--settings` file under
// `.unode/claude-probe`), so that background check fails as it does for a program that does not answer it. An agent's
// `-p` session is relayed to the test over a loopback socket: the first line says which process it is, every stdin line
// the extension writes follows unchanged, and every line the test sends back is written to stdout, as the CLI's
// stream-json events. The test plays the CLI. The process ends when its socket closes or it is stopped.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const [port, ...args] = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('2.1.318 (Claude Code)\n');
  process.exit(0);
}
if (!args.includes('-p') || args.some((arg) => arg.includes('claude-probe'))) {
  process.exit(0);
}
const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
const model = args[args.indexOf('--model') + 1];
const resume = args.indexOf('--resume');
const digest = crypto.createHash('sha256').update(JSON.stringify([port, process.pid, process.cwd()])).digest('hex');
const sessionId = resume >= 0 ? args[resume + 1] : [digest.slice(0,8),digest.slice(8,12),digest.slice(12,16),digest.slice(16,20),digest.slice(20,32)].join('-');
const dictionary = path.join(process.cwd(), '.unode', 'fixture-native-' + port);
fs.mkdirSync(dictionary, { recursive: true });
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId)) process.exit(2);
const entry = path.join(dictionary, sessionId + '.jsonl');
if (resume >= 0 && !fs.existsSync(entry)) process.exit(3);
fs.appendFileSync(entry, JSON.stringify({ argv: args, sessionId, model }) + '\n');

function fixtureSources() {
  const userHome = process.env.CLAUDE_CONFIG_DIR;
  if (!userHome) return undefined;
  const fixture = path.join(userHome, 'alias-source-fixture.json');
  if (!fs.existsSync(fixture)) return undefined;
  const { projectRoot } = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  const physicalCwd = fs.realpathSync.native(process.cwd());
  const relative = path.relative(projectRoot, physicalCwd);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw Error('Claude alias left its fixture project');
  const sourceFlag = args.indexOf('--setting-sources');
  const names = sourceFlag >= 0 ? args[sourceFlag + 1].split(',') : ['user', 'project', 'local'];
  const sentinel = file => JSON.parse(fs.readFileSync(file, 'utf8')).fixtureSentinel;
  return { physicalCwd, names,
    ...(names.includes('user') ? { user: sentinel(path.join(userHome, 'settings.json')) } : {}),
    ...(names.includes('project') ? { project: sentinel(path.join(projectRoot, '.claude', 'settings.json')) } : {}),
  };
}

// Same command runner as the measured CLI in fakeClaudeLaunch.cjs.
async function runHook(event, input) {
  for (const group of settings.hooks[event]) {
    for (const hook of group.hooks) {
      const output = await new Promise((resolve, reject) => {
        const child = process.platform === 'win32'
          ? spawn('cmd.exe', ['/c', hook.command], { windowsVerbatimArguments: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
          : spawn('/bin/sh', ['-c', hook.command], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', chunk => out += chunk);
        child.stderr.pipe(process.stderr, { end: false });
        child.on('error', reject);
        child.stdin.on('error', reject);
        child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`${event} hook exited ${code}`)));
        child.stdin.end(JSON.stringify({ cwd: process.cwd(), hook_event_name: event, session_id: sessionId, ...input }));
      });
      if (event === 'PreToolUse') {
        const decision = JSON.parse(output).hookSpecificOutput;
        if (decision.permissionDecision !== 'allow') return { allowed: false, reason: decision.permissionDecisionReason };
      }
    }
  }
  return { allowed: true };
}

async function start() {
  await runHook('SessionStart', { session_id: sessionId, source: 'startup' });
  const socket = net.connect(Number(port), '127.0.0.1');
  socket.setNoDelay(true);
  socket.write(`${JSON.stringify({ hello: { pid: process.pid, argv: args, cwd: process.cwd(), sessionId, model, sources: fixtureSources() } })}\n`);
  let received = '';
  let initialized = false;
  // Test-owned session dictionary: record each exact packet UUID, and affirm only the selected native ID/model.
  process.stdin.on('data', (chunk) => {
    received += chunk.toString();
    let end;
    while ((end = received.indexOf('\n')) >= 0) {
      const line = received.slice(0, end);
      received = received.slice(end + 1);
      if (!line.trim()) continue;
      const packet = JSON.parse(line);
      fs.appendFileSync(entry, JSON.stringify({ inputUuid: packet.uuid, sessionId }) + '\n');
      if (!initialized && packet.type === 'user') {
        initialized = true;
        process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model }) + '\n');
      }
    }
    socket.write(chunk);
  });
  // The test plays the model; the relay plays the CLI's hook runner. Hook requests and
  // acknowledgements stay on the fixture socket, never on the CLI's stream-json stdout.
  const lines = readline.createInterface({ input: socket, crlfDelay: Infinity });
  lines.on('line', async line => {
    const message = JSON.parse(line);
    if (message.fixtureExit !== undefined) process.exit(message.fixtureExit);
    if (!message.fixtureHook) {
      process.stdout.write(JSON.stringify({ session_id: sessionId, ...message }) + '\n');
      return;
    }
    const input = message.fixtureHook;
    try {
      const decision = await runHook('PreToolUse', input);
      socket.write(JSON.stringify({ fixtureHookResult: { id: input.tool_use_id, ...decision } }) + '\n');
    } catch (error) {
      socket.write(JSON.stringify({ fixtureHookResult: { id: input.tool_use_id, allowed: false, error: String(error) } }) + '\n');
    }
  });
  socket.on('close', () => process.exit(0));
  socket.on('error', () => process.exit(1));
}

start().catch(error => { console.error(error); process.exit(1); });

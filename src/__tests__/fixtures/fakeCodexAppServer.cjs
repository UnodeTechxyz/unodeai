'use strict';
// A fake `codex` program for the activation-level Codex flows: `node fakeCodexAppServer.cjs <control.json> <codex args...>`.
// It answers `--version`, `login status` and a whole App Server JSON-RPC session the way the measured 0.165 App Server
// does, and plays the control file's scenario after `turn/start`: one or more sandbox escapes
// (`item/commandExecution/requestApproval`), each answered by the extension before the next step, with a failed sandbox
// attempt between them when the scenario says so. Every message it receives and every answer it gets is appended to the
// control file's log, one JSON object per line, written synchronously.
// v0.9.105 (D5-1): a scenario with `computerUse: { app, persist }` instead plays Codex's per-app Computer Use card, as
// the probe of 2026-11-16 recorded it on 0.169: one `mcpServer/elicitation/request`, then the tool call's result.
// v0.9.105 (field smoke F8.3): a scenario with `readFile: { path }` instead calls the host's `read_file` dynamic tool
// (`item/tool/call`) once, logs the host's answer and ends the turn.
const fs = require('node:fs');
const path = require('node:path');
const { fakeCodexProjectTrust } = require('./fakeCodexProjectTrust.cjs');

const [controlFile, ...args] = process.argv.slice(2);
const readControl = () => JSON.parse(fs.readFileSync(controlFile, 'utf8'));
const log = (event) => fs.appendFileSync(readControl().log, `${JSON.stringify({ pid: process.pid, t: Date.now(), ...event })}\n`);
log({ event: 'start', argv: args });

function aliasLayerReadback(proof, projects) {
  const physicalCwd = fs.realpathSync.native(process.cwd());
  const fixtureRoot = fs.realpathSync.native(proof.projectRoot);
  const relative = path.relative(fixtureRoot, physicalCwd);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    // The extension also starts a separate model-list probe in its own storage.
    return undefined;
  }
  let projectRoot = physicalCwd;
  while (!fs.existsSync(path.join(projectRoot, '.git'))) {
    if (!path.relative(fixtureRoot, projectRoot)) throw new Error('Fixture Git marker was not selected');
    projectRoot = path.dirname(projectRoot);
  }
  const folder = path.join(projectRoot, '.codex');
  const userHome = fs.realpathSync.native(proof.userHome);
  if (path.relative(userHome, fs.realpathSync.native(process.env.CODEX_HOME))) {
    throw new Error('Alias App Server did not use its fixture settings folder');
  }
  const readSentinel = directory => /^fixture_sentinel = "([^"]+)"$/m.exec(
    fs.readFileSync(path.join(directory, 'config.toml'), 'utf8'),
  )?.[1];
  const userSentinel = readSentinel(userHome);
  const projectSentinel = readSentinel(folder);
  // The fixture selects the effective key from its actual CWD. An argv override alone does not select a layer.
  const key = Object.keys(projects).find(candidate => path.relative(projectRoot, candidate) === '');
  const disabled = projects[key]?.trust_level === 'untrusted' && proof.mode !== 'active';
  if (proof.mode === 'missing-key') delete projects[key];
  const effective = { userSentinel, ...(disabled ? {} : { projectSentinel }) };
  const layers = [
    { name: { type: 'user', file: path.join(userHome, 'config.toml') } },
    { name: { type: 'project', dotCodexFolder: folder }, ...(disabled ? { disabledReason: 'Untrusted' } : {}) },
  ];
  log({ event: 'alias-effective', cwd: process.cwd(), physicalCwd, key, layers, ...effective });
  return { effective, layers };
}

if (args[0] === '--version') {
  if (readControl().scenario.holdVersion) setInterval(() => undefined, 1000);
  else process.stdout.write('codex-cli 0.165.0\n');
} else if (args[0] === 'login' && args[1] === 'status') {
  process.stdout.write('Logged in using ChatGPT\n');
} else if (args[0] === '--no-daemon' && args.includes('exec')) {
  const review = readControl().scenario.commandReview;
  if (!review) process.exit(1);
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', part => { input += part; });
  process.stdin.on('end', () => {
    log({ event: 'review', argv: args, message: { input, cwd: process.cwd() } });
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: review.result } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 51, output_tokens: 12 } }) + '\n');
  });
} else if (args[0] === 'app-server' && typeof readControl().scenario.startupStderr === 'string') {
  process.stderr.write(readControl().scenario.startupStderr);
  process.exitCode = 1;
} else if (args[0] === 'app-server') {
  if (readControl().scenario.unknownConfigField) {
    if (args.includes('--strict-config')) {
      process.stderr.write('config.toml:2:1: unknown configuration field computer_use.windows.always_allowed_app_ids\n');
      process.exit(1);
    }
    process.stderr.write('Codex is ignoring 1 unrecognized configuration setting\n');
  }
  const setting = (key) => {
    const at = args.findIndex((arg, index) => args[index - 1] === '-c' && arg.startsWith(`${key}=`));
    if (at < 0) return undefined;
    const raw = args[at].slice(key.length + 1);
    try { return JSON.parse(raw); } catch { return raw; }
  };
  const disabledFeatures = new Set(args.filter((_, index) => args[index - 1] === '--disable'));
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
  const THREAD = 'thread-fake';
  const TURN = 'turn-1';
  let serverSeq = 0;
  const pendingAnswers = new Map();
  let escapeIndex = 0;
  let extraSkillRoots = [];
  let replyAfterDecline;
  let finishAfterSteer = false;

  /** A sandbox escape as App Server 0.165 sends it, with its item first. */
  const sendEscape = () => {
    const scenario = readControl().scenario;
    const escape = scenario.escapes[escapeIndex];
    const itemId = `item-escape-${escapeIndex + 1}`;
    const id = `escape-${escapeIndex + 1}`;
    notify('item/started', { threadId: THREAD, turnId: TURN, item: { id: itemId, type: 'commandExecution', command: escape,
      ...(scenario.commandReview ? { cwd: process.cwd() } : {}), status: 'inProgress' } });
    pendingAnswers.set(id, { itemId, command: escape });
    send({ jsonrpc: '2.0', id, method: 'item/commandExecution/requestApproval', params: {
      threadId: THREAD, turnId: TURN, itemId, startedAtMs: Date.now(), environmentId: 'local',
      command: escape, cwd: process.cwd(), reason: 'The folder is outside the writable workspace.',
      commandActions: [{ type: 'unknown', command: escape }],
      ...(scenario.commandReview ? {
        availableDecisions: ['accept', 'decline'],
        reason: 'Inspect fixture file metadata.',
        commandActions: [{ type: 'unknown', command: scenario.commandReview.inners?.[escapeIndex] ?? scenario.commandReview.inner }],
      } : {}),
      // A blocked-network escape carries the host it would reach (App Server 0.165 `networkApprovalContext`).
      ...(scenario.networkContext ? { networkApprovalContext: { host: 'example.com', protocol: 'https' } } : {}),
    } });
  };

  /** Codex's per-app Computer Use card, in the shape the 2026-11-16 probe recorded on 0.169. */
  const sendComputerUse = () => {
    const { app, persist } = readControl().scenario.computerUse;
    const id = 'computer-use-1';
    pendingAnswers.set(id, { computerUse: app, itemId: 'item-computer-use-1' });
    notify('item/started', { threadId: THREAD, turnId: TURN, item: { id: 'item-computer-use-1', type: 'mcpToolCall', server: 'node_repl', tool: 'js', status: 'inProgress', arguments: { code: 'await sky.launch_app({ app })', title: `Opening ${app}` } } });
    send({ jsonrpc: '2.0', id, method: 'mcpServer/elicitation/request', params: {
      threadId: THREAD, turnId: TURN, serverName: 'node_repl', mode: 'form', message: `Allow Codex to use ${app}?`,
      requestedSchema: { type: 'object', properties: {} },
      _meta: { callId: 'item-computer-use-1', codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use', connector_name: 'Computer Use',
        persist, riskLevel: 'low', tool_params: { app: `Fixture.${app}!App` },
        tool_params_display: [{ display_name: 'App', name: 'app', value: app }] },
    } });
  };

  /** The host's own read_file, called the way App Server calls a dynamic tool. */
  const sendReadFile = (prefix = []) => {
    const target = readControl().scenario.readFile.path;
    const id = 'read-file-1';
    pendingAnswers.set(id, { readFile: target });
    const request = { jsonrpc: '2.0', id, method: 'item/tool/call', params: {
      threadId: THREAD, turnId: TURN, callId: 'call-read-file-1', namespace: null, tool: 'read_file', arguments: { path: target } } };
    process.stdout.write([...prefix, request].map(message => JSON.stringify(message)).join('\n') + '\n');
  };

  const sendDynamicTool = (tool, index) => {
    const id = `dynamic-tool-${index}`;
    pendingAnswers.set(id, { dynamic: index });
    send({ jsonrpc: '2.0', id, method: 'item/tool/call', params: {
      threadId: THREAD, turnId: TURN, callId: id, namespace: null, tool, arguments: { value: 'fixture' },
    } });
  };

  const sendNativeApproval = (index = 0) => {
    const request = readControl().scenario.nativeApprovals[index];
    if (!request) { finishTurn(); return; }
    const id = 'native-approval-' + (index + 1);
    if (request.item) notify('item/started', { threadId: THREAD, turnId: TURN, item: request.item });
    pendingAnswers.set(id, { nativeApprovalIndex: index });
    send({ jsonrpc: '2.0', id, method: request.method, params: { threadId: THREAD, turnId: TURN, ...request.params } });
  };

  /** The host takes requests up in order: once it answers this unknown one, it has taken up everything sent before it. */
  const afterTaken = (id, taken) => {
    pendingAnswers.set(id, { taken });
    send({ jsonrpc: '2.0', id, method: 'fixture/taken', params: {} });
  };

  const finishTurn = (text) => {
    const scenario = readControl().scenario;
    notify('item/completed', { threadId: THREAD, turnId: TURN, item: { id: 'item-reply', type: 'agentMessage', text: text ?? scenario.reply } });
    notify('turn/completed', { threadId: THREAD, turn: { id: TURN, status: 'completed' } });
  };

  const documentCall = (id, tool, args, next) => {
    pendingAnswers.set(id, { document: { tool, next } });
    send({ jsonrpc: '2.0', id, method: 'item/tool/call', params: {
      threadId: THREAD, turnId: TURN, callId: id, namespace: null, tool, arguments: args,
    } });
  };

  const documentRead = (task, index = 0) => {
    if (index === (task.older ? 3 : 4)) { finishTurn(task.comparison); return; }
    const args = task.older ? { path: task.files[index], line_numbers: true }
      : { input_id: index === 3 ? 'undeclared' : `doc-${index}` };
    documentCall(`doc-read-${index}`, task.older ? 'read_file' : 'read_task_document', args, () => documentRead(task, index + 1));
  };

  const answered = (id, result) => {
    const escape = pendingAnswers.get(id);
    if (!escape) return;
    if (escape.document) {
      pendingAnswers.delete(id);
      log({ event: 'answer', id, decision: result });
      setTimeout(() => {
        notify('item/completed', { threadId: THREAD, turnId: TURN, item: {
          id, type: 'dynamicToolCall', tool: escape.document.tool, contentItems: result?.contentItems, success: result?.success,
        } });
        escape.document.next();
      }, 60);
      return;
    }
    pendingAnswers.delete(id);
    if (id === 'unknown-mcp') {
      finishTurn();
      return;
    }
    if (escape.dynamic !== undefined) {
      const tools = readControl().scenario.dynamicTools;
      const next = escape.dynamic + 1;
      if (next < tools.length) sendDynamicTool(tools[next], next);
      else finishTurn();
      return;
    }
    if (escape.nativeApprovalIndex !== undefined) {
      log({ event: 'answer', id, result });
      sendNativeApproval(escape.nativeApprovalIndex + 1);
      return;
    }
    if (escape.taken) {
      escape.taken();
      return;
    }
    if (escape.readFile) {
      log({ event: 'answer', id, readFile: escape.readFile, result });
      finishTurn();
      return;
    }
    if (escape.computerUse) {
      const action = result && result.action;
      const persist = result && result._meta ? result._meta.persist : undefined;
      log({ event: 'answer', id, decision: action, persist, result });
      const allowed = action === 'accept';
      notify('item/completed', { threadId: THREAD, turnId: TURN, item: { id: escape.itemId, type: 'mcpToolCall', server: 'node_repl', tool: 'js',
        status: allowed ? 'completed' : 'failed',
        result: { content: [{ type: 'text', text: allowed ? `Opened ${escape.computerUse}.` : `Computer Use was not approved to use ${escape.computerUse}` }] } } });
      finishTurn();
      return;
    }
    const decision = result && result.decision;
    log({ event: 'answer', id, decision });
    const ran = decision === 'accept';
    const scenario = readControl().scenario;
    notify('item/completed', { threadId: THREAD, turnId: TURN, item: {
      id: escape.itemId, type: 'commandExecution', command: escape.command,
      status: ran ? 'completed' : 'declined', exitCode: ran ? 0 : null,
      aggregatedOutput: ran && scenario.pauseNative ? 'Output from the exact native fixture command.' : '' } });
    escapeIndex += 1;
    if (escapeIndex >= scenario.escapes.length) {
      if (replyAfterDecline) {
        const reply = replyAfterDecline;
        replyAfterDecline = undefined;
        finishAfterSteer = true;
        reply();
      } else if (scenario.waitForReviewerAdvice && !ran) {
        finishAfterSteer = true;
      } else finishTurn();
      return;
    }
    // Measured: after the sandbox-first note Codex retries inside the sandbox, the write is refused there, and Codex asks
    // to leave the sandbox again.
    const delay = scenario.sandboxAttemptBetween ? 50 : 0;
    setTimeout(() => {
      if (scenario.sandboxAttemptBetween) {
        const attempt = `item-sandbox-${escapeIndex}`;
        // The scenario may name the attempt's own command and output (a network failure, or a different command).
        const attemptCommand = scenario.sandboxAttemptCommand || scenario.escapes[escapeIndex];
        const attemptOutput = scenario.sandboxAttemptOutput || 'Access to the path is denied.';
        notify('item/started', { threadId: THREAD, turnId: TURN, item: { id: attempt, type: 'commandExecution', command: attemptCommand, status: 'inProgress' } });
        notify('item/completed', { threadId: THREAD, turnId: TURN, item: { id: attempt, type: 'commandExecution',
          command: attemptCommand, status: 'failed', exitCode: 1, aggregatedOutput: attemptOutput } });
      }
      sendEscape();
    }, delay);
  };

  const nativeMcp = () => {
    const table = { ...readControl().scenario.nativeMcp };
    for (const [name, override] of Object.entries(setting('mcp_servers') ?? {})) {
      table[name] = { ...table[name], ...override };
    }
    return Object.fromEntries(Object.entries(table).map(([name, server]) => [name, {
      ...server, enabled: setting('mcp_servers.' + name + '.enabled') ?? server.enabled ?? true,
    }]));
  };

  const config = () => ({
    model_provider: 'openai', openai_base_url: 'https://api.openai.com/v1',
    notify: [], model_providers: {}, mcp_servers: nativeMcp(),
    features: {
      apps: disabledFeatures.has('apps') ? false : setting('features.apps'),
      plugins: disabledFeatures.has('plugins') ? false : setting('features.plugins'),
    },
    analytics: { enabled: setting('analytics.enabled') },
    otel: { exporter: setting('otel.exporter') },
    approval_policy: setting('approval_policy'),
    approvals_reviewer: setting('approvals_reviewer'),
    sandbox_mode: setting('sandbox_mode'),
    web_search: setting('web_search'),
    sandbox_workspace_write: { network_access: setting('sandbox_workspace_write.network_access') === true },
    apps: { _default: {
      default_tools_approval_mode: setting('apps._default.default_tools_approval_mode'),
      approvals_reviewer: setting('apps._default.approvals_reviewer'),
    } },
  });

  // Model the sandbox held from the first thread request. Use explicitly configured writable roots when supplied.
  // Without them, thread/start has no extra roots and thread/resume applies the requested runtime workspace roots.
  // Network is what the process was started with.
  let held;
  const threadResponse = (method, params) => {
    if (!held) {
      held = {
        sandbox: params.sandbox,
        writableRoots: params.config?.sandbox_workspace_write?.writable_roots
          ?? (method === 'thread/resume' ? [...(params.runtimeWorkspaceRoots || [])] : []),
      };
    }
    return {
      thread: { id: THREAD },
      cwd: params.cwd,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
      modelProvider: params.modelProvider,
      runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
      model: params.model || 'gpt-test',
      sandbox: readControl().scenario.threadSandbox || (held.sandbox === 'read-only'
        ? { type: 'readOnly', networkAccess: false }
        : held.sandbox === 'danger-full-access'
          ? { type: 'dangerFullAccess' }
          : { type: 'workspaceWrite', writableRoots: held.writableRoots,
            networkAccess: setting('sandbox_workspace_write.network_access') === true, excludeTmpdirEnvVar: true, excludeSlashTmp: true }),
    };
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      log({ event: 'received', message });
      if (message.method === undefined) {
        if (message.id !== undefined) answered(message.id, message.result);
        continue;
      }
      const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
      switch (message.method) {
        case 'initialize':
          if (readControl().scenario.failInitialize) {
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'fixture-private-handshake-body' } });
            break;
          }
          reply({ userAgent: 'fake/0.165.0', codexHome: process.env.CODEX_HOME || null });
          break;
        case 'initialized': break;
        case 'config/read': {
          const scenario = readControl().scenario;
          if (scenario.effectiveConfigReadFailure === 'exit') process.exit(1);
          if (scenario.effectiveConfigReadFailure === 'error') {
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Synthetic config readback failed.' } });
            break;
          }
          const projects = fakeCodexProjectTrust(args);
          const alias = scenario.aliasReadback ? aliasLayerReadback(scenario.aliasReadback, projects) : undefined;
          reply({ config: { ...config(), projects, ...scenario.effectiveConfig, ...alias?.effective },
            origins: {}, layers: alias?.layers ?? scenario.effectiveLayers ?? [] });
          break;
        }
        case 'hooks/list': reply({ data: [{ cwd: process.cwd(), hooks: [], warnings: [], errors: [] }] }); break;
        case 'model/list': reply({ data: [{ id: 'gpt-test', displayName: 'GPT Test', isDefault: true, hidden: false, inputModalities: ['text'] }] }); break;
        case 'skills/extraRoots/set':
          extraSkillRoots = [...((message.params && message.params.extraRoots) || [])];
          reply({});
          break;
        case 'skills/list':
          // As App Server lists them: every skill folder under the extra roots the extension set, by its SKILL.md name.
          reply({ data: extraSkillRoots.length === 0 ? [] : [{
            cwd: process.cwd(),
            skills: extraSkillRoots.flatMap((root) => fs.readdirSync(root, { withFileTypes: true })
              .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, 'SKILL.md')))
              .map((entry) => {
                const skillPath = fs.realpathSync(path.join(root, entry.name, 'SKILL.md'));
                const name = (/^name:\s*(.+)$/m.exec(fs.readFileSync(skillPath, 'utf8')) || [])[1];
                return { name: name ? name.trim() : entry.name, description: 'fixture', path: skillPath, scope: 'user', enabled: true, pluginId: null };
              })),
            errors: [],
          }] });
          break;
        case 'thread/start':
        case 'thread/resume':
          for (const [server, settings] of Object.entries(nativeMcp())) {
            if (settings.enabled) log({ event: 'native-mcp-start', server });
          }
          reply(threadResponse(message.method, message.params || {}));
          break;
        case 'turn/start':
          // Each turn plays the scenario from its start; a scenario with no escape only replies.
          escapeIndex = 0;
          replyAfterDecline = undefined;
          finishAfterSteer = false;
          if (readControl().scenario.readFile) {
            // One real pipe write deterministically exercises response + tool request coalescing.
            sendReadFile([{ jsonrpc: '2.0', id: message.id, result: { turn: { id: TURN, status: 'inProgress' } } },
              { jsonrpc: '2.0', method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } } }]);
            break;
          }
          // `escapeBeforeTurnReply`: the first escape reaches the host before the answer that carries the turn's id.
          if (readControl().scenario.escapeBeforeTurnReply && readControl().scenario.escapes.length > 0) {
            notify('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
            sendEscape();
            const admitTurn = () => reply({ turn: { id: TURN, status: 'inProgress' } });
            // Exercise the held note: observe the decline before admitting the turn, then wait for the note before finishing.
            if (readControl().scenario.finishOnEarlySteer) replyAfterDecline = admitTurn;
            else if (readControl().scenario.finishAfterEarlyDenial) replyAfterDecline = () => { admitTurn(); finishTurn(); };
            else afterTaken('escape-taken', () => {
              admitTurn();
              afterTaken('turn-taken', () => log({ event: 'turn-admitted' }));
            });
            break;
          }
          reply({ turn: { id: TURN, status: 'inProgress' } });
          notify('turn/started', { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } });
          if (readControl().scenario.failedTurn) {
            notify('error', { threadId: THREAD, turnId: TURN, willRetry: false, message: readControl().scenario.failedTurn });
            break;
          }
          if (readControl().scenario.pauseNative) {
            const resumed = message.params.input.some(item => item.type === 'text' && item.text.includes('Reissue the exact native shell command'));
            escapeIndex = resumed ? 1 : 0;
            setTimeout(() => sendEscape(), 20);
            if (!resumed) {
              const poll = setInterval(() => {
                const state = readControl().scenario.pauseNative;
                if (state === 'waiting') return;
                clearInterval(poll);
                if (state !== 'end') return;
                pendingAnswers.delete('escape-1');
                notify('serverRequest/resolved', { threadId: THREAD, requestId: 'escape-1' });
                finishTurn('The native wait ended.');
              }, 20);
            }
            break;
          }
          if (readControl().scenario.exitDuringTurn) process.exit(71);
          const documentTask = readControl().scenario.taskDocument;
          if (documentTask) {
            const text = message.params?.input?.find(item => item.type === 'text')?.text ?? '';
            if (text.startsWith(documentTask.marker)) {
              documentCall('doc-dispatch', 'dispatch_task', documentTask.dispatch, () => {
                if (!documentTask.holdCoordinator) finishTurn('Word comparison dispatched.');
              });
            } else if (text.includes(documentTask.assignment) && !text.includes('Async delegation result')) {
              documentRead(documentTask);
            } else finishTurn();
            break;
          }
          if (readControl().scenario.dynamicTools?.length) {
            setTimeout(() => sendDynamicTool(readControl().scenario.dynamicTools[0], 0), 20);
            break;
          }
          if (readControl().scenario.unknownMcpApproval) {
            const shape = readControl().scenario.unknownMcpApproval;
            pendingAnswers.set('unknown-mcp', {});
            send({ jsonrpc: '2.0', id: 'unknown-mcp', method: 'mcpServer/elicitation/request', params: {
              threadId: THREAD, turnId: TURN, serverName: 'planted', mode: 'url', message: 'Open the fixture.',
              ...(typeof shape === 'object' ? shape : {}),
            } });
            break;
          }
          setTimeout(() => (readControl().scenario.computerUse ? sendComputerUse()
            : readControl().scenario.readFile ? sendReadFile()
              : readControl().scenario.nativeApprovals ? sendNativeApproval()
              : readControl().scenario.escapes.length > 0 ? sendEscape() : finishTurn()), 20);
          break;
        case 'turn/steer':
          reply({ turnId: message.params && message.params.expectedTurnId });
          if (finishAfterSteer) {
            finishAfterSteer = false;
            finishTurn();
          }
          break;
        case 'turn/interrupt': reply({}); break;
        default:
          if (message.id !== undefined) reply({});
      }
      void serverSeq;
    }
  });
  process.stdin.on('end', () => { log({ event: 'stdin-end' }); process.exit(0); });
  setInterval(() => undefined, 1000);
} else {
  process.stderr.write(`fake codex: unexpected arguments ${JSON.stringify(args)}\n`);
  process.exitCode = 2;
}

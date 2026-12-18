import { mergeEnvironment } from '../../host/mergeEnvironment';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { execFile, type ChildProcess } from 'node:child_process';
import { terminateChildProcessTree } from '../processTree';

/** Deterministic protocol transport only. command/exec runs the real argv; this fake is not OS sandbox evidence. */
/** v0.9.111 (R7 §5.2 B): a hook entry as App Server's hooks/list reports it (fields measured on 0.171.0-alpha.13.2). */
export interface FixtureHookEntry { key: string; source: string; enabled: boolean; trustStatus: string; isManaged: boolean; eventName: string;
  matcher?: string; command?: string; currentHash?: string; handlerType?: string; async?: boolean; timeoutSec?: number }

export function managedCodexTransport(options: { unsupportedCommand?: boolean; imageModels?: string[];
  /**
   * hooks/list as measured: by cwd, the person's own hooks; by thread, those plus one session-flags entry per hook of the
   * last start/resume overlay, trusted only when the overlay's state names its key with its current hash.
   */
  hooks?: { user?: FixtureHookEntry[]; tamper?: (entries: FixtureHookEntry[], scope: 'cwd' | 'thread') => FixtureHookEntry[]; unsupported?: boolean };
  /** v0.9.111: App Server refuses turn/steer, as it does for a turn that has already ended. */
  steerRefused?: boolean;
  /** v0.9.111 (N-S1): a thread/resume in a new process needs a rollout, which only a turn creates (measured offline). */
  rolloutRequired?: boolean;
  /** v0.9.111 (Codex's audit of 7eed5e89, F1): a process number for a generation, so an injected stop is not seen. */
  pidForGeneration?: (generation: number) => number | undefined;
  /**
   * v0.9.111 (S-D environment row): config/read's shell_environment_policy. By default the shape measured on
   * 0.171.0-alpha.13.2 with no policy configured (every field null); 'absent' leaves the key out.
   */
  shellEnvironmentPolicy?: unknown;
  /** v0.9.111 (presence-only): called as a durable thread/start or thread/resume is handled, before its reply. */
  onLoad?: (method: string, generation: number) => void;
  /** v0.9.111 (presence-only §3.3): every turn gets its own id (turn-native-1, -2, ...), as App Server's do. */
  uniqueTurnIds?: boolean } = {}) {
  const messages: any[] = []; const waiters = new Map<string, (value: any) => void>();
  const processes = new Map<string, ChildProcess>(); let proc: any;
  // v0.9.111 (N-S1, measured on 0.171.0-alpha.13.2): per process, a thread's configuration is fixed at its first load
  // there; a later thread/resume of it in the same process is accepted and changes nothing.
  let generation = 0; let ephemeral = 0; const dispatched = new Set<string>(); let turns = 0; let lastTurnId = 'turn-native';
  const installed: Array<{ generation: number; threadId: string; features: unknown; hookCommands: string[]; shellPolicy: unknown }> = [];
  const reportedPolicy = options.shellEnvironmentPolicy ?? { inherit: null, ignore_default_excludes: null, exclude: null, set: null, include_only: null,
    filters: null, experimental_use_profile: null };
  const emit = (message: unknown) => queueMicrotask(() => proc.stdout.emit('data', JSON.stringify(message) + '\n'));
  const spawn = (_command: string, args: string[]) => {
    const setting = (key: string) => { const text = args.find(arg => arg.startsWith(key + '='))?.slice(key.length + 1); try { return text === undefined ? undefined : JSON.parse(text); } catch { return text; } };
    proc = managedClaudeTransport().spawn();
    const thisGeneration = ++generation;
    const pid = options.pidForGeneration?.(thisGeneration); if (pid !== undefined) proc.pid = pid;
    const loaded = new Map<string, any>();
    proc.stdin = { writable: true, end: () => {}, write: (text: string) => {
      for (const line of text.split('\n').filter(Boolean)) {
        const message = JSON.parse(line); messages.push(message);
        const reply = (result: unknown) => emit({ jsonrpc: '2.0', id: message.id, result });
        if (message.method === 'initialize') reply({});
        else if (message.method === 'config/read') reply({ config: { model_provider: 'openai', analytics: { enabled: false }, otel: { exporter: 'none' },
          approval_policy: setting('approval_policy'), approvals_reviewer: setting('approvals_reviewer'), sandbox_mode: setting('sandbox_mode'),
          sandbox_workspace_write: { network_access: setting('sandbox_workspace_write.network_access') === true }, apps: { _default: { default_tools_approval_mode: setting('apps._default.default_tools_approval_mode'), approvals_reviewer: setting('apps._default.approvals_reviewer') } },
          ...(reportedPolicy === 'absent' ? {} : { shell_environment_policy: reportedPolicy }) }, origins: {}, layers: [] });
        else if (message.method === 'model/list') reply({ data: (options.imageModels ?? []).map(model => ({ id: model, model, inputModalities: ['text', 'image'] })) });
        else if (message.method === 'skills/list') reply({ data: [] });
        else if (message.method === 'skills/extraRoots/set' || message.method === 'turn/interrupt') reply({});
        else if ((message.method === 'thread/start' || message.method === 'thread/resume') && (() => {
          const id = message.method === 'thread/resume' ? String(message.params.threadId) : message.params.ephemeral ? `ephemeral-${++ephemeral}` : 'thread-native';
          if (message.method === 'thread/resume' && !loaded.has(id) && options.rolloutRequired && !dispatched.has(id)) {
            emit({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: `no rollout found for thread id ${id}` } }); return true;
          }
          if (message.method === 'thread/start' || !loaded.has(id)) loaded.set(id, message.params.config ?? {});
          if (!message.params.ephemeral) options.onLoad?.(message.method, thisGeneration);
          message.threadIdForReply = id;
          return false;
        })()) continue;
        else if (message.method === 'thread/start' || message.method === 'thread/resume') reply({ thread: { id: message.threadIdForReply }, cwd: message.params.cwd,
          approvalPolicy: message.params.approvalPolicy, approvalsReviewer: message.params.approvalsReviewer, modelProvider: message.params.modelProvider,
          runtimeWorkspaceRoots: message.params.runtimeWorkspaceRoots,
          sandbox: message.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false }
            : { type: 'workspaceWrite', writableRoots: message.params.config?.sandbox_workspace_write?.writable_roots ?? [], networkAccess: message.params.config?.sandbox_workspace_write?.network_access === true, excludeTmpdirEnvVar: true, excludeSlashTmp: true } });
        else if (message.method === 'turn/start') {
          const threadId = String(message.params.threadId); dispatched.add(threadId);
          const config = loaded.get(threadId);
          installed.push({ generation: thisGeneration, threadId, features: config?.features,
            hookCommands: (config?.hooks?.PreToolUse ?? []).flatMap((group: any) => (group.hooks ?? []).map((hook: any) => hook.command)),
            shellPolicy: config?.shell_environment_policy });
          lastTurnId = options.uniqueTurnIds ? `turn-native-${++turns}` : 'turn-native';
          reply({ turn: { id: lastTurnId, status: 'inProgress' } });
        }
        else if (message.method === 'turn/steer' && options.steerRefused) emit({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'no active turn' } });
        else if (message.method === 'hooks/list') {
          if (options.hooks?.unsupported) { emit({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }); continue; }
          const user = (options.hooks?.user ?? []).map(entry => ({ ...entry }));
          const scope = message.params?.threadId ? 'thread' as const : 'cwd' as const;
          let entries: FixtureHookEntry[] = user;
          if (scope === 'thread') {
            const hooks = loaded.get(String(message.params.threadId))?.hooks;
            const session = (hooks?.PreToolUse ?? []).flatMap((group: any, g: number) => (group.hooks ?? []).map((hook: any, h: number) => {
              const key = `C:\<session-flags>\config.toml:pre_tool_use:${g}:${h}`;
              const currentHash = 'sha256:' + createHash('sha256').update(JSON.stringify([group.matcher, hook.command, hook.timeout])).digest('hex');
              return { key, source: 'sessionFlags', enabled: true, trustStatus: hooks?.state?.[key]?.trusted_hash === currentHash ? 'trusted' : 'untrusted',
                isManaged: false, eventName: 'preToolUse', matcher: group.matcher, command: hook.command, currentHash,
                handlerType: hook.type, async: hook.async === true, timeoutSec: hook.timeout };
            }));
            entries = [...user, ...session];
          }
          reply({ data: [{ cwd: message.params?.cwds?.[0] ?? '', hooks: options.hooks?.tamper ? options.hooks.tamper(entries, scope) : entries, warnings: [], errors: [] }] });
        }
        else if (message.method === 'command/exec') {
          if (options.unsupportedCommand) { emit({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }); continue; }
          const argv = message.params.command;
          const child = execFile(argv[0], argv.slice(1), { cwd: message.params.cwd, env: mergeEnvironment(process.platform, process.env, message.params.env), windowsHide: true }, error => {
            processes.delete(message.params.processId); reply({ exitCode: error ? typeof error.code === 'number' ? error.code : 1 : 0, stdout: '', stderr: '' });
          }); processes.set(message.params.processId, child);
        } else if (message.method === 'command/exec/terminate') {
          const child = processes.get(message.params.processId);
          void (child ? terminateChildProcessTree(child) : Promise.resolve()).then(() => reply({}));
        } else if (message.id !== undefined && !message.method) waiters.get(String(message.id))?.(message);
      }
      return true;
    } };
    return proc;
  };
  return { spawn: spawn as any, messages, installed, generations: () => generation, turnId: () => lastTurnId,
    notify(method: string, params: Record<string, unknown>) { emit({ jsonrpc: '2.0', method, params }); },
    /** A request from App Server to the client (an approval, for example); resolves with the client's response. */
    serverRequest(method: string, params: Record<string, unknown>, id: string): Promise<any> {
      return new Promise(resolve => { waiters.set(id, resolve); emit({ jsonrpc: '2.0', id, method, params }); });
    },
    call(tool: string, args: Record<string, unknown>, id: string): Promise<any> {
      return new Promise(resolve => { waiters.set(id, resolve); emit({ jsonrpc: '2.0', id, method: 'item/tool/call', params: {
        threadId: 'thread-native', turnId: 'turn-native', callId: id, tool, arguments: args,
      } }); });
    },
    stop: async () => { proc.kill(); },
  };
}

export function managedClaudeTransport() {
  const calls: Array<{ args: string[] }> = [];
  const spawn = (_command?: string, args: string[] = []) => {
    calls.push({ args }); const proc: any = new EventEmitter(); proc.exitCode = null;
    // Deliberately no PID: this is transport state, never an OS process to signal.
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.stdout.setEncoding = proc.stderr.setEncoding = () => {};
    proc.stdin = { writable: true, write: () => true, end: () => {} };
    proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0); return true; };
    queueMicrotask(() => proc.emit('spawn')); return proc;
  };
  return { spawn: spawn as any, calls };
}

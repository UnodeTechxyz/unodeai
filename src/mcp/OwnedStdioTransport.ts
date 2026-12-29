import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { captureChildProcessTree, hostShutdown, terminateCapturedChildTree } from '../backend/processTree';
import { McpStdioLineBuffer } from './McpStdioLineBuffer';
import { stdioChildEnvironment } from './stdioChildEnvironment';

// The SDK used cross-spawn for user-configured commands. Keep its relative-command,
// PATH, shebang and Windows .cmd adapter semantics, including argument escaping.
const spawn: typeof import('node:child_process').spawn = require('cross-spawn');

const STDIO_CLOSE_GRACE_MS = 2_000; // SDK 1.32: EOF, then SIGTERM, then forced stop.

function rootEnded(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForRootExit(child: ChildProcess): Promise<void> {
  if (rootEnded(child)) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      child.removeListener('exit', finish);
      resolve();
    };
    const timer = setTimeout(finish, STDIO_CLOSE_GRACE_MS);
    // An exited root can leave pipes held open by descendants. Do not wait for
    // those pipes to close before stopping the captured descendants.
    child.once('exit', finish);
  });
}

/** One connection owns one child; only closing the connection stops its tree. */
export class OwnedStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly stderr = new PassThrough();
  private readonly readBuffer = new McpStdioLineBuffer();
  private child?: ChildProcess;
  private closing?: Promise<void>;
  private forgetShutdown?: () => void;
  private closed = false;

  constructor(
    private readonly params: { command: string; args: string[]; env: Record<string, string> },
    private readonly shutdown = hostShutdown,
  ) {}

  async start(): Promise<void> {
    if (this.shutdown.started || this.child || this.closing) throw new Error('Stdio transport already started or closed.');
    await new Promise<void>((resolve, reject) => {
      const child = this.child = spawn(this.params.command, this.params.args, {
        env: stdioChildEnvironment(process.platform, this.params.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: process.platform === 'win32',
      });
      // Shutdown can begin before the hub has a client to close.
      this.forgetShutdown = this.shutdown.onBegin(() => { void this.close().catch(() => undefined); });
      child.on('error', error => { reject(error); this.onerror?.(error); });
      child.once('spawn', resolve);
      child.once('close', () => {
        // Notify the protocol promptly on a spontaneous disconnect. The child handle
        // is retained so close can record an already-ended root as unobserved.
        if (!this.closing) this.notifyClosed();
        void this.close().catch(() => undefined);
      });
      child.stdin.on('error', error => this.onerror?.(error));
      child.stdout.on('error', error => this.onerror?.(error));
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.closing || this.closed) return;
        try {
          for (const line of this.readBuffer.readLines(chunk)) {
            try {
              const message = deserializeMessage(line);
              this.onmessage?.(message);
            } catch (error) {
              this.onerror?.(error as Error);
            }
            if (this.closing || this.closed) break;
          }
        } catch (error) {
          this.onerror?.(error as Error);
          void this.close().catch(() => undefined);
        }
      });
      child.stderr.pipe(this.stderr);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!stdin || this.closing || this.closed) throw new Error('Not connected');
    await new Promise<void>((resolve, reject) => {
      stdin.write(serializeMessage(message), error => error ? reject(error) : resolve());
    });
  }

  close(): Promise<void> {
    // Publish the single cleanup promise before any synchronous callbacks can reenter close.
    return this.closing ??= Promise.resolve().then(async () => {
      const child = this.child;
      try {
        if (child?.pid !== undefined) {
          // Capture before EOF can orphan descendants. Preserve the SDK's two
          // grace periods, then observe the entire captured tree, not just the root.
          const tree = await captureChildProcessTree(child);
          try { child.stdin?.end(); } catch { /* SDK best effort */ }
          await waitForRootExit(child);
          if (!rootEnded(child)) {
            try { child.kill('SIGTERM'); } catch { /* SDK best effort */ }
            await waitForRootExit(child);
          }
          const outcome = await terminateCapturedChildTree(tree);
          if (outcome.status !== 'confirmed-stopped') {
            console.warn('[MCP] Process tree stop was not confirmed:', outcome.status === 'unknown'
              ? outcome.detail : 'the root had already ended');
          }
        }
      } catch {
        console.warn('[MCP] Process tree stop could not be observed.');
      } finally {
        // A failed observation is not proof of exit. Release the local connection
        // without a second PID-only or root-only kill, even if the child survived.
        this.forgetShutdown?.();
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref();
        this.stderr.end();
        this.readBuffer.clear();
        this.notifyClosed();
      }
    });
  }

  private notifyClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
}

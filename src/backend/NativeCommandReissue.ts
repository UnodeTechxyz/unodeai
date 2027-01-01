import * as path from 'node:path';
import { captureCwdIdentity, comparableRealpath, sameCwdIdentity, type CwdIdentityResult } from './commandStartCheck';
import { fileToolReachesAnotherComputer } from '../host/namedOutsidePaths';

export interface NativeCommandRequest {
  sessionId: string;
  requestId: string;
  taskId: string;
  attemptId?: string;
  mode: 'plan' | 'act';
  authorityRevision?(): unknown;
  /** Check request ownership at both stages and current limits before reissue. */
  available(stage: 'queue' | 'reissue'): boolean;
  /** Withdraw the matching moved wait and return its claim if it was approved and queued. */
  settleMovedRetry?(candidate: NativeCommandReissue): NativeCommandReissue | undefined;
}

export interface NativeCommandInvocation {
  owner: object;
  turn: object;
  itemId: string;
  command: string;
  shell: string;
  cwd: string;
  request: NativeCommandRequest;
  authority(): string;
  live(): boolean;
  ended?: AbortSignal;
}

export const NATIVE_COMMAND_OUTCOME_UNKNOWN = 'UnodeAi did not receive the command result. The command may have run. Check its effects before trying again.';

type State = 'waiting' | 'queued' | 'sent' | 'finished' | 'cancelled' | 'unknown';
type ApprovalCommit = (() => boolean) & { current(): boolean };

function localDirectory(cwd: string): boolean {
  return path.isAbsolute(cwd) && !fileToolReachesAnotherComputer(cwd) && !fileToolReachesAnotherComputer(path.resolve(cwd));
}

/** A process-local decision for one native operation. The CLI alone executes it and reports its result. */
export class NativeCommandReissue {
  private state: State = 'waiting';
  private delivered?: { turn: object; itemId: string };
  private approvedAt?: number;

  private constructor(
    private readonly original: NativeCommandInvocation,
    private readonly directory: CwdIdentityResult,
    private readonly deadline: number,
    private readonly authority: string,
    private heldEffect?: () => Promise<boolean>,
  ) {}

  static async capture(invocation: NativeCommandInvocation, deadline: number,
    effectCurrent?: () => Promise<boolean>): Promise<NativeCommandReissue | undefined> {
    if (!invocation.command || !invocation.shell || !invocation.itemId || !localDirectory(invocation.cwd)) return undefined;
    const authority = NativeCommandReissue.authorityOf(invocation);
    const directory = await captureCwdIdentity(invocation.cwd);
    if (directory.kind !== 'physical' || !invocation.live() || NativeCommandReissue.authorityOf(invocation) !== authority) return undefined;
    return new NativeCommandReissue(invocation, directory, deadline, authority, effectCurrent);
  }

  originalLive(): boolean { return this.original.live(); }

  holdEffect(check: (() => Promise<boolean>) | undefined): void { this.heldEffect = check; }

  async effectCurrent(): Promise<boolean> {
    return await sameCwdIdentity(this.directory) === 'same' && (!this.heldEffect || await this.heldEffect());
  }

  onOriginalEnd(paused: () => void): () => void {
    const signal = this.original.ended;
    if (signal?.aborted || !this.original.live()) paused();
    else signal?.addEventListener('abort', paused, { once: true });
    return () => signal?.removeEventListener('abort', paused);
  }

  waiting(): boolean { return this.state === 'waiting'; }

  sameItemAs(other: NativeCommandReissue): boolean {
    return this.original.owner === other.original.owner && this.original.turn === other.original.turn
      && this.original.itemId === other.original.itemId;
  }

  sameOperationAs(other: NativeCommandReissue): boolean {
    const retry = other.original;
    const { directory } = this;
    const retryDirectory = other.directory;
    return this.sameRequest(retry) && retry.live()
      && retry.turn !== this.original.turn && retry.itemId !== this.original.itemId
      && retry.command === this.original.command && retry.shell === this.original.shell
      && other.authority === this.authority && NativeCommandReissue.authorityOf(retry) === this.authority
      && directory.kind === 'physical' && retryDirectory.kind === 'physical'
      && comparableRealpath(directory.realpath) === comparableRealpath(retryDirectory.realpath)
      && directory.dev === retryDirectory.dev && directory.ino === retryDirectory.ino;
  }

  answerOnce(): void { this.approvedAt ??= Date.now(); }

  private static authorityOf(invocation: NativeCommandInvocation): string {
    return JSON.stringify([invocation.authority(), invocation.request.authorityRevision?.()]);
  }

  private sameRequest(invocation: NativeCommandInvocation): boolean {
    const original = this.original.request;
    const request = invocation.request;
    return invocation.owner === this.original.owner && request.sessionId === original.sessionId
      && request.requestId === original.requestId && request.taskId === original.taskId
      && request.attemptId === original.attemptId && request.mode === original.mode;
  }

  private current(invocation: NativeCommandInvocation): boolean {
    return this.sameRequest(invocation) && invocation.request.available('reissue')
      && NativeCommandReissue.authorityOf(invocation) === this.authority;
  }

  /** The original reply and the resumed reply draw on the same decision. */
  prepareOriginal(): ApprovalCommit {
    return this.commit(this.original, () => this.state === 'waiting' && this.original.live());
  }

  private commit(invocation: NativeCommandInvocation, current: () => boolean): ApprovalCommit {
    return Object.assign(() => {
      if (!current()) return false;
      this.markSent(invocation);
      return true;
    }, { current });
  }

  queue(): boolean {
    if (this.state !== 'waiting' || this.original.live() || this.approvedAt === undefined || this.approvedAt >= this.deadline
      || !this.original.request.available('queue')) return false;
    this.state = 'queued';
    return true;
  }

  cancel(): void {
    if (this.state === 'waiting' || this.state === 'queued') this.state = 'cancelled';
  }

  finishWait(): void {
    if (this.state === 'waiting' && this.approvedAt === undefined) this.state = 'cancelled';
  }

  /** Check the directory asynchronously, then return a synchronous, one-use commit for the reply boundary. */
  async prepare(invocation: NativeCommandInvocation): Promise<ApprovalCommit | undefined> {
    if (invocation.command !== this.original.command || invocation.shell !== this.original.shell || !localDirectory(invocation.cwd)) return undefined;
    const same = await sameCwdIdentity(this.directory, invocation.cwd) === 'same';
    const usable = () => same && this.state === 'queued' && invocation.turn !== this.original.turn
      && invocation.itemId !== this.original.itemId && invocation.live() && this.current(invocation);
    if (!usable()) return undefined;
    return this.commit(invocation, usable);
  }

  observe(turn: object | undefined, itemId: string): void {
    if (this.state === 'sent' && this.delivered?.turn === turn && this.delivered?.itemId === itemId) this.state = 'finished';
  }

  /** A send may have caused the command even if the native result never made it back. */
  end(turn: object | undefined): boolean {
    if (this.state !== 'sent' || this.delivered?.turn !== turn) return false;
    this.state = 'unknown';
    return true;
  }

  private markSent(invocation: NativeCommandInvocation): void {
    this.delivered = { turn: invocation.turn, itemId: invocation.itemId };
    this.state = 'sent';
  }
}

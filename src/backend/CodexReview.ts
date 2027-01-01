import * as path from 'node:path';
import { fileToolReachesAnotherComputer } from '../host/namedOutsidePaths';
import { isPathInsideOrEqual } from './pathContainment';
import { physicalPath } from './workspacePath';
import { repositoryCliEffectiveHome } from '../security/RepositoryCliConfig';
import { comparableRealpath } from './commandStartCheck';

/** Exact native fields, kept in memory only while the command is awaiting its answer. */
export interface CodexReviewRequest {
  command: string;
  cwd: string;
  reason: string;
  scope?: CommandReviewScope;
  fileText?: unknown;
  current(): boolean;
  signal: AbortSignal;
  chooseManually(): void;
}

export interface CommandReviewScope {
  writableRoots: readonly string[];
  reviewWriteRoots?: readonly string[];
  sandbox: string;
  namedPaths: readonly string[];
  verifiedTargets: readonly string[];
}

export type CodexReviewReason = 'routine' | 'uncertain' | 'risk';

/** Content-free review evidence. Command and working directory are available in native activity. */
export interface CodexReviewReceipt {
  model: string;
  destination: string;
  cost: string;
  reason: CodexReviewReason;
  usageUnitId?: string;
}

export interface CodexReviewAllowance {
  receipt: CodexReviewReceipt;
  writeLocations?: readonly string[];
  current(): boolean;
}

export interface CommandReviewAsk {
  ask: string;
}

export type CommandReviewResult = CodexReviewAllowance | CommandReviewAsk | undefined;
export type CommandReviewer = (request: CodexReviewRequest) => Promise<CommandReviewResult>;

export function reviewWritesInScope(locations: readonly string[], roots: readonly string[]): boolean {
  return locations.every(location => path.isAbsolute(location) && !fileToolReachesAnotherComputer(location)
    && !fileToolReachesAnotherComputer(path.resolve(location))
    && roots.some(root => isPathInsideOrEqual(root, location)
      && isPathInsideOrEqual(physicalPath(root), physicalPath(location))));
}

/** Absolute spellings are hints for the reviewer and card. This scan does not inspect the filesystem. */
export function commandReviewNamedPaths(command: string): string[] {
  const names = new Set<string>();
  const operands = command.trimStart().replace(/^(?:"[^"]*"|'[^']*'|\S+)(?:\s+|$)/, '');
  const quoted = /["']((?:[a-z]:[\\/]|\/)[^"'\r\n]+)["']/gi;
  const plain = /(?<![:\w/])(?:[a-z]:[\\/]|\/)[^\s"'`|<>;,(){}]+/gi;
  const pathShaped = (target: string) => path.isAbsolute(target)
    && !(path.sep === '\\' && /^\/[a-z][\w-]*(?::[^/\\]+)?$/i.test(target));
  const remainder = operands.replace(quoted, (_text, target: string) => {
    if (pathShaped(target)) names.add(target);
    return ' ';
  });
  for (const [target] of remainder.matchAll(plain)) if (pathShaped(target)) names.add(target);
  return [...names];
}

export function commandNamesCliHome(command: string, cwd: string): boolean {
  const comparable = (value: string) => comparableRealpath(value).replaceAll(path.sep, '/');
  const input = comparable(command);
  const homeVariables = /\b(CODEX_HOME|CLAUDE_CONFIG_DIR)\b/gi;
  for (const [name] of command.matchAll(homeVariables)) {
    if ([comparable('CODEX_HOME'), comparable('CLAUDE_CONFIG_DIR')].includes(comparable(name))) return true;
  }
  const homeAliases = /(?<![\w./\\~-])(?:~|\$(?:HOME|USERPROFILE|env:HOME|env:USERPROFILE)|\$\{(?:HOME|USERPROFILE|env:HOME|env:USERPROFILE)\}|%(?:HOME|USERPROFILE)%)[\\/](\.codex|\.claude)(?=$|[\\/\s"'`|<>;,(){}\]])/gi;
  for (const [, folder] of command.matchAll(homeAliases)) {
    if (['.codex', '.claude'].includes(comparable(folder))) return true;
  }
  return (['claude', 'codex'] as const).some(kind => {
    const home = repositoryCliEffectiveHome(kind, cwd, process.env);
    const relative = path.relative(cwd, home);
    return isPathInsideOrEqual(home, cwd) || [home, physicalPath(home), relative].some(name =>
      name && input.includes(comparable(name)));
  });
}

/** The undefined result means the route was unavailable. Rejected and timed-out attempts can retry. */
export async function attemptCommandReview(request: Omit<CodexReviewRequest, 'signal' | 'chooseManually'>,
  review: CommandReviewer, deadline: number, signal?: AbortSignal,
): Promise<CommandReviewResult> {
  return attemptReview(request, attempt => review(attempt), deadline, signal,
    () => ({ ask: 'The reviewer could not finish checking this command.' }));
}

type ReviewLifetime = Pick<CodexReviewRequest, 'signal' | 'chooseManually'>;

export type ReviewFailureReason = 'preparation-timeout' | 'timeout' | 'rate-limited' | 'invalid-reply' | 'exit-code' | 'refused-before-start' | 'transport-failed';

export type ReviewStartReason = 'program-changed' | 'connection-changed' | 'request-changed' | 'limit-reached'
  | 'start-failed' | 'off' | 'human-only' | 'unavailable' | 'context-too-large' | 'manual'
  | 'cli-declined' | 'api-declined';

export class ReviewAttemptError extends Error {
  constructor(readonly reason: ReviewFailureReason, readonly exitCode?: number, readonly timedOut = false) {
    super(reason === 'invalid-reply' ? 'Invalid approval reviewer reply' : reason);
  }
}

export class ReviewStartError extends ReviewAttemptError {
  constructor(readonly startReason: ReviewStartReason, readonly retryBinding?: string) {
    super('refused-before-start');
  }
}

export const COMMAND_REVIEW_PROCESS_MS = 45_000;
const COMMAND_REVIEW_ATTEMPT_MS = 50_000;
const rateLimitedAttempts = new WeakSet<AbortSignal>();
const dispatchedAttempts = new WeakSet<AbortSignal>();

export function markReviewDispatched(signal: AbortSignal): void {
  dispatchedAttempts.add(signal);
}

export function markReviewRateLimit(signal: AbortSignal): void {
  rateLimitedAttempts.add(signal);
}

export function reviewRateLimitSeen(signal: AbortSignal): boolean {
  return rateLimitedAttempts.has(signal);
}

export function approvalReviewFailureMessage(reason: ReviewFailureReason | ReviewStartReason): string {
  switch (reason) {
    case 'preparation-timeout': return 'The AI check timed out before it could start, so this one is yours to decide.';
    case 'timeout': return 'The AI check timed out, so this one is yours to decide.';
    case 'rate-limited': return 'Codex is receiving too many requests right now, so this one is yours to decide.';
    case 'invalid-reply': return 'The AI check returned an answer UnodeAi could not read, so this one is yours to decide.';
    case 'exit-code': return 'The AI check stopped before answering, so this one is yours to decide. If this keeps happening, check that Claude Code or Codex is signed in.';
    case 'start-failed':
    case 'refused-before-start': return 'The AI check could not start, so this one is yours to decide.';
    case 'program-changed': return 'The program for AI command checks changed, so this one is yours to decide.';
    case 'connection-changed': return 'The connection or permission for AI command checks is no longer current.';
    case 'cli-declined': return 'You declined AI checks with this CLI, so this one is yours to decide.';
    case 'api-declined': return 'AI checks for this model are not allowed, but you can ask again by choosing it under “AI that checks commands”.';
    case 'request-changed': return 'The request changed during the AI check.';
    case 'limit-reached': return 'The AI check would exceed this request’s limit.';
    case 'off': return 'AI command checking is off.';
    case 'human-only': return 'This command needs your approval under the current settings.';
    case 'unavailable': return 'No AI checker is available for this command.';
    case 'context-too-large': return 'This request and its corrections exceed the AI check’s context window. This one is yours to decide.';
    case 'manual': return 'You chose to decide this command yourself.';
    case 'transport-failed': return 'UnodeAi could not reach the AI that checks commands, so this one is yours to decide.';
  }
}

export async function attemptReview<Request extends Pick<CodexReviewRequest, 'current'>, Decision>(
  request: Request, review: (request: Request & ReviewLifetime, previousError?: ReviewAttemptError) => Promise<Decision | undefined>,
  deadline: number, signal: AbortSignal | undefined, onFailure: (reason: ReviewFailureReason | ReviewStartReason) => Decision,
  allowBusyHost = false, command = false,
): Promise<Decision | undefined> {
  const manual = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, manual.signal]) : manual.signal;
  const current = () => !lifetime.aborted && Date.now() < deadline && request.current();
  let failure: ReviewFailureReason | ReviewStartReason = 'timeout';
  let previousError: ReviewAttemptError | undefined;
  const stopped = () => signal?.aborted || !request.current();
  const interruptedDecision = () => command && !stopped()
    ? onFailure(manual.signal.aborted ? 'manual' : failure) : undefined;
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const window = new AbortController();
    const remaining = deadline - Date.now();
    const ms = allowBusyHost ? Math.min(COMMAND_REVIEW_ATTEMPT_MS, remaining)
      : Math.min(20_000, Math.max(1, Math.floor(remaining / 3)));
    const attemptSignal = AbortSignal.any([lifetime, window.signal]);
    let drain: ReturnType<typeof setImmediate> | undefined;
    const timer = setTimeout(() => {
      if (allowBusyHost) drain = setImmediate(() => {
        drain = setImmediate(() => window.abort(new ReviewAttemptError('timeout')));
      });
      else window.abort();
    }, ms);
    const interrupted = Symbol();
    let stop: () => void = () => undefined;
    const abort = new Promise<typeof interrupted>(resolve => {
      stop = () => resolve(interrupted);
      if (attemptSignal.aborted) stop();
      else attemptSignal.addEventListener('abort', stop, { once: true });
    });
    try {
      const attemptRequest = { ...request, signal: attemptSignal,
        current: () => current() && !attemptSignal.aborted, chooseManually: () => manual.abort() };
      const result = await Promise.race([abort, previousError ? review(attemptRequest, previousError) : review(attemptRequest)]);
      if (!current()) return interruptedDecision();
      if (result !== interrupted && !window.signal.aborted) return result;
      failure = reviewRateLimitSeen(attemptSignal) ? 'rate-limited'
        : command && !dispatchedAttempts.has(attemptSignal) ? 'preparation-timeout' : 'timeout';
      if (command) break;
    } catch (error) {
      if (!current()) return interruptedDecision();
      previousError = error instanceof ReviewAttemptError ? error : undefined;
      failure = error instanceof ReviewStartError ? error.startReason : previousError?.reason ?? 'transport-failed';
      if (error instanceof ReviewStartError && error.startReason !== 'start-failed'
        || command && (failure === 'timeout' || failure === 'preparation-timeout' || previousError?.timedOut)) break;
    } finally {
      clearTimeout(timer);
      if (drain) clearImmediate(drain);
      attemptSignal.removeEventListener('abort', stop);
    }
  }
  return current() ? onFailure(failure) : interruptedDecision();
}

export interface CodexReviewActivity {
  callId: string;
  exitCode?: number;
}

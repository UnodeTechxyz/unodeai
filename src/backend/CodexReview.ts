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
  const manual = new AbortController();
  const lifetime = signal ? AbortSignal.any([signal, manual.signal]) : manual.signal;
  const current = () => !lifetime.aborted && Date.now() < deadline && request.current();
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const window = AbortSignal.timeout(Math.min(20_000, Math.max(1, Math.floor((deadline - Date.now()) / 3))));
    const attemptSignal = AbortSignal.any([lifetime, window]);
    const interrupted = Symbol();
    let stop: () => void = () => undefined;
    const abort = new Promise<typeof interrupted>(resolve => {
      stop = () => resolve(interrupted);
      if (attemptSignal.aborted) stop();
      else attemptSignal.addEventListener('abort', stop, { once: true });
    });
    try {
      const result = await Promise.race([abort, review({ ...request, signal: attemptSignal,
        current: () => current() && !attemptSignal.aborted, chooseManually: () => manual.abort() })]);
      if (!current()) return undefined;
      if (result !== interrupted && !window.aborted) return result;
    } catch {
      if (!current()) return undefined;
    } finally {
      attemptSignal.removeEventListener('abort', stop);
    }
  }
  return current() ? { ask: 'The reviewer could not finish checking this command.' } : undefined;
}

export interface CodexReviewActivity {
  callId: string;
  exitCode?: number;
}

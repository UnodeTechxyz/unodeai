import { lstatSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { literalCommandSegments } from './CommandPolicy';
import type { CommandShellIdentity } from './CommandShell';
import { isPathInsideOrEqual, isPathStrictlyInside } from './pathContainment';
import { windowsScopedCodexInvocation } from './WindowsCodexSandboxAdapter';
import { posixScopedCodexInvocation } from './PosixCodexCommandAdapter';

export type CodexLocalEffect = 'Read' | 'Write' | 'Delete';

export interface CodexCommandRule {
  effect: CodexLocalEffect;
  cwd: string;
  root: string;
  invocation: string;
  tokens: readonly string[];
}

export interface CodexCommandProof {
  scope: CodexCommandRule;
  prefix?: CodexCommandRule;
  argv: readonly string[];
  target: string;
}

function samePath(a: string, b: string): boolean {
  return isPathInsideOrEqual(a, b) && isPathInsideOrEqual(b, a);
}

function identity(value: string): readonly string[] {
  const physical = realpathSync.native(value);
  const stat = statSync(physical, { bigint: true });
  if (!stat.isFile()) throw new Error('Not a file');
  return [physical, String(stat.dev), String(stat.ino), String(stat.size), String(stat.ctimeNs)];
}

export function codexLiteralPrefix(prefix: readonly string[], argv: readonly string[]): boolean {
  return prefix.length <= argv.length && prefix.every((token, index) => token === argv[index]);
}

export function proveCodexCommand(input: {
  command: string;
  actionCommands: readonly string[];
  shell: CommandShellIdentity;
  cwd: string;
  readRoots: readonly string[];
  writeRoots: readonly string[];
  proposal: unknown;
}): CodexCommandProof | undefined {
  const make = (body: string): readonly string[] | undefined => {
    if (input.actionCommands.length !== 1 || input.actionCommands[0] !== body
      || !/^[a-z0-9_ .:/\\-]+$/i.test(body)) return undefined;
    const parts = literalCommandSegments(body, input.shell);
    return parts?.length === 1 ? parts[0] : undefined;
  };
  const parsed = process.platform === 'win32'
    ? windowsScopedCodexInvocation(input.command, make)
    : posixScopedCodexInvocation(input.command, make);
  if (!parsed || !path.isAbsolute(input.cwd) || /^[\\/]{2}/.test(input.cwd) || /^[\\/]{2}/.test(parsed.target)) return undefined;
  const roots = (parsed.effect === 'Read' ? input.readRoots : input.writeRoots)
    .filter((root) => path.isAbsolute(root) && !/^[\\/]{2}/.test(root));
  const lexicalTarget = path.resolve(input.cwd, parsed.target);
  if (!roots.some((root) => isPathStrictlyInside(root, lexicalTarget))
    || !roots.some((root) => isPathInsideOrEqual(root, input.cwd))) return undefined;
  try {
    const cwd = realpathSync.native(input.cwd);
    if (!statSync(cwd).isDirectory() || !samePath(cwd, input.cwd)) return undefined;
    if (parsed.target.split(/[\\/]/).includes('..')) return undefined;
    const target = path.resolve(cwd, parsed.target);
    const entry = lstatSync(target, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) return undefined;
    if (!entry && parsed.effect !== 'Write') return undefined;
    const physical = entry ? realpathSync.native(target) : path.join(realpathSync.native(path.dirname(target)), path.basename(target));
    if (!samePath(target, physical)) return undefined;
    const physicalRoots = roots.map((root) => {
      try {
        const physicalRoot = realpathSync.native(root);
        return statSync(physicalRoot).isDirectory() && samePath(root, physicalRoot) ? physicalRoot : undefined;
      } catch { return undefined; }
    });
    const root = physicalRoots.filter((candidate): candidate is string => !!candidate && isPathStrictlyInside(candidate, physical))
      .sort((a, b) => b.length - a.length)[0];
    if (!root || !physicalRoots.some((candidate) => candidate && isPathInsideOrEqual(candidate, cwd))) return undefined;
    if (path.relative(root, physical).split(path.sep).some((part) => part.startsWith('.') || /^(?:credentials?|secrets?|id_(?:rsa|ed25519))(?:\.|$)|\.(?:pem|key|pfx|p12)$/i.test(part))) return undefined;
    const executor = 'program' in parsed ? identity(parsed.program) : [];
    const invocation = JSON.stringify([input.shell.grammar, identity(parsed.executable), executor, parsed.argv[0].toLowerCase()]);
    const scope: CodexCommandRule = { effect: parsed.effect, cwd, root, invocation, tokens: [parsed.argv[0]] };
    const raw = input.proposal;
    const proposed = raw != null && typeof raw === 'object' && Object.keys(raw).length === 1 && 'command' in raw ? raw.command : raw;
    const tokens = raw == null ? parsed.argv.slice(0, parsed.anchor)
      : Array.isArray(proposed) && proposed.length >= parsed.anchor && (parsed.effect !== 'Write' || proposed.length === parsed.anchor) && proposed.every((token) => typeof token === 'string')
        && codexLiteralPrefix(proposed, parsed.argv) ? [...proposed] as string[] : undefined;
    if (!tokens) return undefined;
    return { scope, prefix: { ...scope, tokens }, argv: parsed.argv, target: physical };
  } catch { return undefined; }
}

export function matchesCodexCommand(rule: CodexCommandRule, proof: CodexCommandProof, prefix: boolean): boolean {
  return rule.effect === proof.scope.effect && rule.invocation === proof.scope.invocation
    && samePath(rule.cwd, proof.scope.cwd) && samePath(rule.root, proof.scope.root)
    && (!prefix || codexLiteralPrefix(rule.tokens, proof.argv));
}

export function codexCommandRuleHelp(rule: CodexCommandRule): string {
  return [rule.effect + ' in ' + rule.root, 'From ' + rule.cwd, 'Matches ' + rule.tokens.join(' '),
    'Matching commands may run outside the Codex sandbox.'].join('\n');
}

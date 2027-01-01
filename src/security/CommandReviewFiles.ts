import { constants, promises as fs, type BigIntStats } from 'node:fs';
import * as path from 'node:path';
import { commandMayDelete, literalCommandSegments } from '../backend/CommandPolicy';
import type { CommandShellIdentity } from '../backend/CommandShell';
import { commandFileSegments, inspectQuotedWrites, type QuotedWriteInspection } from '../backend/QuotedHeredoc';
import { isPathInsideOrEqual, isPathStrictlyInside, pathComparisonKey } from '../backend/pathContainment';
import { provenWrittenPath, readDeleteObservation, readDeleteTargets } from '../backend/ShellCommandGate';
import { physicalPath } from '../backend/workspacePath';
import { reachesAnotherComputer } from '../host/namedOutsidePaths';
import { hasReviewSecret } from './ApprovalReview';
import { isSensitiveDeleteName } from './sensitiveFileNames';

export const commandReviewFileTextBudget = 16 * 1024;

// Quoted or bare assignments, config directives and XML elements all use the same name screen.
const fileField = /(?<![\w."'-])(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([\w.-]+))[ \t]*[:=][ \t]*|^[ \t]*(?:ENV[ \t]+)?([\w.-]+)[ \t]+(?=\S)|<([\w.-]+)(?=[ \t>])/gi;
const privateKeyBlock = /-{4,}[ \t]*BEGIN[ \t]+[A-Z0-9 \t]*PRIVATE[ \t]+KEY(?:[ \t]+BLOCK)?[ \t]*-{4,}/i;
const endsWithConnector = /(?:\|\||&&|\?\?|[+?:])\s*(?:(?:\/\/|#).*)?$/;
const startsWithConnector = /^(?:\|\||&&|\?\?|[+?:,])/;
const endsWithComma = /,\s*(?:(?:\/\/|#).*)?$/;
const startsFieldOrClose = /^(?:[)}\]]|(?:"[^"]+"|'[^']+'|[\w.$-]+)[ \t]*[:=])/;
const quotedContinuation = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')[ \t]*[,;]?[ \t]*(?:(?:\/\/|#).*)?$/;
const namedField = /(?<![\w.-])(?:name|key)["']?[ \t]*[:=][ \t]*/i;
const literalFieldName = /^(?:"([\w.-]+)"|'([\w.-]+)'|([\w.-]+)(?=[ \t]*(?:$|[,}\]#]|\/\/)))/;

function namesSecret(name: string): boolean {
  const parts = name.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return /(?:^|[^a-z0-9])(?:[a-z0-9]*password|pass(?:wd|phrase)|secret|token|credential|(?:api)?key)s?(?=$|[^a-z0-9])/i.test(parts)
    || /(?:^|[^a-z0-9])(?:pass|pwd)s?$/i.test(parts);
}

// Delimiters inside complete strings do not make an otherwise single-line value ambiguous.
function mayContinue(value: string): boolean {
  if (!value || /^[|>][1-9+-]*(?:\s|$)|\\\s*$/.test(value)) return true;
  const closing: string[] = [];
  for (const [token] of value.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<<|["'`(){}\[\]]/g)) {
    if (token === '<<' || token === '"' || token === "'" || token === '`') return true;
    const opening = ['(', '{', '['].indexOf(token);
    if (opening !== -1) closing.push([')', '}', ']'][opening]);
    else if (token === closing.at(-1)) closing.pop();
  }
  return closing.length > 0;
}

function nextContentLine(lines: readonly string[], from: number): number {
  let next = from + 2;
  while (next < lines.length && /^\s*(?:(?:\/\/|#).*)?$/.test(lines[next])) next += 2;
  return next;
}

/** Mask a bounded continuation, preserving the surrounding text and line breaks. */
function valueLastLine(lines: readonly string[], first: number, value: string, indent?: number): number | undefined {
  let last = first;
  let next = nextContentLine(lines, last);
  const indentation = (index: number) => lines[index]?.match(/^[ \t]*/)?.[0].length ?? 0;
  const listItem = (index: number) => /^\s*-\s/.test(lines[index] ?? '');
  if (indent !== undefined && indentation(next) >= indent && listItem(next) && /^(?:#.*)?$/.test(value)) {
    // A YAML list can start at the key's indentation. The next peer key ends it.
    while (next < lines.length && (indentation(next) > indent || indentation(next) === indent && listItem(next))) {
      last = next;
      next = nextContentLine(lines, last);
    }
    return last;
  }
  if (indent !== undefined && indentation(next) > indent) return undefined;
  if (mayContinue(value)) return undefined;
  for (;;) {
    const following = lines[next]?.trim() ?? '';
    if (endsWithConnector.test(value) || startsWithConnector.test(following)) return undefined;
    if (!endsWithComma.test(value) || next >= lines.length || startsFieldOrClose.test(following)) return last;
    // A comma can continue a literal. Anything less certain can be another statement.
    if (!quotedContinuation.test(following)) return undefined;
    last = next;
    value = following;
    next = nextContentLine(lines, last);
  }
}

function screenFileText(text: string): string | undefined {
  if (text.includes('\0') || privateKeyBlock.test(text)) return undefined;
  const lines = text.split(/(\r\n|\n|\r)/);
  const screenedLines = [...lines];
  const hasSecretName = (line = '') => {
    const field = namedField.exec(line);
    const literal = field && literalFieldName.exec(line.slice(field.index + field[0].length));
    return !!literal && namesSecret(literal[1] ?? literal[2] ?? literal[3]);
  };
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    let masked: string | undefined;
    let last = i;
    for (const match of line.matchAll(fileField)) {
      const [prefix, doubleQuoted, singleQuoted, assignment, directive, element] = match;
      const name = doubleQuoted ?? singleQuoted ?? assignment ?? directive ?? element;
      if (!namesSecret(name) && !(name.toLowerCase() === 'value' && (hasSecretName(line)
          || !namedField.test(line) && (hasSecretName(lines[i - 2]) || hasSecretName(lines[i + 2]))))) continue;
      const end = match.index + prefix.length;
      const value = line.slice(end).trim();
      if (element && !value.includes(`</${element}>`) && !value.endsWith('/>')) return undefined;
      const indent = prefix.trimEnd().endsWith(':') && /^[ \t]*(?:- +)?$/.test(line.slice(0, match.index)) ? match.index : undefined;
      const endLine = valueLastLine(lines, i, value, indent);
      if (endLine === undefined) return undefined;
      last = Math.max(last, endLine);
      // Use the existing redaction marker and assignment spelling so the final screen recognizes it.
      masked ??= line.slice(0, end).replace(/[ \t]*([:=])[ \t]*$/, '$1') + '[redacted]';
    }
    screenedLines[i] = masked ?? line;
    for (; i < last; i += 2) screenedLines[i + 2] = '[redacted]';
  }
  const screened = screenedLines.join('');
  return hasReviewSecret(screened) ? undefined : screened;
}

export async function withoutLinks(file: string): Promise<boolean> {
  for (let entry = file; ; entry = path.dirname(entry)) {
    if ((await fs.lstat(entry)).isSymbolicLink()) return false;
    if (entry === path.dirname(entry)) return true;
  }
}

const fileIdentity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

const birthTime = (stat: BigIntStats) => stat.birthtimeMs > 0n ? Number(stat.birthtimeMs) : 'unknown' as const;

// One map per look. A later look starts at the filesystem again.
function fileLook() {
  const entries = new Map<string, BigIntStats | undefined>();
  const observe = async (file: string): Promise<BigIntStats | undefined> => {
    if (reachesAnotherComputer(file)) return undefined;
    if (entries.has(file)) return entries.get(file);
    const stat = await fs.lstat(file, { bigint: true }).catch(() => undefined);
    const parent = path.dirname(file);
    const checked = (stat?.isFile() || stat?.isDirectory())
      && (parent === file || (await observe(parent))?.isDirectory()) ? stat : undefined;
    entries.set(file, checked);
    return checked;
  };
  return observe;
}

async function isLiteralPath(file: string, real: string) {
  // Physical resolution detects a redirect after the ancestor look. Verify alternate spellings
  // (such as a Windows short name) with the full walk before treating them as literal paths.
  return real === file || await withoutLinks(file);
}

async function currentRealPath(file: string) {
  const real = await fs.realpath(file);
  return await isLiteralPath(file, real) ? real : undefined;
}

/** What a delete removes: the real path, how many files, and when they were made and last changed. */
async function describeDeleteTarget(file: string, stat: BigIntStats, deadline: number, changes: boolean, knownReal?: string) {
  const folder = stat.isDirectory();
  const observed = knownReal ? { real: knownReal, tree: undefined }
    : await readDeleteObservation(file, deadline, folder && !changes, isLiteralPath);
  if (!observed) return undefined;
  const { real, tree } = observed;
  return { tree: tree?.identity, facts: { path: real, delete: folder ? 'folder' as const : 'file' as const, createdAt: birthTime(stat),
    fileCount: changes ? 'unknown' as const : folder ? tree?.paths.length ?? 'unknown' as const : 1,
    changedAt: changes ? 'unknown' as const : folder ? tree?.changedAt ?? 'unknown' as const : Number(stat.mtimeMs),
    ...('containsGit' in observed && observed.containsGit ? { containsGit: true as const } : {}) } };
}

async function readLiteralFile(file: string, named: BigIntStats, remaining: number) {
  try {
    const name = path.basename(file);
    if (sensitiveFile(name)) return undefined;
    if (!named.isFile() || named.nlink !== 1n || named.size > BigInt(remaining)) return undefined;
    const real = await currentRealPath(file);
    if (!real) return undefined;
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await handle.stat({ bigint: true });
      const held = fileIdentity(named);
      if (!before.isFile() || before.nlink !== 1n || fileIdentity(before) !== held) return undefined;
      const bytes = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await handle.read(bytes, length, bytes.length - length, length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length !== Number(before.size) || fileIdentity(await handle.stat({ bigint: true })) !== held
          || await currentRealPath(file) !== real || fileIdentity(await fs.lstat(file, { bigint: true })) !== held) return undefined;
      const content = bytes.subarray(0, length);
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(content);
      const text = screenFileText(decoded);
      if (text === undefined) return undefined;
      return { text, content, real, partsHidden: text !== decoded };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

type HeldFile = { path: string; content?: Buffer; identity: string; tree?: string };

async function filesStillCurrent(held: readonly HeldFile[]): Promise<boolean> {
  const observe = fileLook();
  let deadline: number | undefined;
  for (const { path: file, content, identity, tree } of held) {
    const observed = await observe(file);
    if (!observed || fileIdentity(observed) !== identity) return false;
    if (content) {
      const latest = await readLiteralFile(file, observed, content.length);
      if (!latest?.content.equals(content)) return false;
    } else if (tree) {
      if ((await readDeleteObservation(file, deadline ??= Date.now() + 1000, true, isLiteralPath))?.tree?.identity !== tree) return false;
    } else if (!await currentRealPath(file).catch(() => undefined)) return false;
  }
  return true;
}

/** Resolve literal words and settings from this command only. Never read the shell environment. */
export function observedWord(raw: string, variables: ReadonlyMap<string, string>, powershell: boolean): string | undefined {
  let value = '';
  const parts = raw.matchAll(/'(?:''|[^'\r\n])*'|"(?:[\\\x60][^\r\n]|[^"\\\x60\r\n])*"|[^'"\s]+/g);
  let offset = 0;
  for (const [part] of parts) {
    const quoted = part[0] === '"';
    offset += part.length;
    if (part.startsWith("'")) {
      value += powershell ? part.slice(1, -1).replace(/''/g, "'") : part.slice(1, -1).replace(/'/g, '');
      continue;
    }
    const span = quoted ? part.slice(1, -1) : part;
    const needsExpansion = !quoted && (/[*?\[\]~]/.test(span) || powershell && span.includes(','));
    const needsEscapeDecoding = powershell ? span.includes('`') : /[\x60\\]/.test(span);
    if (needsEscapeDecoding || needsExpansion) return undefined;
    let available = commandReviewFileTextBudget - value.length;
    let missing = false;
    const expanded = span.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)(?![\w:]))?/g, (_, braced, bare) => {
      const name = braced ?? bare ?? '';
      const text = variables.get(powershell ? name.toLowerCase() : name);
      if (missing || text === undefined || (available -= text.length) < 0
          || !quoted && !powershell && /[\s*?\[\]]/.test(text)) { missing = true; return ''; }
      return text;
    });
    if (missing) return undefined;
    value += expanded;
  }
  return offset === raw.length && Buffer.byteLength(value) <= commandReviewFileTextBudget ? value : undefined;
}

async function fileCandidates(inspection: QuotedWriteInspection, shell: CommandShellIdentity, cwd: string, projectRoots: readonly string[],
  observe: ReturnType<typeof fileLook>, deleteIndexes?: ReadonlySet<number>) {
  if (shell.grammar !== 'posix' && shell.grammar !== 'powershell') {
    const flat = literalCommandSegments(inspection.command, shell)?.flatMap(([, ...args]) => args);
    return flat && { paths: flat.filter(word => word && !word.startsWith('-') && !hasReviewSecret(word) && !reachesAnotherComputer(word))
      .map(word => path.resolve(cwd, word)), omitted: false, unknownWrite: false, written: undefined };
  }
  const scanned = commandFileSegments(inspection, shell, commandReviewFileTextBudget);
  const powershell = shell.grammar === 'powershell';
  const variables = new Map<string, string>();
  const written = new Map<string | undefined, number>();
  const paths = new Set<string>();
  let directory: string | undefined = cwd;
  let omitted = scanned.omitted;
  let chainOnlySettings = true;
  const changes = new Map<string, boolean>();
  const changed = (name: string) => changes.set(name, changes.get(name) || !chainOnlySettings);
  const nameOf = (word: string) => powershell ? word.toLowerCase() : word;
  const resolve = (word: string | undefined): string | undefined => {
    if (!word || word.startsWith('-') || hasReviewSecret(word) || reachesAnotherComputer(word)) return undefined;
    return path.isAbsolute(word) ? path.resolve(word) : directory && path.resolve(directory, word);
  };
  for (const [index, segment] of scanned.segments.entries()) {
    const { words, end, redirects } = segment;
    const previous = scanned.segments[index - 1]?.end;
    const [head = '', ...operands] = words;
    const verbs = words.map(word => nameOf(word.replace(/['"\\]/g, '')));
    if (/^(?:exit|return|exec|readonly)$/.test(verbs[0]) || verbs.some(word => /^CDPATH[+=]/.test(word))) {
      omitted = true;
      break;
    }
    const copy = /(?:^|[\\/])cp$/i.test(verbs[0]) || powershell && /^(?:copy|cpi|copy-item)$/i.test(verbs[0]);
    const writeVerb = copy || /(?:^|[\\/])(?:tee|tee-object|set-content|out-file|add-content|sc|mv|ln|move-item)$/i.test(verbs[0])
      || powershell && /^(?:move|mi)$/.test(verbs[0])
      || verbs[0] === 'sed' && operands.some(word => /^-i|^--in-place/.test(word));
    const outputs = writeVerb ? operands.map(word => powershell ? word.replace(/^-(?:file|literal)?path:/i, '') : word)
      .filter(word => !word.startsWith('-')) : [];
    if (copy && outputs.length === operands.length && !operands.some(word => /^['"]-/.test(word))) outputs.splice(0, outputs.length - 1);
    if (verbs[0] === 'install') outputs.push('');
    const inputs: string[] = [];
    for (const { operator, word } of redirects) {
      if (operator.endsWith('<')) inputs.push(word);
      else if (!(operator.endsWith('>&') && /^(?:\d+|-)$/.test(word))) outputs.push(word);
    }
    for (const raw of outputs) {
      if (powershell && /^\$null$/i.test(raw)) continue;
      const word = observedWord(raw, variables, powershell);
      if (deleteIndexes && !powershell && word === '/dev/null') continue;
      const file = resolve(deleteIndexes && word ? provenWrittenPath(word, shell, shell.grammar) : word);
      const key = file && pathComparisonKey(file);
      if (!written.has(key)) written.set(key, index);
      omitted = true;
    }
    const assignment = words.length === 1 && (powershell ? /^\$([A-Za-z_]\w*)=(.*)$/ : /^([A-Za-z_]\w*)=(.*)$/).exec(words[0]);
    const changesDirectory = verbs.some(word => /^(?:cd|pushd|popd|chdir|set-location|push-location|pop-location|sl|[a-z]:)$/i.test(word));
    const uncertainSetting = previous === '|' || end === '|' || previous === '||';
    if (assignment) {
      const name = nameOf(assignment[1]);
      const value = uncertainSetting ? undefined : observedWord(assignment[2], variables, powershell);
      changed(name);
      if (value === undefined) { variables.delete(name); omitted = true; }
      else variables.set(name, value);
    } else if (changesDirectory) {
      changed('');
      const target = nameOf(head) === 'cd' && operands.length === 1 ? observedWord(operands[0], variables, powershell) : undefined;
      const next = uncertainSetting ? undefined : resolve(target);
      directory = next && projectRoots.some(root => isPathInsideOrEqual(root, next)) && (await observe(next))?.isDirectory() ? next : undefined;
      if (!directory) omitted = true;
    } else {
      for (const word of verbs) {
        const name = /^(?:\[[\w.]+\])?\$?(?:\w+:)?([A-Za-z_]\w*)(?:[+=,]|$)/.exec(word)?.[1];
        if (name && variables.delete(name)) omitted = true;
      }
      chainOnlySettings = false;
      const unknownCwd = verbs[0] === 'env' && operands.some(word => /^-C|^--chdir/.test(word));
      if (unknownCwd) omitted = true;
      if (/[\\/]/.test(head)) operands.unshift(head);
      if (!writeVerb && !unknownCwd) for (const raw of [...(deleteIndexes?.has(index) ? [] : operands), ...inputs]) {
        if (raw.startsWith('-')) continue;
        const file = resolve(observedWord(raw, variables, powershell));
        if (file) paths.add(file);
        else omitted = true;
      }
    }
    if (end !== '&&' && end !== '|') {
      const isolated = end === '&' || end === '||';
      for (const [name, conditional] of changes) if (conditional || isolated) {
        if (name) variables.delete(name);
        else directory = undefined;
        omitted = true;
      }
      changes.clear();
      chainOnlySettings = end !== '||';
    }
  }
  const shortestWrite = Math.min(...[...written.keys()].map(file => file?.length ?? Infinity));
  const unchanged = (file: string) => {
    for (let entry = pathComparisonKey(file); entry.length >= shortestWrite; entry = path.dirname(entry)) {
      if (written.has(entry)) return false;
      if (path.dirname(entry) === entry) break;
    }
    return true;
  };
  const unknownWrite = written.has(undefined);
  return { paths: [...paths].filter(unchanged), omitted, unknownWrite, written };
}

function canReadSource(file: string, projectRoots: readonly string[], readRoots: readonly string[]): boolean {
  return !reachesAnotherComputer(file) && projectRoots.some(root => isPathStrictlyInside(root, file))
    && readRoots.some(root => isPathStrictlyInside(root, file));
}

/** Literal operands only. Reading here does not grant permission or bind the launcher to these bytes. */
export async function prepareCommandReviewFiles(command: string, cwd: string | undefined,
  shell: CommandShellIdentity | undefined, projectRoots: readonly string[], readRoots: readonly string[], current: () => boolean,
  inspected: QuotedWriteInspection = inspectQuotedWrites(command, shell)) {
  const parsed = cwd && path.isAbsolute(cwd) && shell && readDeleteTargets(inspected.command, cwd, shell,
    directory => !reachesAnotherComputer(directory), inspected);
  const observe = fileLook();
  const candidates = cwd && path.isAbsolute(cwd) && shell ? await fileCandidates(inspected, shell, cwd, projectRoots,
    observe, parsed ? new Set(parsed.targets.map(({ index }) => index)) : undefined) : undefined;
  if (!candidates && !inspected.writes.length) return { facts: 'unknown' as const };
  const facts: { path: string; text?: string; status: 'read' | 'read, parts hidden' | 'not read'; createdAt: number | 'unknown';
    delete?: 'file' | 'folder'; fileCount?: number | 'unknown'; changedAt?: number | 'unknown' }[] = [];
  const held: HeldFile[] = [];
  let remaining = commandReviewFileTextBudget;
  const proposedWrites = inspected.writes.map(({ target, append, text }) => {
    const label = { target, operation: append ? 'append' as const : 'replace' as const };
    const size = Buffer.byteLength(text);
    const name = target.replace(/['"]/g, '').split(/[\\/]/).at(-1)!;
    const screened = current() && size <= remaining && !sensitiveFile(name) ? screenFileText(text) : undefined;
    if (screened === undefined) return { ...label, status: 'not read' as const };
    remaining -= size;
    return { ...label, status: screened === text ? 'read' as const : 'read, parts hidden' as const, text: screened };
  });
  let omitted = (candidates?.omitted ?? !inspected.onlyWrites)
    || (parsed ? parsed.unreadDelete || parsed.programBeforeDelete || parsed.targets.some(group => group.paths.length !== group.selections.length)
      : commandMayDelete(inspected.command));
  const deleteWarnings: { path: string; warning: string }[] = [];
  let folderDeadline: number | undefined;
  const deletes = new Map<string, { file: string; index: number }>();
  if (parsed) for (const { cwd: directory, paths, index, possible } of parsed.targets) {
    if (directory !== cwd && !(await observe(directory))?.isDirectory()) { omitted = true; continue; }
    for (const file of paths) {
      if (possible) deleteWarnings.push({ path: file, warning: 'One possible target. It depends on whether an earlier directory change runs.' });
      if (reachesAnotherComputer(file)) {
        deleteWarnings.push({ path: file, warning: 'This target is on another computer and was not read.' });
        omitted = true;
        continue;
      }
      const real = physicalPath(file);
      if (!projectRoots.some(root => isPathInsideOrEqual(root, file))) deleteWarnings.push({ path: file, warning: 'Outside the project.' });
      else if (!projectRoots.some(root => isPathInsideOrEqual(physicalPath(root), real))) deleteWarnings.push({ path: file,
        warning: `A link leads this target outside the project, to ${real}.` });
      else if (!projectRoots.some(root => isPathStrictlyInside(root, file))) deleteWarnings.push({ path: file,
        warning: 'The target is the project root.' + (await fs.lstat(path.join(file, '.git')).then(() => ' It holds .git.', () => ''))
          + (projectRoots.some(root => isPathInsideOrEqual(root, directory)) ? '' : ' The delete runs from outside the project.') });
      deletes.set(pathComparisonKey(file), { file, index });
    }
  }
  for (const file of new Map([...(candidates?.paths ?? []).map(file => [pathComparisonKey(file), file] as const),
    ...[...deletes].map(([key, { file }]) => [key, file] as const)]).values()) {
    if (!current()) break;
    if (!canReadSource(file, projectRoots, readRoots)) {
      omitted = true;
      continue;
    }
    const key = pathComparisonKey(file);
    const deletion = deletes.get(key);
    const changes = !!deletion && [...candidates?.written ?? []].some(([target, index]) => index <= deletion.index
      && (!target || isPathInsideOrEqual(key, target) || isPathInsideOrEqual(target, key)));
    const observed = await observe(file);
    if (!observed) { omitted = true; continue; }
    const result = changes ? undefined : await readLiteralFile(file, observed, remaining);
    const target = deletion ? await describeDeleteTarget(file, observed,
      observed.isDirectory() ? folderDeadline ??= Date.now() + 1000 : Date.now() + 1000, changes, result?.real) : undefined;
    const identity = fileIdentity(observed);
    const createdAt = birthTime(observed);
    if (!result) {
      if (target || !observed.isDirectory()) facts.push({ path: file, status: 'not read', createdAt, ...target?.facts });
      else omitted = true;
      held.push({ path: file, identity, tree: target?.tree });
      continue;
    }
    remaining -= result.content.length;
    facts.push({ path: file, text: result.text, status: result.partsHidden ? 'read, parts hidden' : 'read', createdAt, ...target?.facts });
    held.push({ path: file, content: result.content, identity });
  }
  return {
    facts: { files: facts, ...(omitted ? { otherCandidates: 'not read' } : {}), ...(proposedWrites.length ? { proposedWrites } : {}),
      ...(deleteWarnings.length ? { deleteWarnings } : {}),
      ...((candidates?.unknownWrite || parsed && parsed.programBeforeDelete) && facts.length ? { fileWarning: 'The command may change these files before it uses them.' } : {}) },
    current: held.length ? () => filesStillCurrent(held) : undefined,
  };
}

function sensitiveFile(name: string): boolean {
  return isSensitiveDeleteName(name) || /^\.(?:npmrc|netrc)$/i.test(name) || namesSecret(name);
}

import { posix as posixPath } from 'node:path';
import type { CommandShellIdentity } from './CommandShell';
import { isPowerShellSingleHereEnd } from './powerShellInput';

/**
 * Prepare a simple Bash command list for text-based recognition. Blank only the bodies of complete,
 * quoted heredocs that cat writes to literal paths accepted by the caller. The shell still receives
 * the original command. This does not decide permission or interpret arbitrary shell code.
 */
export function maskQuotedCatWrites(command: string, acceptsPath: (file: string) => boolean): string {
  const { writes, complete } = scanWrites(command, { grammar: 'posix' });
  const files = writes.map(write => write.target.replace(/^(['"])(.*)\1$/, '$2'));
  if (!complete || files.some(file => !/^(?:[A-Za-z]:)?[\w ./-]+$/.test(file) || !acceptsPath(file))) return command;
  const ranges = writes.flatMap(write => [[write.opener, write.headerEnd], [write.start, write.after]])
    .sort(([a], [b]) => a - b);
  let offset = 0;
  const code = ranges.map(([start, end]) => {
    const part = command.slice(offset, start);
    offset = end;
    return part;
  });
  let executable = [...code, command.slice(offset)].join('\n').replace(/['"]/g, '');
  const referenced = new Set<number>();
  let changed: boolean;
  // A later reference can execute a document, which may in turn reference another document.
  do {
    changed = false;
    for (const [index, { text }] of writes.entries()) {
      if (referenced.has(index)) continue;
      const basename = files[index].split('/').at(-1)!;
      if (!new RegExp(basename.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&'), 'i').test(executable)) continue;
      referenced.add(index);
      executable += '\n' + text.replace(/['"]/g, '');
      changed = true;
    }
  } while (changed);
  offset = 0;
  const kept = writes.flatMap(({ start, after }, index) => {
    if (referenced.has(index)) return [];
    const part = command.slice(offset, start);
    offset = after;
    return [part];
  });
  return kept.join('') + command.slice(offset);
}
interface QuotedWriteText {
  target: string;
  append: boolean;
  text: string;
  opener: number;
  headerEnd: number;
  start: number;
  end: number;
  after: number;
}

export interface QuotedWriteInspection {
  command: string;
  writes: readonly QuotedWriteText[];
  onlyWrites: boolean;
  source?: string;
}

const posixSingle = /'[^'\r\n]*'/.source;
const powerShellSingle = /'(?:''|[^'\r\n])*'/.source;
// A bounded command substitution inside a complete double quote cannot consume a heredoc.
const substitution = String.raw`\$\((?:[^()"'\x60\\$#<\r\n]|'[^'\r\n]*'|"(?:\\[^\r\n]|[^"\\\x60$\r\n])*"|\$(?![({]))*\)`;
const doubleQuote = String.raw`"(?:\\[^\r\n]|[^"\\\x60$\r\n]|\$(?![({])|` + substitution + String.raw`|\$\{[a-zA-Z_]\w*\})*"`;
const targetWord = String.raw`(?:[\w./:@+~-]|\$(?!['"({])|\$\{[a-zA-Z_]\w*\}|` + doubleQuote + '|' + posixSingle + ')+';
const redirect = String.raw`(?<op>>{1,2})[ \t]*(?<target>` + targetWord + ')';
const delimiter = String.raw`<<(?<tabs>-)?[ \t]*(?<q>[\x27"])(?<mark>[\w.-]+)\k<q>`;
const posixHeaders = [redirect + '[ \\t]*' + delimiter, delimiter + '[ \\t]*' + redirect]
  .map(form => new RegExp('cat[ \\t]*' + form + '[ \\t]*(?=[;\\n]|&&|\\|\\|)', 'y'));
const psOpen = /@'[ \t]*\r?\n/y;
const powerShellDouble = /"(?:\x60[^\r\n]|[^\x60"$\r\n]|\$(?![({]))*"/.source;
const psTarget = String.raw`(?:[\w./:\\@+~-]|\$(?!['"({])|\$\{[a-zA-Z_]\w*\}|` + powerShellDouble + '|' + powerShellSingle + ')+';
const psClose = new RegExp('.@[ \\t]+(?<op>>{1,2})[ \\t]*(?<target>' + psTarget + ')[ \\t]*(?=;|\\r?\\n|$)', 'y');
const separator = /&&|\|\||[;|&]|\r?\n/y;
const shellRedirect = /(?:\d*(?:>>|>\||>|<)(?![<>])&?|&>>?)/y;
const unknownControl = /^(?:case|esac|function|alias|eval|source|\.|select|coproc|time|filter|class|enum|workflow|configuration|data|--%)$/i;

export function literalWriteDirectory(prefix: string, shell?: Pick<CommandShellIdentity, 'grammar'>): string | undefined {
  const change = shell?.grammar === 'posix' && /^[ \t]*cd[ \t]+(?:'([^'\r\n]+)'|"([\w .:/\\-]+)"|([\w.:/\\-]+))[ \t]*(?:&&|;|\r?\n)[ \t]*$/.exec(prefix);
  return change ? change[1] ?? change[2] ?? change[3] : undefined;
}

export function isLiteralOutputVerb(word: string, grammar?: CommandShellIdentity['grammar']): boolean {
  return grammar === 'posix' ? word === 'echo' : /^(?:echo|Write-Output)$/i.test(word);
}

function specialTarget(target: string): boolean {
  const name = target.replace(/['"]/g, '');
  return /^\/(?:dev|proc)(?:\/|$)/.test(posixPath.normalize(name)) || /^\\\\/.test(name);
}

/** Review the exact outer command with only proven file bytes replaced. Offsets refer to the original. */
export function inspectQuotedWrites(command: string, shell?: Pick<CommandShellIdentity, 'grammar'>): QuotedWriteInspection {
  const { writes, onlyWrites } = scanWrites(command, shell);
  let start = 0;
  const chunks = writes.map(write => {
    const chunk = command.slice(start, write.start) + 'text written to ' + write.target + '\n';
    start = write.end;
    return chunk;
  });
  return { command: chunks.join('') + command.slice(start), writes, onlyWrites, ...(writes.length ? { source: command } : {}) };
}

/** Split the source for file observations only. Proven literal write bodies have no operands. */
export function commandFileSegments(inspection: QuotedWriteInspection, shell: Pick<CommandShellIdentity, 'grammar'>,
  limit: number) {
  const posix = shell.grammar === 'posix';
  const shards = [posix ? posixSingle : powerShellSingle, posix ? doubleQuote : powerShellDouble,
    substitution, String.raw`\$\{[A-Za-z_]\w*\}`, String.raw`\$(?![('"{])`,
    posix ? String.raw`\\[^\r\n]|[^\\\s$;&|<>(){}\x27\x22\x60]+`
      : String.raw`\x60[^\r\n]|[^\s$;&|<>(){}\x27\x22\x60]+`];
  const fragment = new RegExp(shards.join('|'), 'y');
  const source = inspection.source ?? inspection.command;
  const headers = new Map(inspection.writes.map(write => [write.opener, write]));
  const bodies = new Map(inspection.writes.map(write => [write.start, write.after]));
  const segments: { words: string[]; end: string; redirects: { operator: string; word: string }[] }[] = [];
  let words: string[] = [];
  let redirects: { operator: string; word: string }[] = [];
  let redirected = '';
  let offset = 0;
  let bound = limit;
  const finish = (end: string) => {
    if (words.length || redirects.length || end === '&') segments.push({ words, end, redirects });
    words = [];
    redirects = [];
  };
  const scanned = () => ({ segments, omitted: offset < source.length || !!redirected });
  while (offset < source.length && segments.length < 32 && words.length < 256) {
    const after = bodies.get(offset);
    const header = headers.get(offset);
    if (header) {
      redirects.push({ operator: header.append ? '>>' : '>', word: header.target });
      const next = posix ? header.headerEnd : header.after;
      bound += next - offset;
      offset = next;
      continue;
    }
    if (after !== undefined && after > offset) {
      bound += after - offset;
      offset = after;
      continue;
    }
    if (offset > bound) break;
    const ch = source[offset];
    if (ch === ' ' || ch === '\t') { offset++; continue; }
    if (ch === '#') {
      const newline = source.indexOf('\n', offset);
      offset = newline === -1 ? source.length : newline;
      continue;
    }
    if (source.startsWith('<<', offset) || /^@[\x27\x22]/.test(source.slice(offset, offset + 2))) break;
    shellRedirect.lastIndex = offset;
    const redirect = shellRedirect.exec(source)?.[0];
    if (redirect) {
      if (redirected) break;
      redirected = redirect;
      offset = shellRedirect.lastIndex;
      continue;
    }
    separator.lastIndex = offset;
    const boundary = separator.exec(source)?.[0];
    if (boundary) {
      if (redirected) break;
      finish(boundary);
      offset = separator.lastIndex;
      if (posix && boundary === '|' && source[offset] === '&') offset++;
      continue;
    }
    fragment.lastIndex = offset;
    while (fragment.lastIndex <= bound) {
      const next = fragment.lastIndex;
      if (!fragment.test(source)) { fragment.lastIndex = next; break; }
    }
    const end = fragment.lastIndex;
    if (end === offset || end > bound || /[\x27\x22\x60$]/.test(source[end] ?? '')) break;
    const word = source.slice(offset, end);
    if (!redirected && !words.length && (unknownControl.test(word) || /^(?:if|for|while|until|then|do|else|elif|fi|done)$/.test(word))) break;
    if (redirected) redirects.push({ operator: redirected, word });
    else words.push(word);
    redirected = '';
    offset = end;
  }
  finish('');
  return scanned();
}

type PendingWrite = Pick<QuotedWriteText, 'target' | 'append' | 'opener' | 'headerEnd'> & { marker: string; tabs: boolean };

function scanWrites(command: string, shell?: Pick<CommandShellIdentity, 'grammar'>) {
  const writes: QuotedWriteText[] = [];
  const incomplete = { writes, onlyWrites: false, complete: false };
  const posix = shell?.grammar === 'posix';
  if (posix ? !command.includes('<<') || command.includes('\r')
    : shell?.grammar !== 'powershell' || !command.includes("@'")) return incomplete;
  if (!posix && /\r(?!\n)/.test(command)) return incomplete;

  const double = posix ? doubleQuote : powerShellDouble;
  const plain = /[\p{L}\p{N}_./:@+=,%~*?!-]+(?:#[\p{L}\p{N}_./:@+=,%~*?!#-]*)?/u.source;
  const variable = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*|\d|[?@#*]|\$(?![("'{}]))/.source;
  const word = new RegExp('(?:' + [posix ? posixSingle : powerShellSingle, double, variable, plain].join('|') + ')+', 'uy');
  let offset = 0;
  let onlyWrites = true;
  let segment = 0;
  let atStart = true;
  let firstWord: string | undefined;
  let piped = false;
  let awaitingOperand = false;
  const blocks: string[] = [];
  const pending: PendingWrite[] = [];

  function finishSegment(end: number) {
    if (firstWord && !isLiteralOutputVerb(firstWord, shell?.grammar)
        && !(segment === 0 && literalWriteDirectory(command.slice(0, end), shell))) onlyWrites = false;
    atStart = true;
    firstWord = undefined;
    segment = end;
  }

  while (offset < command.length) {
    const character = command[offset];
    if (character === ' ' || character === '\t') { offset++; continue; }
    const opener = offset;
    if (atStart && !piped && !blocks.length && !awaitingOperand) {
      psOpen.lastIndex = offset;
      const header = posix ? posixHeaders.map(pattern => {
        pattern.lastIndex = offset;
        return pattern.exec(command);
      }).find(Boolean) : psOpen.exec(command);
      if (header?.groups) {
        const { target, op, mark, tabs } = header.groups;
        if (specialTarget(target)) return incomplete;
        offset += header[0].length;
        pending.push({ target, append: op === '>>', opener, headerEnd: offset, marker: mark, tabs: !!tabs });
        atStart = false;
        continue;
      }
      if (header) {
        const start = psOpen.lastIndex;
        let end = start;
        while (!isPowerShellSingleHereEnd(command.slice(end, end + 2))) {
          const next = command.indexOf('\n', end);
          if (next === -1) return incomplete;
          const line = command.slice(end, next);
          if (isPowerShellSingleHereEnd(line.trimStart())) return incomplete;
          end = next + 1;
        }
        psClose.lastIndex = end;
        const close = psClose.exec(command);
        if (!close?.groups || specialTarget(close.groups.target)) return incomplete;
        offset = psClose.lastIndex;
        writes.push({ target: close.groups.target, append: close.groups.op === '>>', opener, headerEnd: start,
          start, end, after: offset, text: command.slice(start, end).replace(/\r?\n$/, '') });
        atStart = false;
        continue;
      }
    }
    if (character === '#') {
      if (offset && !/[ \t\n]/.test(command[offset - 1])) return incomplete;
      const newline = command.indexOf('\n', offset);
      if (newline < 0) break;
      offset = newline;
      continue;
    }

    separator.lastIndex = offset;
    const boundary = separator.exec(command)?.[0];
    if (boundary) {
      const newline = boundary.endsWith('\n');
      if (awaitingOperand || piped && atStart && !newline) return incomplete;
      if (boundary === '|') onlyWrites = false;
      piped = boundary === '|' || piped && atStart && newline;
      offset = separator.lastIndex;
      finishSegment(offset);
      if (!newline || !pending.length) continue;

      const complete: QuotedWriteText[] = [];
      for (const { marker, tabs, ...write } of pending) {
        const start = offset;
        for (;;) {
          const next = command.indexOf('\n', offset);
          const line = command.slice(offset, next === -1 ? undefined : next);
          if ((tabs ? line.replace(/^\t+/, '') : line) === marker) {
            const text = command.slice(start, offset);
            const after = next < 0 ? command.length : next;
            complete.push({ ...write, start, end: offset, after, text: tabs ? text.replace(/(^|\n)\t+/g, '$1') : text });
            offset = next < 0 ? command.length : next + 1;
            break;
          }
          if (next < 0) return incomplete;
          offset = next + 1;
        }
      }
      writes.push(...complete);
      pending.length = 0;
      segment = offset;
      continue;
    }
    shellRedirect.lastIndex = offset;
    // A redirection belongs inside a statement and must have a complete operand.
    if (character !== '<' || command[offset + 1] !== '<') {
      const redirection = shellRedirect.exec(command)?.[0];
      if (redirection) {
        if (awaitingOperand) return incomplete;
        if (!firstWord && !blocks.length) onlyWrites = false;
        awaitingOperand = true;
        atStart = false;
        offset = shellRedirect.lastIndex;
        continue;
      }
    }
    if (character === '(' || character === '{') {
      // A parenthesis after a command word in POSIX could define a function.
      if (awaitingOperand || posix && !atStart) return incomplete;
      onlyWrites = false;
      blocks.push(character === '(' ? ')' : '}');
      atStart = true;
      firstWord = undefined;
      offset++;
      continue;
    }
    if (character === ')' || character === '}') {
      if (awaitingOperand || blocks.pop() !== character || piped && atStart) return incomplete;
      atStart = false;
      firstWord = undefined;
      offset++;
      continue;
    }
    word.lastIndex = offset;
    const token = word.exec(command)?.[0];
    if (!token) return incomplete;
    offset = word.lastIndex;
    if ((atStart || firstWord && /^(?:[A-Za-z_]\w*=|(?:builtin|command)$)/.test(firstWord)) && unknownControl.test(token)
        || token === '--' && command[offset] === '%') return incomplete;
    if (posix && atStart) {
      if (token === 'if' || token === 'while' || token === 'for' || token === 'until') {
        blocks.push(token === 'if' ? 'then' : 'do');
        onlyWrites = false;
        continue;
      }
      if (['then', 'do', 'elif', 'else', 'fi', 'done'].includes(token)) {
        const block = blocks.pop();
        if (token === 'then' && block === 'then') blocks.push('fi');
        else if (token === 'do' && block === 'do') blocks.push('done');
        else if (token === 'elif' && block === 'fi') blocks.push('then');
        else if (token === 'else' && block === 'fi') blocks.push('fi');
        else if (token !== block) return incomplete;
        atStart = token !== 'fi' && token !== 'done';
        continue;
      }
    }
    if (atStart) firstWord = token;
    else if (posix && firstWord === 'echo' && !/^'[^']*'$/.test(token)
        && /\$\(/.test(token.replace(/\\./g, ''))) onlyWrites = false;
    atStart = false;
    awaitingOperand = false;
  }
  if (blocks.length || pending.length || awaitingOperand || piped && atStart) return incomplete;
  finishSegment(offset);
  return { writes, onlyWrites: writes.length > 0 && onlyWrites, complete: true };
}

/**
 * Prepare a simple Bash command list for text-based recognition. Blank only the bodies of complete,
 * quoted heredocs that cat writes to literal paths accepted by the caller. The shell still receives
 * the original command. This does not decide permission or interpret arbitrary shell code.
 */
export function maskQuotedCatWrites(command: string, acceptsPath: (file: string) => boolean): string {
  if (!command.includes('<<')) return command;
  // Avoid guessing where heredoc boundaries fall when the command mixes line endings.
  if (command.includes('\r') && /\r(?!\n)|(?<!\r)\n/.test(command)) return command;
  const lines = command.split(/\r?\n/);
  const writes: { file: string; start: number; end: number }[] = [];
  const code: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const segments = simpleListLine(lines[index]);
    if (!segments) return command;
    for (const segment of segments) {
      if (!segment.includes('<<')) {
        code.push(segment);
        continue;
      }
      const match = CAT_OUTPUT_FIRST.exec(segment) ?? CAT_DELIMITER_FIRST.exec(segment);
      if (!match?.groups) return command;
      const { file: rawFile, marker, tabs } = match.groups;
      const file = rawFile.startsWith("'") || rawFile.startsWith('"') ? rawFile.slice(1, -1) : rawFile;
      if (!acceptsPath(file)) return command;
      const start = index + 1;
      do index++; while (index < lines.length && (tabs ? lines[index].replace(/^\t+/, '') : lines[index]) !== marker);
      if (index === lines.length) return command;
      writes.push({ file, start, end: index });
    }
  }

  // A reference to a written file keeps its body in the scan. The name alone is enough, since a
  // later command may change directory, use an absolute/relative spelling or pass it through a shell.
  let executable = code.join('\n').replace(/['"]/g, '');
  const referenced = new Set<number>();
  let changed: boolean;
  do {
    changed = false;
    for (const [index, { file, start, end }] of writes.entries()) {
      if (referenced.has(index)) continue;
      const basename = file.split('/').at(-1)!;
      const filename = new RegExp(basename.replace(/[.*+?^{}()|[\]\\$]/g, '\\$&'), 'i');
      if (!filename.test(executable)) continue;
      referenced.add(index);
      executable += '\n' + lines.slice(start, end).join('\n').replace(/['"]/g, '');
      changed = true;
    }
  } while (changed);
  for (const [index, { start, end }] of writes.entries()) {
    if (!referenced.has(index)) lines.fill('', start, end + 1);
  }
  return lines.join('\n');
}

const OUTPUT = String.raw`>{1,2}[ \t]*(?<file>(?:[A-Za-z]:)?[\w./-]+|'(?:[A-Za-z]:)?[\w ./-]+'|"(?:[A-Za-z]:)?[\w ./-]+")`;
const DELIMITER = String.raw`<<(?<tabs>-)?[ \t]*(?<quote>['"])(?<marker>[A-Za-z_][\w-]*)\k<quote>`;
const CAT_OUTPUT_FIRST = new RegExp('^[ \\t]*cat[ \\t]+' + OUTPUT + '[ \\t]+' + DELIMITER + '[ \\t]*$');
const CAT_DELIMITER_FIRST = new RegExp('^[ \\t]*cat[ \\t]+' + DELIMITER + '[ \\t]+' + OUTPUT + '[ \\t]*$');

/** Find simple chain separators outside single- or double-quoted words. Leave other syntax for the original scan. */
function simpleListLine(line: string): string[] | undefined {
  const segments: string[] = [];
  let start = 0;
  for (const match of line.matchAll(/'[^']*'|"[^"\\$\x60]*"|&&|\|\||[;'"#|&(){}\\$\x60*?\[\]]/g)) {
    const token = match[0];
    if (token === '&&' || token === '||' || token === ';') {
      segments.push(line.slice(start, match.index));
      start = match.index + token.length;
    } else if (token.length === 1) {
      return undefined;
    }
  }
  segments.push(line.slice(start));
  return segments;
}

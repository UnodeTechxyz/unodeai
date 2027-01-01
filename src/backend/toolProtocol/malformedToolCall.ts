export interface MalformedToolCall {
  name: string;
  markup: string;
  index: number;
}

/**
 * Detect whitespace between `<` and a known tool name. Tool-looking examples in fenced code,
 * inline code, or Markdown quotes remain ordinary quoted text and can never become actions.
 */
export function findMalformedKnownToolCall(
  content: string,
  knownToolNames: ReadonlySet<string>,
): MalformedToolCall | undefined {
  return findMalformedKnownToolCalls(content, knownToolNames)[0];
}

type Fence = '`' | '~' | undefined;

/** All actionable malformed openings in a completed response. */
export function findMalformedKnownToolCalls(
  content: string,
  knownToolNames: ReadonlySet<string>,
): MalformedToolCall[] {
  const found: MalformedToolCall[] = [];
  let fence: Fence;
  let offset = 0;
  for (const line of content.split(/(?<=\n)/)) {
    const scanned = scanMalformedToolLine(line, knownToolNames, fence);
    fence = scanned.fence;
    if (scanned.call) found.push({ ...scanned.call, index: offset + scanned.call.index });
    offset += line.length;
  }
  return found;
}

/** Scan one LF-delimited line, with the fence state at its start. */
export function scanMalformedToolLine(
  line: string,
  knownToolNames: ReadonlySet<string>,
  fence: Fence,
): { fence: Fence; call?: MalformedToolCall } {
  const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1][0] as Fence;
  if (marker) return { fence: fence === marker ? undefined : fence ?? marker };
  // Only spaces, tabs and masked inline code can precede a malformed opening.
  if (fence || !/^[ \t]*[<`]/.test(line)) return { fence };

  const match = /^[ \t]*<\s+([A-Za-z][\w.-]*)\b[^>]*>/.exec(stripInlineCode(line));
  if (!match) return { fence };
  const name = [...knownToolNames].find((tool) => tool.toLowerCase() === match[1].toLowerCase());
  if (!name) return { fence };
  const markup = match[0].trimStart();
  return { fence, call: { name, markup, index: match[0].length - markup.length } };
}

function stripInlineCode(line: string): string {
  let output = '';
  for (let index = 0; index < line.length;) {
    if (line[index] !== '`') {
      output += line[index++];
      continue;
    }
    let ticks = 1;
    while (line[index + ticks] === '`') ticks++;
    const marker = '`'.repeat(ticks);
    const close = line.indexOf(marker, index + ticks);
    if (close < 0) {
      output += ' '.repeat(line.length - index);
      break;
    }
    output += ' '.repeat(close + ticks - index);
    index = close + ticks;
  }
  return output;
}

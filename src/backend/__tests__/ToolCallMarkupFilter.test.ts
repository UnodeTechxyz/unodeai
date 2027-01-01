import { expect, it } from 'vitest';
import { ToolCallMarkupFilter } from '../OpenAICompatBackend';
import { findMalformedKnownToolCalls as scanCompleted } from '../toolProtocol/malformedToolCall';

const names = ['read_file', 'memory_note', 'Mcp.Read'];
const knownNames = new Set(names);
const fixtures = [
  'First line é😃\r\n  < read_file>{"path":"文"}</read_file>\r\nAfter.',
  '~~~ts\n< read_file>example</read_file>\n```\n< memory_note>still fenced</memory_note>\n~~~\n< memory_note>hidden</memory_note>',
  '```js\n< read_file>example</read_file>\n```\n> < read_file>quoted</read_file>\n`< read_file>inline</read_file>`',
  '`mask`\t< Read_File a="x">hide</read_file>\n< tool_unknown>normal\n< Mcp.Read>other</mcp.read>',
  '< read_file>one</read_file>\nrepeat < read_file>two</read_file> and < read_file>three</read_file>',
  '< read_file attr="< memory_note>one</read_file>\n< memory_note>two</memory_note>',
  '<read_file>x</read_file><tool_call>y</tool_call><use_tool name="z">z</use_tool><|tool_call_begin|>q<|tool_call_end|>end',
  'prose < read_file> example\n< read_file>unfinished',
  'tail < mem',
  'before 😃 <\tread_file arg=`code`>masked\n\t<\rread_file>cr</read_file>',
];

function compare(chunks: string[]) {
  const legacy = new LegacyToolCallMarkupFilter(names);
  const current = new ToolCallMarkupFilter(names);
  let raw = '';
  for (const chunk of chunks) {
    raw += chunk;
    expect(current.push(chunk)).toBe(legacy.push(chunk));
    expect(scanCompleted(raw, knownNames)).toEqual(findMalformedKnownToolCalls(raw, knownNames));
  }
  expect(current.finish()).toBe(legacy.finish());
}

it('matches the old visible chunks, tail and actionable candidates at every UTF-16 and UTF-8 cut', () => {
  for (const fixture of fixtures) {
    for (let cut = 0; cut <= fixture.length; cut++) compare([fixture.slice(0, cut), fixture.slice(cut)]);
    const bytes = Buffer.from(fixture);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const decoder = new TextDecoder();
      compare([decoder.decode(bytes.subarray(0, cut), { stream: true }), decoder.decode(bytes.subarray(cut))]);
    }
  }
});

it('matches the old scanner and display for seeded random content and chunk boundaries', () => {
  let state = 0x1011;
  const next = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % limit;
  };
  const tokens = [...fixtures, '\n', '\r', '\t', ' ', '`', '~~~', '<', '>', '😃', '< read_file>', '< READ_FILE attr="x">', '</memory_note>'];
  for (let trial = 0; trial < 240; trial++) {
    const stream = Array.from({ length: 2 + next(14) }, () => tokens[next(tokens.length)]).join('');
    const chunks: string[] = [];
    for (let at = 0; at < stream.length;) {
      const end = at + 1 + next(41);
      chunks.push(stream.slice(at, end));
      at = end;
    }
    compare(chunks);
  }
});

function scannedCharacters(filter: ToolCallMarkupFilter | LegacyToolCallMarkupFilter, size: number): number {
  const line = 'a'.repeat(79) + '\n';
  const input = line.repeat(size / line.length);
  const trimStart = String.prototype.trimStart;
  let scanned = 0;
  String.prototype.trimStart = function () {
    scanned += this.length;
    return trimStart.call(this);
  };
  try {
    for (let at = 0; at < input.length; at += 4) filter.push(input.slice(at, at + 4));
    filter.finish();
  } finally {
    String.prototype.trimStart = trimStart;
  }
  return scanned;
}

it('bounds scanned characters by input size and rejects the old whole-answer scanner', () => {
  const sizes = [4_000, 20_000, 40_000];
  const counts = sizes.map(size => scannedCharacters(new ToolCallMarkupFilter(names), size));
  const passes = (count: number, size: number) => count <= 11 * size;
  expect(counts.every((count, i) => passes(count, sizes[i]))).toBe(true);
  expect(counts).toEqual([counts[0], 5 * counts[0], 10 * counts[0]]);
  expect(passes(scannedCharacters(new LegacyToolCallMarkupFilter(names), sizes[0]), sizes[0])).toBe(false);
});

// Frozen pre-change display filter and malformed-opening scanner for differential tests.
interface MalformedToolCall {
  name: string;
  markup: string;
  index: number;
}

/**
 * Detect whitespace between `<` and a known tool name. Tool-looking examples in fenced code,
 * inline code, or Markdown quotes remain ordinary quoted text and can never become actions.
 */
/** All actionable malformed openings, used by the streaming display filter as the same decision source. */
function findMalformedKnownToolCalls(
  content: string,
  knownToolNames: ReadonlySet<string>,
): MalformedToolCall[] {
  const found: MalformedToolCall[] = [];
  let inFence: '`' | '~' | undefined;
  let offset = 0;
  for (const line of content.split(/(?<=\n)/)) {
    const trimmed = line.trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const kind = fence[1][0] as '`' | '~';
      if (!inFence) inFence = kind;
      else if (inFence === kind) inFence = undefined;
      offset += line.length;
      continue;
    }
    if (inFence || /^\s*>/.test(line)) {
      offset += line.length;
      continue;
    }

    const visible = stripInlineCode(line);
    // A tool call begins its own line. Mentioning `use < memory_note> syntax` is prose, not an action.
    const pattern = /^[ \t]*<\s+([A-Za-z][\w.-]*)\b[^>]*>/g;
    for (let match = pattern.exec(visible); match; match = pattern.exec(visible)) {
      const canonical = [...knownToolNames].find((name) => name.toLowerCase() === match[1].toLowerCase());
      if (canonical) found.push({
        name: canonical,
        markup: match[0].trimStart(),
        index: offset + match.index + match[0].length - match[0].trimStart().length,
      });
    }
    offset += line.length;
  }
  return found;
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

class LegacyToolCallMarkupFilter {
  private readonly markers: Array<{ open: string; close: string }>;
  private readonly toolNames: string[];
  private readonly knownToolNames: ReadonlySet<string>;
  private rawContent = '';
  private pending = '';
  private closeMarker: string | undefined;

  constructor(toolNames: readonly string[]) {
    const names = toolNames.filter(Boolean);
    this.toolNames = names.map((name) => name.toLowerCase());
    this.knownToolNames = new Set(names);
    const flat = names
      .map((name) => ({ open: `<${name.toLowerCase()}`, close: `</${name.toLowerCase()}>` }));
    this.markers = [
      ...flat,
      { open: '<tool_call>', close: '</tool_call>' },
      { open: '<use_tool', close: '</use_tool>' },
      { open: '<|tool_call_begin|>', close: '<|tool_call_end|>' },
    ].sort((a, b) => b.open.length - a.open.length);
  }

  push(delta: string): string {
    this.rawContent += delta;
    this.pending += delta;
    let visible = '';
    for (;;) {
      if (this.closeMarker) {
        const lower = this.pending.toLowerCase();
        const closeAt = lower.indexOf(this.closeMarker);
        if (closeAt >= 0) {
          this.pending = this.pending.slice(closeAt + this.closeMarker.length);
          this.closeMarker = undefined;
          continue;
        }
        const keep = trailingMarkerPrefix(this.pending, this.closeMarker);
        this.pending = this.pending.slice(this.pending.length - keep);
        return visible;
      }

      const lower = this.pending.toLowerCase();
      let match: { index: number; open: string; close: string } | undefined;
      for (const marker of this.markers) {
        const index = lower.indexOf(marker.open);
        if (index >= 0 && (!match || index < match.index || (index === match.index && marker.open.length > match.open.length))) {
          match = { index, ...marker };
        }
      }
      const malformed = findMalformedKnownToolCalls(this.rawContent, this.knownToolNames)
        .map((candidate) => ({ candidate, index: this.pending.lastIndexOf(candidate.markup) }))
        .filter(({ index }) => index >= 0)
        .sort((a, b) => a.index - b.index)[0];
      if (malformed && (!match || malformed.index < match.index)) {
        const name = malformed.candidate.name.toLowerCase();
        match = { index: malformed.index, open: malformed.candidate.markup, close: `</${name}>` };
      }
      if (match) {
        visible += this.pending.slice(0, match.index);
        this.pending = this.pending.slice(match.index + match.open.length);
        this.closeMarker = match.close;
        continue;
      }

      const markerKeep = this.markers.reduce(
        (largest, marker) => Math.max(largest, trailingMarkerPrefix(this.pending, marker.open)),
        0,
      );
      const keep = Math.max(markerKeep, trailingMalformedToolPrefix(this.pending, this.toolNames));
      visible += this.pending.slice(0, this.pending.length - keep);
      this.pending = this.pending.slice(this.pending.length - keep);
      return visible;
    }
  }

  finish(): string {
    if (this.closeMarker) {
      this.pending = '';
      this.closeMarker = undefined;
      return '';
    }
    const visible = this.pending;
    this.pending = '';
    return visible;
  }
}

function trailingMalformedToolPrefix(value: string, toolNames: readonly string[]): number {
  const at = value.lastIndexOf('<');
  if (at < 0) return 0;
  const candidate = value.slice(at).toLowerCase();
  const match = candidate.match(/^<\s+([a-z][\w.-]*)?$/);
  if (!match) return 0;
  const partial = match[1] ?? '';
  return toolNames.some((name) => name.startsWith(partial)) ? candidate.length : 0;
}

function trailingMarkerPrefix(value: string, marker: string): number {
  const lower = value.toLowerCase();
  for (let length = Math.min(marker.length - 1, lower.length); length > 0; length--) {
    if (lower.endsWith(marker.slice(0, length))) {
      return length;
    }
  }
  return 0;
}

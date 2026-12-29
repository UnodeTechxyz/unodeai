import { describe, it, expect } from 'vitest';
import { StringDecoder } from 'node:string_decoder';
import { StreamJsonParser } from '../StreamJsonParser';
import type { ParseResult } from '../StreamJsonParser';

class PreviousStreamJsonParser {
  private buffer = '';

  push(chunk: string): ParseResult {
    this.buffer += chunk;
    const objects: unknown[] = [];
    const garbage: string[] = [];

    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const line = rawLine.trim();
      if (line.length === 0) continue;
      try {
        objects.push(JSON.parse(line));
      } catch {
        garbage.push(line);
      }
    }
    return { objects, garbage };
  }

  flush(): ParseResult {
    const remainder = this.buffer.trim();
    this.buffer = '';
    if (remainder.length === 0) return { objects: [], garbage: [] };
    try {
      return { objects: [JSON.parse(remainder)], garbage: [] };
    } catch {
      return { objects: [], garbage: [remainder] };
    }
  }

  reset(): void {
    this.buffer = '';
  }
}

const transcript = '\n \t\r\n{"text":"é漢😀"}\r\n bad line \nnull\n42\n{"tail":"🌻"}';

function expectSameResults(chunks: string[]): void {
  const parser = new StreamJsonParser();
  const previous = new PreviousStreamJsonParser();
  for (const chunk of chunks) expect(parser.push(chunk)).toEqual(previous.push(chunk));
  expect(parser.flush()).toEqual(previous.flush());
}

function countNewlineSearchCharacters(run: () => void): number {
  const original = String.prototype.indexOf;
  let characters = 0;
  String.prototype.indexOf = function (needle: string, fromIndex = 0): number {
    const result = original.call(this, needle, fromIndex);
    if (needle === '\n') characters += (result === -1 ? this.length : result + 1) - fromIndex;
    return result;
  };
  try {
    run();
  } finally {
    String.prototype.indexOf = original;
  }
  return characters;
}

describe('StreamJsonParser', () => {
  it('parses one complete line', () => {
    const p = new StreamJsonParser();
    const { objects } = p.push('{"type":"system","subtype":"init"}\n');
    expect(objects).toEqual([{ type: 'system', subtype: 'init' }]);
  });

  it('buffers a line split across two chunks', () => {
    const p = new StreamJsonParser();
    expect(p.push('{"type":"assi').objects).toEqual([]);
    const { objects } = p.push('stant","x":1}\n');
    expect(objects).toEqual([{ type: 'assistant', x: 1 }]);
  });

  it('emits multiple objects from one chunk and keeps the trailing partial', () => {
    const p = new StreamJsonParser();
    const { objects } = p.push('{"a":1}\n{"b":2}\n{"c":');
    expect(objects).toEqual([{ a: 1 }, { b: 2 }]);
    // Trailing partial is retained until completed.
    expect(p.push('3}\n').objects).toEqual([{ c: 3 }]);
  });

  it('routes non-JSON lines to garbage without throwing', () => {
    const p = new StreamJsonParser();
    const { objects, garbage } = p.push('npm warn deprecated\n{"ok":true}\n');
    expect(objects).toEqual([{ ok: true }]);
    expect(garbage).toEqual(['npm warn deprecated']);
  });

  it('flush() returns a final newline-less object', () => {
    const p = new StreamJsonParser();
    p.push('{"partial":');
    expect(p.flush().objects).toEqual([]); // invalid JSON -> garbage
    const p2 = new StreamJsonParser();
    p2.push('{"done":true}');
    expect(p2.flush().objects).toEqual([{ done: true }]);
  });

  it('matches the old parser at every UTF-16 split, including between surrogates', () => {
    for (let split = 0; split <= transcript.length; split++) {
      expectSameResults([transcript.slice(0, split), transcript.slice(split)]);
    }
    expectSameResults(transcript.split(''));
  });

  it('matches the old parser at every UTF-8 split after the stdout decoder', () => {
    const bytes = Buffer.from(transcript);
    for (let split = 0; split <= bytes.length; split++) {
      const decoder = new StringDecoder('utf8');
      expectSameResults([decoder.write(bytes.subarray(0, split)), decoder.end(bytes.subarray(split))]);
    }
  });

  it('matches the old parser across reset, repeated flush, and reuse', () => {
    const parser = new StreamJsonParser();
    const previous = new PreviousStreamJsonParser();
    expect(parser.push('{"discard":')).toEqual(previous.push('{"discard":'));
    expect(parser.push('"partial')).toEqual(previous.push('"partial'));
    parser.reset();
    previous.reset();
    expect(parser.push(' bad tail ')).toEqual(previous.push(' bad tail '));
    expect(parser.flush()).toEqual(previous.flush());
    expect(parser.flush()).toEqual(previous.flush());
    expect(parser.push('{"reused":true}\r\n')).toEqual(previous.push('{"reused":true}\r\n'));
  });

  it('searches each input character at most once for newlines', () => {
    const parser = new StreamJsonParser();
    const piece = 'x'.repeat(128);
    const pieces = 64;
    const head = '{"text":"';
    const tail = '"}\n' + '0\n'.repeat(128);

    const scanned = countNewlineSearchCharacters(() => {
      parser.push(head);
      for (let i = 0; i < pieces; i++) parser.push(piece);
      parser.push(tail);
    });

    expect(scanned).toBe(head.length + piece.length * pieces + tail.length);
  });
});

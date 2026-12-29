/*---------------------------------------------------------------------------------------------
 *  UnodeAi - StreamJsonParser
 *  Line-buffered NDJSON parser for agent stdout (Claude Code stream-json, etc.)
 *
 *  Pure and side-effect free so it can be unit-tested without spawning a process.
 *  Child-process stdout arrives in arbitrary chunks: a single `data` event may contain
 *  half a line, several lines, or a line split across two events. This buffers partial
 *  lines and only emits complete, successfully-parsed JSON objects.
 *--------------------------------------------------------------------------------------------*/

export interface ParseResult {
  /** Successfully parsed JSON objects, in order. */
  objects: unknown[];
  /** Raw lines that were non-empty but failed to parse as JSON (e.g. log noise). */
  garbage: string[];
  /** UTF-8 byte counts of lines above the optional threshold, indexed by their result position. */
  largeLineBytes?: Partial<Record<'objects' | 'garbage', number[]>>;
}

export class StreamJsonParser {
  private partialLine: string[] = [];

  constructor(private readonly largeLineThreshold?: number) {}

  /**
   * Feed a chunk of stdout. Returns whatever complete JSON objects (and unparseable
   * non-empty lines) became available. Any trailing partial line is retained internally.
   */
  push(chunk: string): ParseResult {
    const result: ParseResult = { objects: [], garbage: [] };

    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const segment = chunk.slice(start, end);
      const rawLine = this.partialLine.length === 0 ? segment : this.finishLine(segment);
      start = end + 1;
      this.parseLine(rawLine, result);
    }

    if (start < chunk.length) this.partialLine.push(chunk.slice(start));
    return result;
  }

  /**
   * Flush any buffered trailing content (used when the stream closes without a final
   * newline). Returns the same shape as `push`.
   */
  flush(): ParseResult {
    const result: ParseResult = { objects: [], garbage: [] };
    this.parseLine(this.finishLine(), result);
    return result;
  }

  reset(): void {
    this.partialLine = [];
  }

  private parseLine(rawLine: string, result: ParseResult): void {
    const line = rawLine.trim();
    if (!line) return;

    let kind: 'objects' | 'garbage' = 'objects';
    try {
      result.objects.push(JSON.parse(line));
    } catch {
      kind = 'garbage';
      result.garbage.push(line);
    }

    // At most three UTF-8 bytes per UTF-16 code unit. Skip counting ordinary lines.
    const threshold = this.largeLineThreshold;
    if (threshold === undefined || rawLine.length * 3 <= threshold) return;
    const bytes = Buffer.byteLength(rawLine, 'utf8');
    if (bytes <= threshold) return;
    const sizes = (result.largeLineBytes ??= {});
    (sizes[kind] ??= [])[result[kind].length - 1] = bytes;
  }

  private finishLine(lastPiece?: string): string {
    if (lastPiece) this.partialLine.push(lastPiece);
    const line = this.partialLine.join('');
    this.reset();
    return line;
  }
}

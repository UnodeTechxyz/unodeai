import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';

/** Frame SDK stdio messages without copying or searching an unfinished line on every chunk. */
export class McpStdioLineBuffer {
  private pieces: Buffer[] = [];
  private pendingBytes = 0;

  *readLines(chunk: Buffer): Generator<string> {
    // Keep the SDK's default cap on pending bytes plus the incoming chunk, before reading any lines.
    if (this.pendingBytes + chunk.length > STDIO_DEFAULT_MAX_BUFFER_SIZE) {
      this.clear();
      throw new Error(`ReadBuffer exceeded maximum size of ${STDIO_DEFAULT_MAX_BUFFER_SIZE} bytes`);
    }

    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      const segment = chunk.subarray(start, end);
      let line = segment;
      if (this.pendingBytes > 0) {
        this.pieces.push(segment);
        line = Buffer.concat(this.pieces, this.pendingBytes + segment.length);
        this.clear();
      }
      start = end + 1;
      yield line.toString('utf8').replace(/\r$/, '');
    }
    if (start < chunk.length) {
      const remaining = chunk.subarray(start);
      this.pieces.push(remaining);
      this.pendingBytes += remaining.length;
    }
  }

  clear(): void {
    this.pieces = [];
    this.pendingBytes = 0;
  }
}

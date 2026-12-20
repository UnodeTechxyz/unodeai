import { createReadStream, openSync, closeSync, writeSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import Papa from 'papaparse';

export type CsvEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030';
export interface CsvOptions { encoding?: CsvEncoding; delimiter?: string }
export interface CsvManifest { format: 'csv'; sha256: string; rows: number; columns: number; encoding: CsvEncoding;
  delimiter: string; newline: 'LF' | 'CRLF' | 'CR' | 'mixed'; delimiterSelection: 'explicit' | 'detected' | 'fallback-comma'; warnings: string[] }
export class CsvInputFailure extends Error {
  constructor(readonly code: 'encoding' | 'delimiter' | 'quotes' | 'source-changed') { super(code); }
}

const LINE_ENDING_NAMES = { '\n': 'LF', '\r\n': 'CRLF', '\r': 'CR' } as const;
type RecordEnding = keyof typeof LINE_ENDING_NAMES;

/** Papa accepts one record separator. Normalize separators only, leaving field characters to Papa. */
class CsvRecordEndings {
  first?: RecordEnding;
  mixed = false;
  lastRecordEnd = 0;
  private pendingCr = false;
  private quoted = false;
  private closedQuote = false;
  private fieldStart = true;
  private separatorTail = '';
  private readonly longestSeparator: number;

  constructor(private readonly separators: string[], private readonly outputNewline?: RecordEnding) {
    this.longestSeparator = Math.max(...separators.map(separator => separator.length));
  }

  normalize(text: string, atEnd = false): string {
    if (this.pendingCr) text = '\r' + text;
    this.pendingCr = false;
    this.lastRecordEnd = 0;
    const pieces: string[] = [];
    let pieceStart = 0;
    let sizeChange = 0;
    let end = text.length;
    for (let index = 0; index < end; index++) {
      const character = text[index];
      if (character === '"') {
        if (this.quoted) {
          this.quoted = false;
          this.closedQuote = true;
        } else if (this.fieldStart || this.closedQuote) {
          this.quoted = true;
          this.closedQuote = false;
        }
        this.fieldStart = false;
        this.separatorTail = '';
        continue;
      }
      this.closedQuote = false;
      if (this.quoted) continue;

      let ending: RecordEnding | undefined;
      if (character === '\n') ending = '\n';
      if (character === '\r') {
        if (index + 1 === end && !atEnd) {
          this.pendingCr = true;
          end--;
          break;
        }
        if (text[index + 1] === '\n') ending = '\r\n';
        else if (this.first === undefined || this.first === '\r') ending = '\r';
      }
      if (ending) {
        this.first ??= ending;
        if (ending !== this.first) this.mixed = true;
        const output = this.outputNewline ?? this.first;
        const after = index + ending.length;
        if (ending !== output) {
          pieces.push(text.slice(pieceStart, index), output);
          pieceStart = after;
          sizeChange += output.length - ending.length;
        }
        this.lastRecordEnd = after + sizeChange;
        index = after - 1;
        this.fieldStart = true;
        this.separatorTail = '';
      } else if (this.longestSeparator === 1) {
        this.fieldStart = this.separators.includes(character);
      } else {
        this.separatorTail = (this.separatorTail + character).slice(-this.longestSeparator);
        this.fieldStart = this.separators.some(separator => this.separatorTail.endsWith(separator));
        if (this.fieldStart) this.separatorTail = '';
      }
    }
    pieces.push(text.slice(pieceStart, end));
    return pieces.join('');
  }
}

/** Values and their fixed-width offsets stay on disk; a parser holds only the current logical row. */
export async function parseCsvSnapshot(source: string, directory: string, options: CsvOptions, progress: () => void): Promise<CsvManifest> {
  const encoding = options.encoding ?? 'utf-8';
  if (!['utf-8', 'utf-16le', 'utf-16be', 'gb18030'].includes(encoding)) throw new CsvInputFailure('encoding');
  if (options.delimiter !== undefined && (typeof options.delimiter !== 'string' || !options.delimiter.length
    || /[\r\n"\ufeff]/u.test(options.delimiter))) throw new CsvInputFailure('delimiter');
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(encoding, { fatal: true }); } catch { throw new CsvInputFailure('encoding'); }
  const hash = createHash('sha256'); const input = createReadStream(source);
  const chunks = (async function* () {
    for await (const chunk of input) {
      hash.update(chunk); progress();
      try { yield decoder.decode(chunk, { stream: true }); } catch { throw new CsvInputFailure('encoding'); }
    }
    try { const tail = decoder.decode(); if (tail) yield tail; } catch { throw new CsvInputFailure('encoding'); }
  })();
  let decoded: Readable | undefined;
  const paths = ['values.utf8', 'cells.index', 'rows.index']; const fds: number[] = [];
  let valueOffset = 0; let cellOffset = 0; let rows = 0; let columns = 0; let delimiter = options.delimiter ?? ',';
  let delimiterSelection: CsvManifest['delimiterSelection'] = options.delimiter === undefined ? 'detected' : 'explicit';
  const warnings = new Set<string>();
  try {
    // Keep the existing delimiter sample: the complete logical records in the chunks through the first record ending.
    // A long first record is governed by the same worker resource budget as any other long record.
    const prefix: string[] = [];
    const sample: string[] = [];
    let sampled = 0;
    let completeRecordsEnd = 0;
    const separators = options.delimiter === undefined ? [',', '\t', '|', ';', '\x1e', '\x1f'] : [options.delimiter];
    const sniff = new CsvRecordEndings(separators);
    while (!sniff.first) {
      const next = await chunks.next();
      if (!next.done) prefix.push(next.value);
      const text = sniff.normalize(next.value ?? '', next.done === true);
      if (options.delimiter === undefined) sample.push(text);
      if (sniff.lastRecordEnd) completeRecordsEnd = sampled + sniff.lastRecordEnd;
      sampled += text.length;
      if (next.done) break;
    }
    const newline = sniff.first ?? '\n';
    if (options.delimiter === undefined) {
      // Ignore empty records only while choosing the separator (including the trailing newline's empty piece).
      // The actual stream below still keeps every empty source record and field.
      // The held chunk may end midway through the NEXT quoted record; never let that fragment bias detection.
      const probe = Papa.parse(sample.join('').slice(0, sniff.first ? completeRecordsEnd : sampled),
        { delimiter: '', newline, dynamicTyping: false, skipEmptyLines: true, preview: 10 });
      delimiter = probe.meta.delimiter;
      if (probe.errors.some(error => error.code === 'UndetectableDelimiter')) {
        delimiterSelection = 'fallback-comma'; warnings.add('Delimiter could not be detected; comma was used. Specify delimiter to choose another reading.');
      }
    }
    sample.length = 0;
    const endings = new CsvRecordEndings([delimiter], newline);
    const original = (async function* () { yield* prefix; prefix.length = 0; yield* chunks; })();
    decoded = Readable.from((async function* () {
      for await (const text of original) yield endings.normalize(text);
      const tail = endings.normalize('', true);
      if (tail) yield tail;
    })());
    for (const file of paths) fds.push(openSync(join(directory, file), 'wx'));
    const append = (fd: number, bytes: Buffer) => { let at = 0; while (at < bytes.length) at += writeSync(fd, bytes, at); };
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const fail = (error: unknown) => { if (done) return; done = true; input.destroy(); decoded!.destroy(); reject(error); };
      decoded!.on('error', fail);
      Papa.parse(decoded!, { delimiter, newline, dynamicTyping: false, skipEmptyLines: false,
        step(result, parser) {
          if (done) { parser.abort(); return; }
          try {
            for (const error of result.errors) {
              if (error.code === 'UndetectableDelimiter') { delimiterSelection = 'fallback-comma'; warnings.add('Delimiter could not be detected; comma was used. Specify delimiter to choose another reading.'); }
              else throw new CsvInputFailure(error.type === 'Quotes' ? 'quotes' : 'delimiter');
            }
            delimiter = result.meta.delimiter;
            const values = result.data as string[];
            const row = Buffer.alloc(16); row.writeBigUInt64LE(BigInt(cellOffset)); row.writeBigUInt64LE(BigInt(values.length), 8); append(fds[2], row);
            for (const text of values) {
              const bytes = Buffer.from(text, 'utf8'); const entry = Buffer.alloc(16);
              entry.writeBigUInt64LE(BigInt(valueOffset)); entry.writeBigUInt64LE(BigInt(bytes.length), 8);
              append(fds[0], bytes); append(fds[1], entry); valueOffset += bytes.length; cellOffset++;
            }
            columns = Math.max(columns, values.length); rows++; progress();
          } catch (error) { fail(error); parser.abort(); }
        },
        complete() { if (!done) { done = true; resolve(); } }, error: fail,
      });
    });
    if (endings.mixed) warnings.add('CSV uses mixed line endings.');
    return { format: 'csv', sha256: hash.digest('hex'), rows, columns, encoding, delimiter,
      newline: endings.mixed ? 'mixed' : LINE_ENDING_NAMES[endings.first ?? newline], delimiterSelection, warnings: [...warnings] };
  } finally { input.destroy(); decoded?.destroy(); for (const fd of fds) closeSync(fd); }
}

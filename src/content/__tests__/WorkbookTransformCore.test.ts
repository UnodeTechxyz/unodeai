import * as fs from 'node:fs/promises';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { afterEach, expect, it } from 'vitest';
import { temporaryFolder, removeTemporaryFolders } from '../../backend/__tests__/pathSafetyFixtures';
import { parseCsvSnapshot, type CsvOptions } from '../CsvWorkbook';
import { WorkbookExactNumber } from '../WorkbookExactNumber';
import { csvWorkbookRows } from '../WorkbookCsvRows';
import { aggregateWorkbookRows, type WorkbookGroupCounts, type WorkbookRowBlock } from '../WorkbookAggregate';
import { WorkbookTableReader, WorkbookTableWriter } from '../WorkbookTable';
import { typedXlsxFixture } from './xlsxFixtures';
import { parseXlsxSnapshot } from '../XlsxWorkbook';
import { XlsxPointReader } from '../XlsxPointReader';
import { xlsxWorkbookRows, type WorkbookSourceCounts } from '../WorkbookXlsxRows';
import { validateWorkbookTransformPlan } from '../WorkbookTransformPlan';
import { executeWorkbookTransform } from '../WorkbookTransform';
import { parseWorkbookRange, readCsvPage } from '../WorkbookPage';
afterEach(removeTemporaryFolders);

const MIXED_ENDINGS_WARNING = 'CSV uses mixed line endings.';
const noProgress = () => {};

async function csvFixture(input: string | Buffer, options: CsvOptions = {}) {
  const root = await temporaryFolder('unode-csv-endings-');
  const source = join(root, 'source.csv');
  await fs.writeFile(source, input);
  const manifest = await parseCsvSnapshot(source, root, options, noProgress);
  return { root, manifest };
}

it.each([
  ['LF', 'region,sales\nEast,7\nWest,11\nNorth,13'],
  ['CRLF', 'region,sales\r\nEast,7\r\nWest,11\r\nNorth,13'],
  ['LF', 'region,sales\n"East\nTerritory",7\nWest,11\nNorth,13'],
  ['mixed', 'region,sales\nEast,7\r\nWest,11\nNorth,13'],
  ['mixed', 'region,sales\r\nEast,7\nWest,11\r\nNorth,13'],
])('sums the report input with %s line endings to 31', async (newline, input) => {
  const { root, manifest } = await csvFixture(input);
  const warnings = newline === 'mixed' ? [MIXED_ENDINGS_WARNING] : [];
  for (const missing of ['propagate', 'exclude-with-counts']) {
    const output = join(root, missing);
    await fs.mkdir(output);
    const plan = validateWorkbookTransformPlan({ sources: [{ name: 'source', snapshot_ref: 'snapshot', range: `A2:B${manifest.rows}` }],
      steps: [
        { id: 'select', input: 'source', operation: 'select', columns: [{ column: 'B', as: 'sales', as_number: true }] },
        { id: 'sum', input: 'select', operation: 'aggregate', fields: [{ field: 'sales', as: 'total', operation: 'sum' }],
          ...(missing === 'propagate' ? {} : { missing }) },
      ] });
    // JSON round-trip also exercises the same manifest shape kept by earlier versions for uniform inputs.
    const snapshot = { snapshotRef: 'snapshot', sourceSha256: manifest.sha256, bytes: Buffer.byteLength(input),
      directory: root, source: JSON.parse(JSON.stringify(manifest)) };
    const result = await executeWorkbookTransform(output, [{ name: 'source', snapshot }], plan, noProgress);
    const reader = new WorkbookTableReader(join(output, result.table.directory), result.table.columns);
    try {
      expect(reader.block(0)?.cells.total).toEqual({ kind: 'number', exact: { numerator: '31', denominator: '1' } });
    } finally { reader.close(); }
    expect(result.table.partial).toBe(false);
    expect(result.source_reads).toMatchObject([{ parse_settings: { newline, warnings } }]);
  }
  expect(manifest).toMatchObject({ rows: 4, columns: 2, newline, warnings });
  const page = await readCsvPage(root, manifest, parseWorkbookRange(undefined, manifest), { row: 1, column: 1, byte: 0 },
    'snapshot', 'cursor', { unit: 'bytes', limit: 5000, reserved: 0, carrier: 'text' }, noProgress);
  expect(page.source).toMatchObject({ newline, warnings });
  expect(page.prepared_fragments.find(cell => cell.cell === 'B4')?.text).toBe('13');
});

it.each(['utf-8', 'utf-16le', 'utf-16be', 'gb18030'] as const)('preserves quoted characters and empty records with %s', async (encoding) => {
  const input = '\ufeff地區||金額\n"East\r\nTerritory\n""特""\r"||7\r\n\nNorth\rSide||13';
  let bytes = Buffer.from(input, encoding === 'utf-8' ? 'utf8' : 'utf16le');
  if (encoding === 'utf-16be') bytes.swap16();
  if (encoding === 'gb18030') {
    // Chinese byte sequences in GB18030, with the rest of the fixture kept in ASCII.
    bytes = Buffer.concat([Buffer.from('b5d8855e7c7cbdf0ee7e', 'hex'),
      Buffer.from('\n"East\r\nTerritory\n""'), Buffer.from('ccd8', 'hex'), Buffer.from('""\r"||7\r\n\nNorth\rSide||13')]);
  }
  const { root, manifest } = await csvFixture(bytes, { encoding, delimiter: '||' });
  const page = await readCsvPage(root, manifest, parseWorkbookRange(undefined, manifest), { row: 1, column: 1, byte: 0 },
    'snapshot', 'cursor', { unit: 'bytes', limit: 5000, reserved: 0, carrier: 'text' }, noProgress);
  expect(page.prepared_fragments.map(cell => cell.text)).toEqual([
    '地區', '金額', 'East\r\nTerritory\n"特"\r', '7', '', undefined, 'North', undefined, 'Side', '13',
  ]);
  expect(manifest).toMatchObject({ rows: 5, columns: 2, newline: 'mixed', warnings: [MIXED_ENDINGS_WARNING] });
});

it('handles CRLF split across both the sniffed and streaming chunks', async () => {
  // The default fs stream reads 64 KiB. Both CR bytes are the last byte of their chunk. The second
  // split follows an LF record, so a scanner that forgets either pending CR misreports the endings.
  const chunk = 64 * 1024;
  const first = 'a'.repeat(chunk - 3) + ',1';
  const second = 'b'.repeat(chunk - 8) + ',3';
  const { root, manifest } = await csvFixture(`${first}\r\nc,2\n${second}\r\nd,4`);
  const values: unknown[] = [];
  for await (const row of csvWorkbookRows(root, manifest, 1, 4, [{ column: 2, as: 'value', as_number: false }], undefined, noProgress)) {
    values.push(row.cells.value.kind === 'string' ? row.cells.value.text.slice(0, 24) : row.cells.value.kind);
  }
  expect(values).toEqual(['1', '2', '3', '4']);
  expect(manifest).toMatchObject({ rows: 4, newline: 'mixed', warnings: [MIXED_ENDINGS_WARNING] });
});

it('recognizes a quoted field after a multi-character delimiter split across chunks', async () => {
  const header = 'text||amount\r\n';
  const long = 'x'.repeat(64 * 1024 - header.length - 1);
  const { root, manifest } = await csvFixture(`${header}${long}||"a\nb""c"\nend||5`, { delimiter: '||' });
  const values: unknown[] = [];
  for await (const row of csvWorkbookRows(root, manifest, 2, 3, [{ column: 2, as: 'value', as_number: false }], undefined, noProgress)) {
    values.push(row.cells.value.kind === 'string' ? row.cells.value.text.slice(0, 24) : row.cells.value.kind);
  }
  expect(values).toEqual(['a\nb"c', '5']);
  expect(manifest).toMatchObject({ rows: 3, newline: 'mixed', warnings: [MIXED_ENDINGS_WARNING] });
});

it.each([
  ['CR', 'a,b\rc,d\re,f\r', ['a', 'b', 'c', 'd', 'e', 'f'], []],
  ['mixed', 'a,b\rc,d\r\ne,f\ng,h', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], [MIXED_ENDINGS_WARNING]],
  ['mixed', 'a\nb\r\nc', ['a', 'b', 'c'], ['Delimiter could not be detected; comma was used. Specify delimiter to choose another reading.', MIXED_ENDINGS_WARNING]],
] as const)('keeps records and the delimiter warning (%s)', async (newline, data, cells, warnings) => {
  const { root, manifest } = await csvFixture(data);
  const page = await readCsvPage(root, manifest, parseWorkbookRange(undefined, manifest), { row: 1, column: 1, byte: 0 },
    'snapshot', 'cursor', { unit: 'bytes', limit: 5000, reserved: 0, carrier: 'text' }, noProgress);
  expect(page.prepared_fragments.map(cell => cell.text)).toEqual(cells);
  expect(manifest).toMatchObject({ newline, warnings });
});

/** Whole-string reference for small valid fixtures. It consumes one field at a time. */
function referenceCsv(source: string, delimiter: string) {
  const quotedField = /"((?:[^"]|"")*)"/y;
  const endings = new Set<string>();
  const rows: string[][] = [];
  let cursor = 0;
  const endingAtCursor = () => {
    if (source.startsWith('\r\n', cursor)) return '\r\n';
    const character = source[cursor];
    return character === '\n' || character === '\r' ? character : '';
  };
  while (cursor < source.length) {
    const row: string[] = [];
    do {
      if (source[cursor] === '"') {
        quotedField.lastIndex = cursor;
        const field = quotedField.exec(source);
        if (!field) throw new Error('Generator made an invalid quoted field');
        row.push(field[1].replaceAll('""', '"'));
        cursor = quotedField.lastIndex;
      } else {
        const start = cursor;
        while (cursor < source.length && !source.startsWith(delimiter, cursor) && !endingAtCursor()) cursor++;
        row.push(source.slice(start, cursor));
      }
      if (!source.startsWith(delimiter, cursor)) break;
      cursor += delimiter.length;
    } while (true);
    const ending = endingAtCursor();
    if (ending) endings.add(ending);
    else if (cursor < source.length) throw new Error('Generator made an invalid record');
    cursor += ending.length;
    rows.push(row);
  }
  const newline = endings.size > 1 ? 'mixed' : endings.has('\r\n') ? 'CRLF' : endings.has('\r') ? 'CR' : 'LF';
  return { rows, newline };
}

async function expectCsvRecords(input: string | Buffer, options: CsvOptions, rows: string[], newline: 'LF' | 'CRLF' | 'mixed') {
  const { root, manifest } = await csvFixture(input, options);
  expect(manifest).toMatchObject({ rows: rows.length / 2, columns: 2, newline,
    warnings: newline === 'mixed' ? [MIXED_ENDINGS_WARNING] : [] });
  const columns = [{ column: 1, as: 'first', as_number: false }, { column: 2, as: 'second', as_number: false }];
  const actual: (string | undefined)[] = [];
  for await (const row of csvWorkbookRows(root, manifest, 1, manifest.rows, columns, undefined, noProgress)) {
    for (const cell of Object.values(row.cells)) actual.push(cell.kind === 'string' ? cell.text : undefined);
  }
  expect(actual).toEqual(rows);
}

it('C1 keeps the same rows when CR or LF comes first', async () => {
  const rows = ['a', 'b', 'c', 'd', 'e', 'f'];
  await expectCsvRecords('a,b\rc,d\ne,f', {}, rows, 'mixed');
  await expectCsvRecords('a,b\nc,d\re,f', {}, rows, 'mixed');
});

it('C1 keeps the same rows when CRLF comes first', async () => {
  await expectCsvRecords('a,b\r\nc,d\re,f\ng,h', {}, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 'mixed');
});

it.each([['LF', '\n'], ['CRLF', '\r\n']] as const)('C1 keeps quoted CR in %s files with uniform and mixed record endings', async (newline, ending) => {
  const rows = ['a', 'b', 'c\rd', 'e', 'f', 'g'];
  const prefix = 'a,b' + ending + '"c\rd",e';
  await expectCsvRecords(prefix + ending + 'f,g', {}, rows, newline);
  await expectCsvRecords(prefix + '\rf,g', {}, rows, 'mixed');
});

it('C1 splits a lone CR at the end of a 64 KiB chunk', async () => {
  const longCell = 'x'.repeat(64 * 1024 - 16);
  await expectCsvRecords('Region,Sales\n' + longCell + ',7\rWest,11\nNorth,13', {},
    ['Region', 'Sales', longCell, '7', 'West', '11', 'North', '13'], 'mixed');
});

it.each(['utf-16le', 'utf-16be', 'gb18030'] as const)('C1 keeps mixed rows encoded as %s', async encoding => {
  const bytes = encoding === 'gb18030'
    ? Buffer.concat([Buffer.from('Region;Sales\n'), Buffer.from('b1b1', 'hex'), Buffer.from(';7\rWest;11\r\nNorth;13')])
    : Buffer.from('\ufeffRegion;Sales\n北;7\rWest;11\r\nNorth;13', 'utf16le');
  if (encoding === 'utf-16be') bytes.swap16();
  await expectCsvRecords(bytes, { encoding, delimiter: ';' }, ['Region', 'Sales', '北', '7', 'West', '11', 'North', '13'], 'mixed');
});

it.each([0, 1, 2, 3])('matches a simple reference across 550 seeded CSV files (batch %i)', async (batch) => {
  const root = await temporaryFolder('unode-csv-reference-');
  const source = join(root, 'input.csv');
  const generatedFields = ['one', '12', ' 北 ', '', '"', '\n', '\r', '\r\n', 'a"b', '⛄'];
  const endings = ['\n', '\r\n', '\r'];
  let seed = 0x1273ffab + batch;
  const draw = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * max);
  };
  for (let index = 0; index < 550; index++) {
    const delimiter = [',', ';', '||', ':.:'][draw(4)];
    const first = endings[draw(3)];
    let text = `first${delimiter}second${first}`;
    const rowCount = 2 + draw(5);
    for (let line = 0; line < rowCount; line++) {
      const cells = Array.from({ length: 1 + draw(4) }, () => {
        const value = draw(3) ? generatedFields[draw(generatedFields.length)] : delimiter;
        return /["\r\n]/.test(value) || value.includes(delimiter) || draw(3) === 0 ? `"${value.replaceAll('"', '""')}"` : value;
      });
      text += cells.join(delimiter);
      if (line < rowCount - 1 || draw(2)) text += endings[draw(endings.length)];
    }
    const expected = referenceCsv(text, delimiter);
    writeFileSync(source, text);
    const manifest = await parseCsvSnapshot(source, root, { delimiter }, noProgress);
    const columns = Array.from({ length: manifest.columns }, (_none, i) => ({ column: i + 1, as: String(i + 1), as_number: false }));
    const actual: string[][] = [];
    for await (const row of csvWorkbookRows(root, manifest, 1, manifest.rows, columns, undefined, noProgress)) {
      actual.push(Object.values(row.cells).flatMap(cell => cell.kind === 'string' ? [cell.text] : []));
    }
    expect({ rows: actual, newline: manifest.newline }, `case ${index}: ${JSON.stringify(text)}`).toEqual(expected);
    expect(manifest.warnings).toEqual(expected.newline === 'mixed' ? [MIXED_ENDINGS_WARNING] : []);
    for (const file of ['values.utf8', 'cells.index', 'rows.index']) unlinkSync(join(root, file));
  }
});
it('does not split equal group keys by display style or change their exact arithmetic', async () => {
  async function* rows(): AsyncGenerator<WorkbookRowBlock> {
    for (const format_code of ['0%', '"$"0.00']) yield { repeat: 1, cells: {
      key: { kind: 'number', exact: { numerator: '1', denominator: '1' }, display: { text: format_code, status: 'formatted', format_code } },
      amount: { kind: 'number', exact: { numerator: '1', denominator: '1' } },
    } };
  }
  const result = []; for await (const item of aggregateWorkbookRows(rows(), { group_by: ['key'], missing: 'propagate', fields: [{ operation: 'sum', field: 'amount', as: 'total' }] }, () => {})) result.push(item);
  expect(result).toHaveLength(1); expect(result[0].row.total).toEqual({ kind: 'number', exact: { numerator: '2', denominator: '1' } });
});
it('keeps exact decimal/rational results and labels actual IEEE754 conversion loss', () => {
  const parse = (raw: string) => WorkbookExactNumber.parse(raw);
  expect(parse('0.1').add(parse('0.2')).json()).toEqual({ numerator: '3', denominator: '10' });
  expect(parse('1').divide(parse('3')).json()).toEqual({ numerator: '1', denominator: '3' });
  expect(parse('9007199254740993').add(parse('1')).json()).toEqual({ numerator: '9007199254740994', denominator: '1' });
  expect(parse('0.1').chartNumber()).toEqual({ value: 0.1, exact: false }); expect(parse('0.5').chartNumber()).toEqual({ value: 0.5, exact: true });
  expect(parse('1e400').add(parse('1')).divide(parse('1e400')).chartNumber()).toEqual({ value: 1, exact: false });
  for (const raw of ['5e-324', '2.2250738585072014e-308', '1.7976931348623157e308', '-0.1']) expect(parse(raw).chartNumber().value).toBe(Number(raw));
  for (const raw of ['1,000', '1,5', ' 1', '=1+1', '']) expect(() => parse(raw)).toThrow('ambiguous-or-nonnumeric-literal');
});
it('computes groups from actual CSV indices while counting missing vs empty and a sparse absent tail', async () => {
  const root = await temporaryFolder('unode-transform-csv-'); const source = join(root, 'source'); const directory = join(root, 'parsed'); await fs.mkdir(directory);
  const input = 'category,amount\r\nA,0.1\r\nA,0.2\r\nA,\r\nA\r\nB,9007199254740993\r\nB,1'; await fs.writeFile(source, input);
  const manifest = await parseCsvSnapshot(source, directory, {}, () => {}); let visits = 0;
  const rows = () => csvWorkbookRows(directory, manifest, 2, 1048576, [{ column: 1, as: 'category', as_number: false }, { column: 2, as: 'amount', as_number: true }], undefined, () => { visits++; });
  const fields = [{ operation: 'sum' as const, field: 'amount', as: 'total' }, { operation: 'average' as const, field: 'amount', as: 'average' }, { operation: 'count' as const, as: 'rows' }];
  const groups: WorkbookGroupCounts = { inputRows: 0, excludedGroupRows: 0, visibilityExcludedGroupRows: 0, missingGroupKeys: 0, errorGroupKeys: 0, unresolvedGroupKeys: 0 };
  const output = []; for await (const result of aggregateWorkbookRows(rows(), { group_by: ['category'], fields, missing: 'exclude-with-counts' }, () => {}, groups)) output.push(result);
  expect(visits).toBe(7);
  expect(output[0].row.total).toEqual({ kind: 'number', exact: { numerator: '3', denominator: '10' } });
  expect(output[0].row.average).toEqual({ kind: 'number', exact: { numerator: '3', denominator: '20' } });
  expect(output[0].facts[0]).toMatchObject({ accepted: 2, missing: 1, errors: 1, partial: true });
  expect(output[1].row.total).toEqual({ kind: 'number', exact: { numerator: '9007199254740994', denominator: '1' } });
  expect(output).toHaveLength(2); expect(groups.excludedGroupRows).toBe(1048569); expect(groups.missingGroupKeys).toBe(1048569);
  const strict = []; for await (const result of aggregateWorkbookRows(rows(), { group_by: ['category'], fields, missing: 'propagate' }, () => {})) strict.push(result);
  expect(strict[0].row.total.kind).toBe('missing'); expect(await fs.readFile(source, 'utf8')).toBe(input);
});
it('stores one long shared XLSX value once across thousands of intermediate rows', async () => {
  const root = await temporaryFolder('unode-transform-sst-'); const source = join(root, 'source'); const directory = join(root, 'parsed'); const output = join(root, 'result');
  await fs.mkdir(directory); await fs.mkdir(output); const text = 'Shared 😀'.repeat(4000); const zip = await JSZip.loadAsync(await typedXlsxFixture());
  zip.file('custom/strings.xml', `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2000" uniqueCount="1"><si><t>${text}</t></si></sst>`);
  zip.file('data/sheet1.xml', `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${Array.from({ length: 2000 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}" t="s"><v>0</v></c></row>`).join('')}</sheetData></worksheet>`);
  const input = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }); await fs.writeFile(source, input);
  const manifest = await parseXlsxSnapshot(source, directory, () => {}); const sheet = manifest.sheets[0];
  const points = new XlsxPointReader(directory, join(directory, sheet.directory!), sheet.metadata!, false); const writer = new WorkbookTableWriter(output, ['value']);
  try {
    for (let row = 1; row <= 2000; row++) { const value = points.cell(row, 1)!.value; if (value.kind !== 'string') throw new Error('fixture cell not string');
      writer.append({ cells: { value }, repeat: 1 }); }
    expect(writer.info('result')).toMatchObject({ rows: 2000, blocks: 2000 });
  } finally { writer.close(); points.close(); }
  expect((await fs.stat(join(output, 'values.json-data'))).size).toBeLessThan(Buffer.byteLength(text) + 1000);
  const reader = new WorkbookTableReader(output, ['value']);
  try { expect(reader.block(0)?.cells.value).toEqual({ kind: 'string', text }); expect(reader.block(1999)?.cells.value).toEqual({ kind: 'string', text }); }
  finally { reader.close(); }
  expect(await fs.readFile(source)).toEqual(input);
});
it('computes actual XLSX saved values without double-counting merged cells and records saved hidden scope', async () => {
  const root = await temporaryFolder('unode-transform-xlsx-'); const source = join(root, 'source'); const directory = join(root, 'parsed'); await fs.mkdir(directory);
  const bytes = await typedXlsxFixture(); await fs.writeFile(source, bytes); const manifest = await parseXlsxSnapshot(source, directory, () => {});
  for (const visibility of ['all', 'visible-only'] as const) {
    const counts: WorkbookSourceCounts = { includedRows: 0, excludedRows: 0, hiddenRows: 0, hiddenColumns: 0, excludedColumns: 0 };
    const rows = xlsxWorkbookRows(directory, manifest, manifest.sheets[0], 1, 2, [{ column: 14, as: 'amount', as_number: false }], visibility, counts, () => {});
    const output = []; for await (const item of aggregateWorkbookRows(rows, { group_by: [], missing: 'propagate', fields: [{ operation: 'sum', field: 'amount', as: 'total' }] }, () => {})) output.push(item);
    expect(output[0].row.total).toEqual({ kind: 'number', exact: { numerator: '12', denominator: '1' } });
    expect(output[0].facts[0].merged).toBe(visibility === 'all' ? 1 : 0);
    expect(counts).toMatchObject({ includedRows: visibility === 'all' ? 2 : 1, excludedRows: visibility === 'all' ? 0 : 1, hiddenRows: 1 });
  }
  const counts: WorkbookSourceCounts = { includedRows: 0, excludedRows: 0, hiddenRows: 0, hiddenColumns: 0, excludedColumns: 0 };
  const missing = []; for await (const row of xlsxWorkbookRows(directory, manifest, manifest.sheets[0], 1, 1, [{ column: 11, as: 'cache', as_number: false }], 'all', counts, () => {})) missing.push(row);
  expect(missing[0].cells.cache).toEqual({ kind: 'missing', reason: 'formula-cache-missing' }); expect(await fs.readFile(source)).toEqual(bytes);
});
it('executes named selection/filter/group/aggregate/unit steps against real CSV indices', async () => {
  const root = await temporaryFolder('unode-transform-plan-'); const source = join(root, 'source'); const parsed = join(root, 'parsed'); const output = join(root, 'result');
  await fs.mkdir(parsed); await fs.mkdir(output); const input = 'team,amount,keep\nA,0.1,yes\nA,0.2,yes\nA,10,no\nB,9007199254740993,yes\nB,1,yes'; await fs.writeFile(source, input);
  const manifest = await parseCsvSnapshot(source, parsed, {}, () => {});
  const plan = validateWorkbookTransformPlan({ sources: [{ name: 'source', snapshot_ref: 'snapshot', range: 'A2:C6' }], steps: [
    { id: 'select', input: 'source', operation: 'select', columns: [{ column: 'A', as: 'team' }, { column: 'B', as: 'amount', as_number: true }, { column: 'C', as: 'keep' }] },
    { id: 'filter', input: 'select', operation: 'filter', predicate: { column: 'keep', operator: 'eq', value: { kind: 'string', value: 'yes' } } },
    { id: 'group', input: 'filter', operation: 'group', by: ['team'] },
    { id: 'sum', input: 'group', operation: 'aggregate', fields: [{ operation: 'sum', field: 'amount', as: 'total' }, { operation: 'average', field: 'amount', as: 'average' }, { operation: 'count', as: 'count' }] },
    { id: 'units', input: 'sum', operation: 'unit-convert', column: 'total', as: 'percent', factor: '100', from_unit: 'ratio', to_unit: 'percent' },
  ] });
  const result = await executeWorkbookTransform(output, [{ name: 'source', snapshot: { snapshotRef: 'snapshot', sourceSha256: manifest.sha256, bytes: Buffer.byteLength(input), directory: parsed, source: manifest } }], plan, () => {});
  expect(result.executed_steps).toEqual(['select', 'filter', 'group', 'sum', 'units']); expect(result.table.rows).toBe(2);
  expect(result.operations).toContainEqual({ id: 'filter', operation: 'filter', missing: 'propagate', counts: { accepted: 4, excluded: 1, unknown: 0 } });
  const reader = new WorkbookTableReader(join(output, result.table.directory), result.table.columns);
  try {
    const a = reader.block(0)!.cells; const b = reader.block(1)!.cells;
    expect(a.total).toEqual({ kind: 'number', exact: { numerator: '3', denominator: '10' } });
    expect(a.average).toEqual({ kind: 'number', exact: { numerator: '3', denominator: '20' } });
    expect(a.percent).toEqual({ kind: 'number', exact: { numerator: '30', denominator: '1' } });
    expect(b.total).toEqual({ kind: 'number', exact: { numerator: '9007199254740994', denominator: '1' } });
    expect(reader.logicalRow(2)?.cells).toEqual(b); expect(reader.logicalRow(3)).toBeUndefined();
  } finally { reader.close(); }
  expect(result.source_reads).toMatchObject([{ snapshot_ref: 'snapshot', source_sha256: manifest.sha256, range: { firstRow: 2, lastRow: 6 } }]);
  expect(await fs.readFile(source, 'utf8')).toBe(input);
  expect(() => validateWorkbookTransformPlan({ ...plan, result: { total: '999' } })).toThrow('invalid-transform-plan');
});

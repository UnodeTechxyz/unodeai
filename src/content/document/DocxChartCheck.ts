import JSZip from 'jszip';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { posix } from 'node:path';
import { columnName } from '../WorkbookPage';
import { spreadsheetString } from '../WorkbookXml';
import { chartCellMatches } from '../../office/ChartXmlPrimitives';
import { DocumentFailure } from './DocumentContracts';
import { C, R, type ChartProjection } from './DocxChart';

const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const fail = (): never => { throw new DocumentFailure('worker-exit'); };
interface XmlNode { tag: SaxesTagNS; children: XmlNode[]; text: string }
function parse(xml: string) {
  const stack: XmlNode[] = []; let root: XmlNode | undefined;
  const sax = new SaxesParser({ xmlns: true });
  sax.on('doctype', fail);
  sax.on('opentag', tag => {
    const node = { tag, children: [], text: '' };
    if (stack.length) stack.at(-1)!.children.push(node); else root = node;
    stack.push(node);
  });
  sax.on('text', text => { if (stack.length) stack.at(-1)!.text += text; });
  sax.on('closetag', () => { stack.pop(); });
  sax.write(xml).close();
  return root ?? fail();
}
const attr = (node: XmlNode, local: string, uri = '') => Object.values(node.tag.attributes).find(a => a.local === local && a.uri === uri)?.value;
const children = (node: XmlNode, uri: string, local: string) => node.children.filter(n => n.tag.uri === uri && n.tag.local === local);
const one = (node: XmlNode, uri: string, local: string) => { const found = children(node, uri, local); return found.length === 1 ? found[0] : fail(); };
const desc = (node: XmlNode, uri: string, local: string): XmlNode[] => [...(node.tag.uri === uri && node.tag.local === local ? [node] : []), ...node.children.flatMap(n => desc(n, uri, local))];
const check = (ok: boolean) => { if (!ok) fail(); };
async function xml(zip: JSZip, name: string) { const file = zip.file(name); return file ? parse(await file.async('string')) : fail(); }
async function target(zip: JSZip, owner: string, id: string, type: string) {
  const dirname = posix.dirname(owner);
  const rels = await xml(zip, owner ? posix.join(dirname, '_rels', posix.basename(owner) + '.rels') : '_rels/.rels');
  const matches = children(rels, PKG, 'Relationship').filter(n => attr(n, 'Id') === id);
  if (matches.length !== 1) return fail();
  const rel = matches[0]; const raw = attr(rel, 'Target');
  if (!raw || attr(rel, 'TargetMode') !== undefined || attr(rel, 'Type') !== R + '/' + type) return fail();
  const resolved = posix.normalize(posix.join(dirname, raw));
  if (!zip.file(resolved)) return fail();
  return resolved;
}
function verifyCache(ser: XmlNode, role: string, formula: string, values: readonly (string | number)[]) {
  const type = role === 'val' ? 'num' : 'str';
  const ref = one(one(ser, C, role), C, type + 'Ref');
  check(one(ref, C, 'f').text === formula);
  const cache = one(ref, C, type + 'Cache');
  check(attr(one(cache, C, 'ptCount'), 'val') === String(values.length));
  const points = children(cache, C, 'pt');
  check(points.length === values.length);
  for (const [i, point] of points.entries()) {
    check(attr(point, 'idx') === String(i));
    const raw = one(point, C, 'v').text;
    check((type === 'num' ? raw : spreadsheetString(raw).text) === String(values[i]));
  }
}

/** Read back the emitted, linked cache and embedded worksheet, not the serializer's intermediate strings. */
export async function checkDocxCharts(bytes: Uint8Array, expected: readonly ChartProjection[]): Promise<void> {
  if (!expected.length) return;
  try {
    const zip = await JSZip.loadAsync(bytes);
    const doc = await xml(zip, 'word/document.xml');
    const drawings = desc(doc, C, 'chart');
    const props = desc(doc, WP, 'docPr');
    check(drawings.length === expected.length && props.length === expected.length);
    const types = await xml(zip, '[Content_Types].xml');
    check(children(types, CT, 'Default').some(n => attr(n, 'Extension') === 'xlsx' && attr(n, 'ContentType') === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
    for (const [i, p] of expected.entries()) {
      const id = 'rIdChart' + p.ordinal;
      check(attr(drawings[i], 'id', R) === id && attr(props[i], 'id') === String(p.ordinal));
      const path = await target(zip, 'word/document.xml', id, 'chart');
      check(path === `word/charts/chart${p.ordinal}.xml`);
      check(children(types, CT, 'Override').some(n => attr(n, 'PartName') === '/' + path && attr(n, 'ContentType') === 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'));
      const chart = await xml(zip, path);
      const chartBody = one(chart, C, 'chart');
      const plot = one(chartBody, C, 'plotArea');
      const group = one(plot, C, p.kind + 'Chart');
      const axes = children(group, C, 'axId');
      const catAxis = one(plot, C, 'catAx'); const valueAxis = one(plot, C, 'valAx');
      const numberFormat = one(valueAxis, C, 'numFmt');
      check(attr(numberFormat, 'formatCode') === p.axis.format && attr(numberFormat, 'sourceLinked') === '0');
      const axisValue = (node: XmlNode, name: string) => attr(one(node, C, name), 'val');
      const catId = String(p.ordinal * 2 + 100); const valId = String(p.ordinal * 2 + 101);
      check(axes.length === 2 && attr(axes[0], 'val') === catId && attr(axes[1], 'val') === valId);
      check(axisValue(catAxis, 'axId') === catId && axisValue(catAxis, 'crossAx') === valId && axisValue(catAxis, 'axPos') === 'b');
      check(axisValue(valueAxis, 'axId') === valId && axisValue(valueAxis, 'crossAx') === catId && axisValue(valueAxis, 'axPos') === 'l');
      check(axisValue(one(catAxis, C, 'scaling'), 'orientation') === 'minMax');
      const scaling = one(valueAxis, C, 'scaling');
      check(axisValue(scaling, 'orientation') === 'minMax' && axisValue(scaling, 'min') === String(p.axis.min)
        && axisValue(scaling, 'max') === String(p.axis.max) && axisValue(valueAxis, 'majorUnit') === String(p.axis.majorUnit));
      check(axisValue(valueAxis, 'crossBetween') === 'between' && axisValue(one(chartBody, C, 'legend'), 'legendPos') === 'b');
      const series = children(group, C, 'ser');
      check(series.length === p.series.length);
      const external = one(chart, C, 'externalData');
      check(attr(external, 'id', R) === 'rIdWorkbook' && attr(one(external, C, 'autoUpdate'), 'val') === '0');
      const embedding = await target(zip, path, 'rIdWorkbook', 'package');
      check(embedding === `word/embeddings/chart${p.ordinal}.xlsx`);
      const inner = await JSZip.loadAsync(await zip.file(embedding)!.async('uint8array'));
      const workbook = await target(inner, '', 'rId1', 'officeDocument');
      const sheets = one(await xml(inner, workbook), S, 'sheets');
      const only = one(sheets, S, 'sheet');
      check(attr(only, 'name') === 'ChartData' && attr(only, 'sheetId') === '1' && attr(only, 'id', R) === 'rId1');
      const worksheet = await xml(inner, await target(inner, workbook, 'rId1', 'worksheet'));
      const cells = new Map<string, XmlNode>();
      for (const cell of desc(worksheet, S, 'c')) {
        const ref = attr(cell, 'r'); if (!ref || cells.has(ref)) return fail(); cells.set(ref, cell);
      }
      check(cells.size === (p.categories.length + 1) * (p.series.length + 1));
      const verifyCell = (ref: string, expected: string | number) => {
        const cell = cells.get(ref) ?? fail();
        const raw = typeof expected === 'number' ? one(cell, S, 'v').text : one(one(cell, S, 'is'), S, 't').text;
        check(chartCellMatches(expected, attr(cell, 't'), raw));
      };
      verifyCell('A1', p.wideHeaders[0]);
      for (const [k, category] of p.categories.entries()) verifyCell('A' + (k + 2), category.plain);
      for (const [j, s] of p.series.entries()) {
        const col = columnName(j + 2); const ser = series[j];
        check(attr(one(ser, C, 'idx'), 'val') === String(j) && attr(one(ser, C, 'order'), 'val') === String(j));
        verifyCache(ser, 'tx', `ChartData!$${col}$1`, [s.plain]);
        verifyCache(ser, 'cat', `ChartData!$A$2:$A$${p.categories.length + 1}`, p.categories.map(c => c.plain));
        verifyCache(ser, 'val', `ChartData!$${col}$2:$${col}$${p.categories.length + 1}`, s.values);
        verifyCell(col + '1', s.plain);
        for (const [k, value] of s.values.entries()) verifyCell(col + (k + 2), value);
      }
    }
  } catch { fail(); }
}

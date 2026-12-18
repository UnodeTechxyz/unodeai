import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { docxPackageMembers, renderDocx } from '../DocxRenderer';
import { documentFontMetrics } from '../DocumentFontMetrics';
import { englishGrid, englishProse, englishTable, englishToken, financialGrid, financialLabel, financialValues,
  fittedRequest, tableFitFonts, quantityFitFonts, quantityTable, currencyFitFonts, currencyTable, currencyValues } from './tableFitFixture';
import { validateDocumentRequest } from '../DocumentValidation';

function documentXml(members: Map<string, string | Uint8Array>): string {
  const xml = members.get('word/document.xml');
  if (typeof xml !== 'string') throw new Error('Expected XML member');
  return xml;
}

const canonical = () => validateDocumentRequest({ schema_version: 1, path: 'proof.docx', format: 'docx', template: 'contract-v1', document: {
  title: 'A < B & "C"', language: 'zh-tw', blocks: [
    { type: 'heading', level: 2, content: [{ text: '條款', bold: true }] },
    { type: 'clause', label: '1.01', content: [{ text: '  A < B & C > D\nNext  ' }] },
    { type: 'table', headers: ['甲', '乙'], rows: [['契約', '100.00']] },
    { type: 'signature', parties: [{ label: '簽署', name: '甲方' }] },
  ] } });

describe('finite DOCX OOXML package', () => {
  it('writes decomposed modern Hangul as syllables without changing compatibility Han text', () => {
    const request = validateDocumentRequest({ schema_version: 1, path: 'ko.docx', format: 'docx', template: 'report-v1',
      document: { title: '\u1112\u1161\u11ab\u1100\u1173\u11af \uf900', language: 'ko',
        blocks: [{ type: 'paragraph', content: [{ text: '\u1100\u1161' }] }] } });
    const xml = documentXml(docxPackageMembers(request));
    expect(xml).toContain('한글 \uf900'); expect(xml).toContain('가'); expect(xml).not.toContain('\u1112');
  });
  it('has only ten fixed internal package members, no macros, media, external relationships or local paths', () => {
    const members = docxPackageMembers(canonical());
    expect(members.size).toBe(10);
    expect([...members.keys()].sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml',
      'word/_rels/document.xml.rels', 'word/document.xml', 'word/footer1.xml', 'word/header1.xml', 'word/settings.xml', 'word/styles.xml']);
    const all = [...members.values()].join('\n');
    expect(all).not.toMatch(/TargetMode="External"|vbaProject|file:\/\/|C:\\|w:altChunk/);
    expect(all).not.toContain('proof.docx');
  });
  it('escapes user text, preserves whitespace, emits explicit numbering and inherited canonical language hints', () => {
    const xml = documentXml(docxPackageMembers(canonical()));
    expect(xml).toContain('A &lt; B &amp; &quot;C&quot;');
    expect(xml).toContain('xml:space="preserve">  A &lt; B &amp; C &gt; D');
    expect(xml).toContain('<w:br/>'); expect(xml).toContain('1.01');
    expect(xml).toContain('w:val="zh-Hant" w:eastAsia="zh-Hant"');
    expect(xml).toContain('Microsoft JhengHei');
    expect(xml).toContain('w:left="720" w:hanging="720"');
  });
  it('uses real outline headings, minimum line spacing, table headers/grid and reader-owned page fields', () => {
    const members = docxPackageMembers(canonical());
    expect(members.get('word/styles.xml')).toContain('<w:outlineLvl w:val="1"/>');
    expect(members.get('word/styles.xml')).toContain('w:lineRule="atLeast"');
    expect(members.get('word/document.xml')).toContain('<w:tblHeader/>');
    expect(members.get('word/document.xml')).toContain('<w:tblGrid>');
    expect(members.get('word/footer1.xml')).toContain('w:instr="NUMPAGES"');
    expect(members.get('word/footer1.xml')).toContain('w:instr="PAGE"');
    expect(members.get('word/settings.xml')).not.toContain('updateFields');
    expect(members.get('docProps/core.xml')).toContain('2000-01-01T00:00:00Z');
  });
});

async function fittedDocxXml(input: ReturnType<typeof fittedRequest>) {
  const { bytes } = await renderDocx(input, () => new (require('yazl').ZipFile)(), documentFontMetrics(tableFitFonts));
  const zip = await JSZip.loadAsync(bytes);
  return { xml: await zip.file('word/document.xml')!.async('string'), styles: await zip.file('word/styles.xml')!.async('string') };
}

function wordGrid(xml: string) {
  return [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map(match => Number(match[1]));
}

it('writes the fitted Chinese A4 grid and uniform table size into fixed, editable Word cells', async () => {
  const { xml } = await fittedDocxXml(fittedRequest('docx'));
  expect(xml).toContain('<w:tblW w:w="9026" w:type="dxa"/><w:tblLayout w:type="fixed"/>');
  expect(wordGrid(xml)).toEqual(financialGrid);
  expect([...xml.matchAll(/<w:tcW w:w="(\d+)" w:type="dxa"\/>/g)].map(match => Number(match[1])))
    .toEqual([...financialGrid, ...financialGrid]);
  expect(xml.match(/<w:sz w:val="19"\/><w:szCs w:val="19"\/>/g) ?? []).toHaveLength(14);
  expect(xml).toContain('<w:b/><w:sz w:val="19"/>');
  expect([...xml.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(match => match[1]).slice(7))
    .toEqual([financialLabel, ...financialValues]);
});

it('widens the English mixed-run token at the default size while retaining editable prose, values and emphasis', async () => {
  const { xml, styles } = await fittedDocxXml(fittedRequest('docx', englishTable, 'en'));
  expect(wordGrid(xml)).toEqual(englishGrid);
  expect(xml).not.toContain('<w:sz');
  expect(styles).toContain('<w:sz w:val="21"/><w:szCs w:val="21"/>');
  expect([...xml.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(match => match[1]).slice(3))
    .toEqual([englishProse, '-12.75%', englishToken.slice(0, 24), englishToken.slice(24)]);
  expect(xml).toContain('<w:lang w:val="fr" w:eastAsia="fr"/><w:b/>');
});

it('writes fixed Word columns wide enough for the entire quantity and both cell margins', async () => {
  const input = fittedRequest('docx', quantityTable);
  const { bytes } = await renderDocx(input, () => new (require('yazl').ZipFile)(), documentFontMetrics(quantityFitFonts));
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file('word/document.xml')!.async('string');
  const widths = wordGrid(xml);
  const halfPoints = Number(xml.match(/<w:sz w:val="(\d+)"\/>/)?.[1] ?? 21);
  const widthAt = (text: string, bold: boolean) => text.length * Math.round((bold ? 665 : 500) * halfPoints / 100);
  const [row] = quantityTable.rows;
  for (let column = 1; column < quantityTable.headers.length; column++) {
    const value = row[column];
    const amountWidth = typeof value === 'string' ? widthAt(value, false)
      : value.reduce((sum, run) => sum + widthAt(run.text, run.bold === true), 0);
    expect(widths[column]).toBeGreaterThanOrEqual(Math.max(amountWidth, widthAt(quantityTable.headers[column], true)) + 160);
  }
  expect(widths[0]).toBeGreaterThanOrEqual(widthAt(quantityTable.headers[0], true) + 160);
  expect(xml).toContain('xml:space="preserve">12,738,166</w:t></w:r><w:r>');
  expect(xml).toContain('xml:space="preserve"> 元</w:t>');
  expect(xml).toContain('xml:space="preserve">35,738,169万元</w:t>');
});

it('stores exact authored currency amounts in measured Chinese Word table cells', async () => {
  const input = fittedRequest('docx', currencyTable);
  const { bytes } = await renderDocx(input, () => new (require('yazl').ZipFile)(), documentFontMetrics(currencyFitFonts));
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file('word/document.xml')!.async('string');
  const widths = wordGrid(xml);
  const halfPoints = Number(xml.match(/<w:sz w:val="(\d+)"\/>/)?.[1] ?? 21);
  expect([...xml.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(match => match[1]).slice(-currencyValues.length))
    .toEqual(currencyValues);
  for (const [index, value] of currencyValues.entries()) {
    expect(widths[index + 1]).toBeGreaterThanOrEqual(value.length * halfPoints * 5 + 160);
  }
});

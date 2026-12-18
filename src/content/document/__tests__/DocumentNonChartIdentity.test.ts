import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { renderDocx } from '../DocxRenderer';
import { documentFontMetrics } from '../DocumentFontMetrics';
import { renderPdf } from '../PdfRenderer';
import { validateDocumentRequest } from '../DocumentValidation';
import { pdfTestFont } from './pdfTestFont';

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const fonts = async (_language: string, style: 'regular' | 'bold') => {
  const bytes = Uint8Array.from(pdfTestFont(style === 'bold')).buffer;
  return [{ bytes, sha256: sha(new Uint8Array(bytes)), family: 'UnodeTest' }];
};

// Existing PDF renderer multi-page table fixture, with an ordinary paragraph.
const blocks = [{ type: 'heading', level: 1, content: [{ text: 'TERMS' }] },
  { type: 'paragraph', content: [{ text: 'PROOF' }] },
  { type: 'clause', label: '1.', content: [{ text: 'CONTRACT '.repeat(600) }] },
  { type: 'table', headers: ['A', 'B'], rows: [['TEXT '.repeat(600), 'SECOND CELL']] },
  { type: 'signature', parties: [{ label: 'PROVIDER' }, { label: 'CUSTOMER' }] }];

it('preserves whole non-chart artifacts from integration head 9418ff8f', async () => {
  const hashes: string[] = [];
  for (const template of ['contract-v1', 'report-v1']) {
    for (const format of ['docx', 'pdf']) {
      const request = validateDocumentRequest({ schema_version: 1, path: 'proof.' + format, format, template,
        document: { title: 'PROOF', language: 'en', blocks } });
      const rendered = format === 'docx' ? await renderDocx(request, () => new (require('yazl').ZipFile)(), documentFontMetrics(fonts)) : await renderPdf(request, fonts);
      hashes.push(sha(rendered.bytes));
    }
  }
  expect(hashes).toEqual([
  "5b5f86bfad0e886b45c846bac86b8111145849bbd65973648431cd8bc8a5fb4a",
  "6c21f0fca006ca7d0b3131423fddeb9411853659b167076012155c92f059b541",
  "2514ccf8889a2503d0bffe724a9f148c0dec460e9cc0d06c43a79bef9c4b56a4",
  "e79d0e384e6a4c00c37f45922c21e26ede5e49fb1eb5333cd425e1d2c63aba9f"
]);
});

it('preserves the existing multilingual DOCX renderer fixture in both templates and formats', async () => {
  // Exact fixture in DocxRenderer.test.ts, with the existing synthetic font extended to its glyphs for PDF.
  const document = { title: 'A < B & "C"', language: 'zh-tw', blocks: [
    { type: 'heading', level: 2, content: [{ text: '\u689d\u6b3e', bold: true }] },
    { type: 'clause', label: '1.01', content: [{ text: '  A < B & C > D\nNext  ' }] },
    { type: 'table', headers: ['\u7532', '\u4e59'], rows: [['\u5951\u7d04', '100.00']] },
    { type: 'signature', parties: [{ label: '\u7c3d\u7f72', name: '\u7532\u65b9' }] },
  ] };
  const multilingualFonts = async (_language: string, style: 'regular' | 'bold') => {
    const bytes = Uint8Array.from(pdfTestFont(style === 'bold', '\u689d\u6b3e\u7532\u4e59\u5951\u7d04\u7c3d\u7f72\u65b9')).buffer;
    return [{ bytes, sha256: sha(new Uint8Array(bytes)), family: 'UnodeTest' }];
  };
  const hashes: string[] = [];
  for (const template of ['contract-v1', 'report-v1']) {
    for (const format of ['docx', 'pdf']) {
      const request = validateDocumentRequest({ schema_version: 1, path: 'proof.' + format, format, template, document });
      const rendered = format === 'docx' ? await renderDocx(request, () => new (require('yazl').ZipFile)(), documentFontMetrics(multilingualFonts)) : await renderPdf(request, multilingualFonts);
      hashes.push(sha(rendered.bytes));
    }
  }

  expect(hashes).toEqual([
  "1988347e2994b3de8aacb1c7460101231155ec45b48188974314ed97e80da82c",
  "d280fb41f2cd084f948e20a0b502d0d839581525683593e473abac0adab19acb",
  "fcb9a0d1137dd76714b274933a8496c58cced5b6bb3dc58dc51082d76e238ca2",
  "f336542be78502245b4f9adfeb4072c329a186de29e344237905f682b44f8251"
]);
});

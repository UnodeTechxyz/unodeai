import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';

const paragraph = (value: string) => `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`;
const cell = (value: string) => `<w:tc>${paragraph(value)}</w:tc>`;
const table = `<w:tbl><w:tr>${cell('Currency')}${cell('¥ 円')}</w:tr></w:tbl>`;

export async function writeTaskDocx(file: string, clause: string, withTable = false, bodySuffix = ''): Promise<void> {
  const { ZipFile } = require('yazl');
  const zip = new ZipFile();
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const officeRelations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const relations = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const body = paragraph(clause) + bodySuffix
    + (withTable ? table + '<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/></w:sectPr>' : '');
  const headerType = withTable ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : '';
  zip.addBuffer(Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + headerType + '</Types>'), '[Content_Types].xml');
  zip.addBuffer(Buffer.from(`<Relationships xmlns="${relations}"><Relationship Id="rIdDocument" Type="${officeRelations}/officeDocument" Target="word/document.xml"/></Relationships>`), '_rels/.rels');
  zip.addBuffer(Buffer.from(`<w:document xmlns:w="${word}" xmlns:r="${officeRelations}"><w:body>${body}</w:body></w:document>`), 'word/document.xml');
  if (withTable) {
    zip.addBuffer(Buffer.from(`<w:hdr xmlns:w="${word}">${paragraph('Unrepresented header')}</w:hdr>`), 'word/header1.xml');
    zip.addBuffer(Buffer.from(`<Relationships xmlns="${relations}"><Relationship Id="rIdHeader" Type="${officeRelations}/header" Target="header1.xml"/></Relationships>`), 'word/_rels/document.xml.rels');
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(file));
}

export const docxInputs = ['a.docx', 'b.docx', 'terms.docx'];
export const docxClauses = ['Clause 4: payment in 15 days', 'Clause 4: payment in 30 days', 'Schedule 1'];

export async function writeTaskDocuments(root: string): Promise<void> {
  await Promise.all(docxInputs.map((name, index) => writeTaskDocx(path.join(root, name), docxClauses[index], index === 2)));
}

export function taskDocumentContract(files = docxInputs) {
  return {
    version: 1, objective: 'Compare the named source documents.', expected_deliverable: 'Compare the clauses with numbered references.',
    effects: { read_files: [], expected_file_effect: 'none' },
    inputs: files.map((file, index) => ({ input_id: `doc-${index}`, kind: 'workspacePath', path: file,
      purpose: 'Compare the source clauses.', required: true, freshness: 'current', provenance: { kind: 'workspace', source_refs: [] } })),
    constraints: [], dependencies: [],
    required_capabilities: { version: 1, capabilities: ['read'] }, execution_strategy: 'delegate-required',
  };
}

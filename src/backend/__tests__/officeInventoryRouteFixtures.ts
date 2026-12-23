import { build, type Metafile, type Plugin } from 'esbuild';
import { join, dirname } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { OfficeReader } from '../../office/OfficeReader';
import { OfficeEditor } from '../../office/OfficeEditor';
import { OfficeAttachmentQualifier } from '../../content/OfficeAttachmentQualifier';
import { temporaryFolder } from './pathSafetyFixtures';

// Test cleanup removes each worker file. Share the validated build bytes and give each fixture its own copy.
const workerBuilds = new Map<string, Promise<Uint8Array>>();

async function fixtureWorker(options: {
  prefix: string;
  entry: string;
  filename: string;
  validateGraph: (metafile: Metafile) => void;
  fault?: Plugin;
}) {
  const { prefix, entry, filename, validateGraph, fault } = options;
  const key = JSON.stringify([entry, fault?.name]);
  let bytes = workerBuilds.get(key);
  if (!bytes) {
    bytes = build({
      entryPoints: [entry], outfile: filename, bundle: true, write: false,
      platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', metafile: true,
      plugins: fault ? [fault] : [],
    }).then(result => {
      validateGraph(result.metafile);
      return result.outputFiles[0].contents;
    }).catch(error => {
      workerBuilds.delete(key);
      throw error;
    });
    workerBuilds.set(key, bytes);
  }

  const contents = await bytes;
  const worker = join(await temporaryFolder(prefix), filename);
  await writeFile(worker, contents);
  return worker;
}

export async function officeRouteReader() {
  const { assertOfficeInventoryWorkerBundleGraph } = await import('../../../scripts/office-inventory-worker-bundle.mjs');
  return new OfficeReader(await fixtureWorker({
    prefix: 'unode-office-route-worker-', entry: 'src/office/OfficeInventoryWorker.ts',
    filename: 'OfficeInventoryWorker.cjs', validateGraph: assertOfficeInventoryWorkerBundleGraph,
  }));
}
export async function officeRouteEditor(options: { corruptPictureXml?: boolean } = {}) {
  const { assertOfficeEditWorkerBundleGraph } = await import('../../../scripts/office-edit-worker-bundle.mjs');
  return new OfficeEditor(await fixtureWorker({
    prefix: 'unode-office-edit-worker-', entry: 'src/office/OfficeEditWorker.ts',
    filename: 'OfficeEditWorker.cjs', validateGraph: assertOfficeEditWorkerBundleGraph,
    fault: options.corruptPictureXml ? { name: 'fault-injected-picture-xml', setup(builder) {
      builder.onLoad({ filter: /OfficePicturePatch\.ts$/ }, async args => ({ contents: (await readFile(args.path, 'utf8'))
        .replace("const xml = chunks.join('');", "const xml = chunks.join('') + '<';"), loader: 'ts', resolveDir: dirname(args.path) }));
    } } : undefined,
  }));
}
export async function officeRouteAttachmentQualifier(options: { corruptSha?: boolean } = {}) {
  const { assertOfficeAttachmentTypeWorkerBundleGraph } = await import('../../../scripts/office-attachment-type-worker-bundle.mjs');
  return new OfficeAttachmentQualifier(await fixtureWorker({
    prefix: 'unode-office-type-worker-', entry: 'src/content/OfficeAttachmentTypeWorker.ts',
    filename: 'OfficeAttachmentTypeWorker.cjs', validateGraph: assertOfficeAttachmentTypeWorkerBundleGraph,
    fault: options.corruptSha ? { name: 'fault-injected-worker-receipt', setup(builder) {
      builder.onLoad({ filter: /OfficeAttachmentTypeWorker\.ts$/ }, async args => ({ contents: (await readFile(args.path, 'utf8'))
        .replace("sha256: digest.digest('hex')", "sha256: '0'.repeat(64)"), loader: 'ts', resolveDir: dirname(args.path) }));
    } } : undefined,
  }));
}
export async function officeRouteDocument() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="main" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Actual Office 名称</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
export function officeRouteParagraph(page: any) {
  return page.prepared_fragments.find((item: any) => item.kind === 'paragraph')?.record;
}

export function officeRouteWordText(body?: string) {
  const zip = new JSZip();
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const relations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const row = (content: string) => `<w:tbl><w:tr>${content}</w:tr></w:tbl>`;
  const cell = (text: string) => `<w:tc>${p(text)}</w:tc>`;
  body ??= Array.from({ length: 295 }, (_, index) => index === 24 ? row(cell('In the table')) : p(`Clause ${index + 1}`)).join('')
    + '<w:p><w:del w:id="17" w:author="Reviewer"><w:r><w:delText>Previous wording</w:delText></w:r></w:del><w:ins w:id="18" w:author="Reviewer"><w:r><w:t>Updated wording</w:t></w:r></w:ins></w:p>'
    + row('<w:trPr><w:ins w:id="19" w:author="Reviewer"/></w:trPr><w:tc>' + p('Inserted row') + row(cell('Nested in the inserted row')) + '</w:tc>');
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/header.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/></Types>');
  zip.file('_rels/.rels', `<Relationships xmlns="${packageRelations}"><Relationship Id="main" Type="${relations}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="${packageRelations}"><Relationship Id="header" Type="${relations}/header" Target="header.xml"/><Relationship Id="footnotes" Type="${relations}/footnotes" Target="footnotes.xml"/></Relationships>`);
  zip.file('word/document.xml', `<w:document xmlns:w="${word}" xmlns:r="${relations}"><w:body>${body}<w:sectPr><w:headerReference r:id="header"/><w:footerReference r:id="missing"/></w:sectPr></w:body></w:document>`);
  zip.file('word/header.xml', `<w:hdr xmlns:w="${word}">${p('Stored header')}</w:hdr>`);
  zip.file('word/footnotes.xml', `<w:footnotes xmlns:w="${word}"><w:footnote w:id="1">${p('Outside the supported stories')}</w:footnote></w:footnotes>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

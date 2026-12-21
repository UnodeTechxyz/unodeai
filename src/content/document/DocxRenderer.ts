import { createHash } from 'node:crypto';
import { DocumentFailure, type CanonicalDocumentRequest, type DocumentBlock,
  type DocumentRenderStats, type DocumentText } from './DocumentContracts';
import { documentFontHint } from './DocumentLanguage';
import { chartDrawing, chartLayout, chartPartXml, chartTable, chartWorkbookMembers, type ChartProjection } from './DocxChart';
import { checkDocxCharts } from './DocxChartCheck';
import { projectDocumentChart } from './DocumentChartProjection';
import { documentMetadataTitle } from './DocumentValidation';
import { DocumentFontProtocolFailure, type DocumentFontMetrics } from './DocumentFontMetrics';
import { DEFAULT_TABLE_HALF_POINTS, equalTablePlan, measureDocumentTable, tableBodyWidth, type DocumentTablePlan } from './DocumentTableLayout';
import { documentIndent, MARKDOWN_HEADING_SIZES } from './DocumentMarkdownLayout';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const esc = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function runs(text: readonly Readonly<DocumentText[number]>[], bold = false, size?: number,
  link?: (target: string) => string): string {
  return text.map(run => {
    const lang = esc(run.language); const family = esc(documentFontHint(run.language));
    const font = run.code ? 'Courier New' : 'Arial';
    const properties = `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${family}"/>`
      + `<w:lang w:val="${lang}" w:eastAsia="${lang}"/>${run.bold || bold ? '<w:b/>' : ''}${run.italic ? '<w:i/>' : ''}`
      + (run.href ? '<w:color w:val="0563C1"/><w:u w:val="single"/>' : '')
      + `${size ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : ''}</w:rPr>`;
    const content = `<w:r>${properties}${run.text.split('\n').map(value => value.split('\t')
      .map(part => `<w:t xml:space="preserve">${esc(part)}</w:t>`).join('<w:tab/>')).join('<w:br/>')}</w:r>`;
    return run.href && link ? `<w:hyperlink r:id="${link(run.href)}">${content}</w:hyperlink>` : content;
  }).join('');
}
function paragraph(content: string, properties = ''): string {
  return `<w:p><w:pPr>${properties}</w:pPr>${content}</w:p>`;
}

type PreparedChart = { projection: ChartProjection; workbook: Uint8Array };
/** Finite OOXML vocabulary. Relationships and all layout expressions are host-owned constants. */
export function docxPackageMembers(request: Pick<CanonicalDocumentRequest, 'template' | 'document'> & { path?: string },
  charts: ReadonlyMap<number, PreparedChart> = new Map(),
  authorTables: ReadonlyMap<number, DocumentTablePlan> = new Map()): Map<string, string | Uint8Array> {
  const { document: doc } = request;
  const width = doc.page === 'a4' ? 11906 : 12240;
  const height = doc.page === 'a4' ? 16838 : 15840;
  const bodyWidth = tableBodyWidth(doc.page);
  const headingBefore = request.template === 'contract-v1' ? 360 : 240;
  const links = new Map<string, string>();
  const link = (target: string) => {
    const id = links.get(target) ?? 'rIdLink' + (links.size + 1);
    links.set(target, id);
    return id;
  };
  const markedRuns = (text: DocumentText, bold?: boolean, size?: number) => runs(text, bold, size, link);
  const numbering = new Map<number, string>();
  const paragraphLayout = (block: Extract<DocumentBlock, { type: 'paragraph' | 'heading' | 'rule' }>) => {
    const { left, hanging } = documentIndent(block.indent);
    const marker = block.indent?.marker;
    const level = (block.indent?.listDepth ?? 1) - 1;
    if (marker && !numbering.has(marker.id)) {
      numbering.set(marker.id, `<w:abstractNum w:abstractNumId="${marker.id}"><w:multiLevelType w:val="multilevel"/>`
        + `<w:lvl w:ilvl="${level}"><w:start w:val="${marker.start}"/><w:numFmt w:val="${marker.number === undefined ? 'bullet' : 'decimal'}"/>`
        + `<w:lvlText w:val="${marker.number === undefined ? '•' : '%' + (level + 1) + '.'}"/><w:lvlJc w:val="left"/>`
        + `</w:lvl></w:abstractNum>`);
    }
    return (marker ? `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${marker.id}"/></w:numPr>` : '')
      + (block.type === 'rule' ? '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="666666"/></w:pBdr>' : '')
      + (left ? `<w:ind w:left="${left}"${hanging ? ` w:hanging="${hanging}"` : ''}/>` : '');
  };
  const renderTable = (headers: DocumentText[], rows: DocumentText[][], widths: number[], size?: number,
    markdown?: Extract<DocumentBlock, { type: 'table' }>) => {
    const left = documentIndent(markdown?.indent).left;
    const tableWidth = size || left ? widths.reduce((sum, width) => sum + width, 0) : bodyWidth;
    const row = (cells: DocumentText[], heading = false) => `<w:tr>${heading ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells.map((cell, i) =>
      `<w:tc><w:tcPr><w:tcW w:w="${widths[i]}" w:type="dxa"/></w:tcPr>${paragraph(markedRuns(cell, heading, size),
        markdown?.alignments ? `<w:jc w:val="${markdown.alignments[i]}"/>` : '')}</w:tc>`).join('')}</w:tr>`;
    const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(side => `<w:${side} w:val="single" w:sz="4" w:color="000000"/>`).join('');
    const padding = ['top', 'left', 'bottom', 'right'].map(side => `<w:${side} w:w="80" w:type="dxa"/>`).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="${tableWidth}" w:type="dxa"/>${left ? `<w:tblInd w:w="${left}" w:type="dxa"/>` : ''}<w:tblLayout w:type="fixed"/><w:tblBorders>${borders}</w:tblBorders><w:tblCellMar>${padding}</w:tblCellMar></w:tblPr>`
      + `<w:tblGrid>${widths.map(value => `<w:gridCol w:w="${value}"/>`).join('')}</w:tblGrid>${row(headers, true)}${rows.map(cells => row(cells)).join('')}</w:tbl>`;
  };
  const chartCount = doc.blocks.filter(block => block.type === 'chart').length;
  if (charts.size !== chartCount) throw new DocumentFailure('invalid-input');
  const layouts = new Map([...charts.values()].map(({ projection: p }) => [p.ordinal, chartLayout(p, bodyWidth, height - 2880)]));
  const renderBlock = (block: DocumentBlock, index: number): string => {
    switch (block.type) {
      case 'chart': {
        const prepared = charts.get(index);
        if (!prepared || prepared.projection.blockIndex !== index) throw new DocumentFailure('invalid-input', index);
        const p = prepared.projection;
        const table = chartTable(p, block, bodyWidth);
        let xml = paragraph(chartDrawing(p, bodyWidth, layouts.get(p.ordinal)!.height), '<w:keepNext/><w:keepLines/>');
        xml += p.captions.map((caption, i) => paragraph(runs(caption), (i < p.captions.length - 1 ? '<w:keepNext/>' : '') + '<w:keepLines/>')).join('');
        if (table) xml += renderTable(table.headers, table.rows, table.widths, 20);
        return xml;
      }
      case 'paragraph': return paragraph(markedRuns(block.content), paragraphLayout(block));
      case 'heading': return paragraph(markedRuns(block.content, true), `<w:pStyle w:val="Heading${block.level}"/>` + paragraphLayout(block));
      case 'rule': return paragraph('', paragraphLayout(block));
      case 'clause': return paragraph(`${runs(block.label)}<w:r><w:tab/></w:r>${runs(block.content)}`,
        '<w:ind w:left="720" w:hanging="720"/><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>');
      case 'page-break': return paragraph('<w:r><w:br w:type="page"/></w:r>');
      case 'table': {
        const plan = authorTables.get(index) ?? equalTablePlan(bodyWidth - documentIndent(block.indent).left, block.headers.length);
        return renderTable(block.headers, block.rows, plan.widths, plan.halfPoints === DEFAULT_TABLE_HALF_POINTS ? undefined : plan.halfPoints, block);
      }
      case 'signature': {
        let xml = '';
        for (let i = 0; i < block.parties.length; i += 2) {
          const parties = block.parties.slice(i, i + 2);
          const half = Math.floor(bodyWidth / parties.length);
          xml += `<w:tbl><w:tblPr><w:tblW w:w="${bodyWidth}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>`
            + parties.map(() => `<w:gridCol w:w="${half}"/>`).join('') + '</w:tblGrid><w:tr>'
            + parties.map(party => `<w:tc><w:tcPr><w:tcW w:w="${half}" w:type="dxa"/></w:tcPr>`
              + paragraph(runs(party.label, true), '<w:keepNext/><w:keepLines/>')
              + paragraph(party.name ? runs(party.name) : '<w:r><w:t>____________________</w:t></w:r>', '<w:keepLines/>') + '</w:tc>').join('')
            + '</w:tr></w:tbl>';
        }
        return xml;
      }
    }
  };
  const content = (doc.title ? paragraph(markedRuns(doc.title, false, 40), `<w:spacing w:after="240"/><w:jc w:val="${request.template === 'contract-v1' ? 'center' : 'left'}"/><w:keepNext/>`) : '')
    + (doc.subtitle ? paragraph(runs(doc.subtitle), '<w:keepNext/>') : '') + doc.blocks.map(renderBlock).join('');
  const sect = `<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/><w:footerReference w:type="default" r:id="rIdFooter"/>`
    + `<w:pgSz w:w="${width}" w:h="${height}"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="480" w:footer="480" w:gutter="0"/></w:sectPr>`;
  const style = (level: number, size: number) => `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/>`
    + `<w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:outlineLvl w:val="${level - 1}"/><w:spacing w:before="${headingBefore}" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const rels = (entries: Array<[string, string, string, 'External'?]>) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="${type}" Target="${esc(target)}"${mode ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;
  const extraStyles = doc.markdownBody ? MARKDOWN_HEADING_SIZES.slice(3).map((size, index) => style(index + 4, size * 2)).join('') : '';
  const markdownRelationships: Array<[string, string, string, 'External'?]> = [...links].map(([target, id]) => [id, `${R}/hyperlink`, target, 'External']);
  if (numbering.size) markdownRelationships.push(['rIdNumbering', `${R}/numbering`, 'numbering.xml']);
  const overrides = [
    ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
    ['word/styles.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml'],
    ['word/settings.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml'],
    ['word/header1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'],
    ['word/footer1.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'],
    ['docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
    ['docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
  ];
  if (numbering.size) overrides.push(['word/numbering.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml']);
  for (const { projection: p } of charts.values()) overrides.push([`word/charts/chart${p.ordinal}.xml`, 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml']);
  const members = new Map<string, string | Uint8Array>([
    ['[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${charts.size ? '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>' : ''}${overrides.map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`).join('')}</Types>`],
    ['_rels/.rels', rels([['rIdDocument', `${R}/officeDocument`, 'word/document.xml'], ['rIdCore', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'], ['rIdApp', `${R}/extended-properties`, 'docProps/app.xml']])],
    ['docProps/core.xml', `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"${doc.title ? '' : ' xmlns:dc="http://purl.org/dc/elements/1.1/"'}>${doc.title ? '' : `<dc:title>${esc(documentMetadataTitle(request))}</dc:title>`}<dcterms:created xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2000-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>`],
    ['docProps/app.xml', `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>UnodeAi</Application></Properties>`],
    ['word/document.xml', `${XML}<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${content}${sect}</w:body></w:document>`],
    ['word/styles.xml', `${XML}<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:line="300" w:lineRule="atLeast" w:after="120"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${style(1, 32)}${style(2, 26)}${style(3, 23)}${extraStyles}</w:styles>`],
    ['word/settings.xml', `${XML}<w:settings xmlns:w="${W}"/>`],
    ['word/_rels/document.xml.rels', rels([['rIdStyles', `${R}/styles`, 'styles.xml'], ['rIdSettings', `${R}/settings`, 'settings.xml'], ['rIdHeader', `${R}/header`, 'header1.xml'], ['rIdFooter', `${R}/footer`, 'footer1.xml'], ...[...charts.values()].map(({ projection: p }): [string, string, string] => [`rIdChart${p.ordinal}`, `${R}/chart`, `charts/chart${p.ordinal}.xml`]), ...markdownRelationships])],
    ['word/header1.xml', `${XML}<w:hdr xmlns:w="${W}">${paragraph(doc.header ? runs(doc.header, false, 18) : '')}</w:hdr>`],
    ['word/footer1.xml', `${XML}<w:ftr xmlns:w="${W}">${paragraph((doc.footer ? runs(doc.footer, false, 18) : '')
      + '<w:r><w:t xml:space="preserve"> </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple><w:r><w:t>/</w:t></w:r><w:fldSimple w:instr="NUMPAGES"><w:r><w:t>1</w:t></w:r></w:fldSimple>')}</w:ftr>`],
  ]);
  if (numbering.size) members.set('word/numbering.xml', `${XML}<w:numbering xmlns:w="${W}">${[...numbering.values()].join('')}`
    + [...numbering.keys()].map(id => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`).join('') + '</w:numbering>');
  for (const { projection: p, workbook } of charts.values()) {
    members.set(`word/charts/chart${p.ordinal}.xml`, chartPartXml(p, layouts.get(p.ordinal)!.categoryLabelInterval));
    members.set(`word/charts/_rels/chart${p.ordinal}.xml.rels`, rels([['rIdWorkbook', `${R}/package`, `../embeddings/chart${p.ordinal}.xlsx`]]));
    members.set(`word/embeddings/chart${p.ordinal}.xlsx`, workbook);
  }
  return members;
}

export interface DocumentZip {
  addBuffer(bytes: Buffer, name: string, options: { compress: false; mtime: Date; mode: number; forceDosTimestamp: true }): void;
  end(options: { forceZip64Format: false; comment: string }): void;
  outputStream: NodeJS.ReadableStream & { destroy(error?: Error): void };
  on(event: 'error', listener: (error: Error) => void): void;
}

async function writeZip(members: Map<string, string | Uint8Array>, makeZip: () => DocumentZip): Promise<Buffer> {
  const buffers = [...members].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, member]) => [name, typeof member === 'string' ? Buffer.from(member, 'utf8') : Buffer.from(member)] as const);
  const zip = makeZip();
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.on('error', () => { zip.outputStream.destroy(); reject(new DocumentFailure('worker-exit')); });
    zip.outputStream.on('error', () => reject(new DocumentFailure('worker-exit')));
    zip.outputStream.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    zip.outputStream.once('end', () => resolve(Buffer.concat(chunks)));
    for (const [name, bytes] of buffers) zip.addBuffer(bytes, name, { compress: false, mtime: new Date(2000, 0, 1, 0, 0, 0), mode: 0o100644, forceDosTimestamp: true });
    zip.end({ forceZip64Format: false, comment: '' });
  });
}

/** Dependency is injected by the isolated worker for both inner and outer packages. */
export async function renderDocx(request: Pick<CanonicalDocumentRequest, 'template' | 'document'> & { path?: string },
  makeZip: () => DocumentZip, metrics?: DocumentFontMetrics): Promise<{ bytes: Buffer; stats: DocumentRenderStats }> {
  const charts = new Map<number, PreparedChart>();
  for (const [index, block] of request.document.blocks.entries()) if (block.type === 'chart') {
    const projection = projectDocumentChart(block, index, charts.size + 1, request.document.language);
    const workbook = await writeZip(chartWorkbookMembers(projection), makeZip);
    charts.set(index, { projection, workbook });
  }
  const authorTables = new Map<number, DocumentTablePlan>();
  if (metrics) for (const [index, block] of request.document.blocks.entries()) {
    if (block.type !== 'table') continue;
    try {
      authorTables.set(index, await measureDocumentTable(block, tableBodyWidth(request.document.page) - documentIndent(block.indent).left, metrics));
    } catch (error) {
      if (error instanceof DocumentFontProtocolFailure || !(error instanceof DocumentFailure)
        || !['font-unavailable', 'font-embedding-restricted', 'font-resource-invalid', 'font-discovery-limit', 'font-budget',
          'unsupported-glyph', 'unsupported-text-layout', 'document-language-required', 'layout-unrepresentable'].includes(error.code)) throw error;
      // Word still serves editable tables when the optional PDF-compatible metrics cannot be obtained.
    }
  }
  const bytes = await writeZip(docxPackageMembers(request, charts, authorTables), makeZip);
  await checkDocxCharts(bytes, [...charts.values()].map(c => c.projection));
  const blocks = request.document.blocks;
  return { bytes, stats: { format: 'docx', template: request.template, blocks: blocks.length,
    headings: blocks.filter(block => block.type === 'heading').length,
    clauses: blocks.filter(block => block.type === 'clause').length, tables: blocks.filter(block => block.type === 'table').length,
    ...(charts.size ? { charts: charts.size } : {}),
    rendererRevision: 2, fontManifestDigest: createHash('sha256').update('docx-font-hints-v1').digest('hex') } };
}

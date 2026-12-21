import { createHash } from 'node:crypto';
import * as pdf from 'pdf-lib';
import { DocumentFailure,
  type CanonicalDocumentRequest, type DocumentRenderStats, type DocumentText } from './DocumentContracts';
import { admitDocumentLayout, admitDocumentText, isCjkLineBreakCluster, isDocumentLineBreak,
  violatesDocumentLineBoundary } from './DocumentLayoutAdmission';
import { clusterWidth, documentFontMetrics, type DocumentFontReader } from './DocumentFontMetrics';
import { currencyAmountInterior, documentTableQuantity, measureDocumentTable, tableBodyWidth, TABLE_CELL_PAD, type AuthorTable } from './DocumentTableLayout';
import { documentMetadataTitle } from './DocumentValidation';
import { drawChartMark, layoutPdfChart, pdfChartTable, type ChartMark } from './PdfChart';
import { bindSubsetPdfFontAdapter, positionedPdfGlyphs } from './PdfFontAdapter';
import { documentCodeText, documentCodeWidth, documentIndent, MARKDOWN_HEADING_SIZES } from './DocumentMarkdownLayout';

export type { DocumentFontSource as PdfFontSource, DocumentFontReader as PdfFontReader } from './DocumentFontMetrics';
interface Use {
  resource: string; embedded: pdf.PDFFont; adapter: ReturnType<typeof bindSubsetPdfFontAdapter>;
  units: number; ascent: number; descent: number; advance(text: string): number;
}
interface Atom { text: string; use: Use; width: number; cjkBreak: boolean; italic?: true; code?: true; href?: string }
interface Line { atoms: Atom[]; width: number; height: number; ascent: number; size: number }
interface Placed { line: Line; x: number; top: number }
interface Border { x: number; top: number; width: number; height: number }
type Placement = ({ kind: 'text' } & Placed) | ({ kind: 'border' } & Border) | ChartMark;
interface Page { placements: Placement[] }
const breakableSpace = /^[^\S\n\u00a0\u2007\u202f]$/;
/** Two-pass integer-twip layout and public PDF operators only. No paths, writes or native code. */
export async function renderPdf(request: CanonicalDocumentRequest, readFonts: DocumentFontReader) {
  const admitted = admitDocumentLayout(request.document);
  const issue = admitted.fields.flatMap(field => field.issues)[0];
  if (issue) throw new DocumentFailure(issue.code);
  const metrics = documentFontMetrics(readFonts);
  const document = await pdf.PDFDocument.create({ updateMetadata: false });
  document.setCreationDate(new Date('2000-01-01T00:00:00Z')); document.setModificationDate(new Date('2000-01-01T00:00:00Z'));
  document.setCreator('UnodeAi'); document.setProducer('UnodeAi document renderer 2'); document.setTitle(documentMetadataTitle(request));
  const uses = new Map<string, Use>(); const manifest: object[] = [];
  const loadFont = async (language: string, bold: boolean) => {
    const key = `${language}/${bold}`; const cached = uses.get(key); if (cached) return cached;
    if (uses.size >= 32) throw new DocumentFailure('font-budget');
    const style = bold ? 'bold' : 'regular';
    const { face, metadata, source, script, otLanguage, advance, units } = await metrics(language, bold);
    const adapter = bindSubsetPdfFontAdapter(face, new Uint8Array(source.bytes), metadata, script, otLanguage);
    document.registerFontkit(adapter.fontkit as any);
    const resource = `DF${uses.size}`; const embedded = await document.embedFont(source.bytes, { subset: true, customName: resource });
    const use = { resource, embedded, adapter, units, advance, ascent: face.ascent, descent: face.descent };
    if (![use.units, use.ascent, use.descent].every(Number.isFinite) || use.units <= 0) throw new DocumentFailure('font-resource-invalid');
    uses.set(key, use); manifest.push({ language, style, script, sha256: source.sha256, faceIndex: metadata.faceIndex,
      postscriptName: face.postscriptName, weightClass: metadata.weightClass, fsType: metadata.fsType, outlines: metadata.outlines });
    return use;
  };
  // A table can wrap several new language/style cells concurrently. Deduplicate their bindings and
  // keep the broker's one-read-in-flight contract without depending on filesystem completion order.
  const fontJobs = new Map<string, Promise<Use>>(); let fontTail: Promise<void> = Promise.resolve(); let fontFailure: unknown;
  const fonts = (language: string, bold: boolean): Promise<Use> => {
    const key = `${language}/${bold}`; const cached = uses.get(key); if (cached) return Promise.resolve(cached);
    const previous = fontJobs.get(key); if (previous) return previous;
    const pending = fontTail.then(() => { if (fontFailure) throw fontFailure; return loadFont(language, bold); });
    fontJobs.set(key, pending); fontTail = pending.then(() => undefined, error => { fontFailure = error; }); return pending;
  };
  const width = request.document.page === 'a4' ? 11906 : 12240;
  const height = request.document.page === 'a4' ? 16838 : 15840;
  const margin = 1440; const bodyWidth = tableBodyWidth(request.document.page);
  const wrapText = async (text: readonly DocumentText[number][], maxWidth: number, size: number, forceBold: boolean, fittedCell: boolean): Promise<Line[]> => {
    const admission = admitDocumentText(text); if (admission.issues.length) throw new DocumentFailure(admission.issues[0].code);
    const quantity = fittedCell ? documentTableQuantity(admission.clusters) : undefined;
    const currencyInterior = quantity ? undefined : currencyAmountInterior(admission.clusters);
    const atoms: Atom[] = [];
    for (const cluster of admission.clusters) {
      const use = await fonts(cluster.language, forceBold || cluster.bold);
      const value = cluster.code ? documentCodeText(cluster.text) : cluster.text;
      const advance = clusterWidth(use.advance(value), use.units, size * 2);
      const codeWidth = cluster.code ? documentCodeWidth(value, size * 2) : 0;
      atoms.push({ text: value, use, width: Math.max(advance, codeWidth),
        cjkBreak: isCjkLineBreakCluster(cluster), italic: cluster.italic, code: cluster.code, href: cluster.href });
    }
    const lines: Line[] = []; let start = 0;
    const line = (parts: Atom[]): Line => {
      const ascent = Math.max(Math.ceil(size * 16), ...parts.map(a => Math.ceil(a.use.ascent * size * 20 / a.use.units)));
      const descent = Math.max(0, ...parts.map(a => Math.ceil(-a.use.descent * size * 20 / a.use.units)));
      return { atoms: parts, width: parts.reduce((n, a) => n + a.width, 0), size, ascent, height: Math.max(300, ascent + descent) };
    };
    while (start < atoms.length) {
      if (fittedCell) {
        // A fitted span can fill the column exactly. Consume its separator at the wrap boundary.
        while (start < atoms.length && breakableSpace.test(atoms[start].text)
          && !(quantity && start >= quantity.numberEnd && start < quantity.end)) start++;
        if (start === atoms.length) break;
      }
      if (atoms[start].text === '\n') { lines.push(line([])); start++; continue; }
      let end = start; let used = 0; let wordBreak = -1;
      while (end < atoms.length && atoms[end].text !== '\n' && used + atoms[end].width <= maxWidth) {
        used += atoms[end].width;
        // Chinese/Japanese also wrap between clusters, including at Latin/CJK boundaries. A space-only
        // fallback jumps back to an earlier acronym and leaves most of a mixed-language line empty.
        if ((!quantity || end < quantity.start || end >= quantity.end)
          && !currencyInterior?.has(end + 1)
          && isDocumentLineBreak(atoms[end], atoms[end + 1])) wordBreak = end + 1;
        end++;
      }
      if (end === start) throw new DocumentFailure('layout-unrepresentable');
      if (quantity && start < quantity.numberEnd && end >= quantity.numberEnd && end < quantity.end) {
        // Keep as much authored spacing as fits with the number, and move the unit as a whole.
        while (end > quantity.numberEnd && !breakableSpace.test(atoms[end - 1].text)) end--;
      } else if (end < atoms.length && atoms[end].text !== '\n' && wordBreak > start
        && !(fittedCell && breakableSpace.test(atoms[end].text) && !currencyInterior?.has(end))) end = wordBreak;
      const greedy = end;
      while (end > start && violatesDocumentLineBoundary(atoms[end - 1].text, atoms[end]?.text)) end--;
      // v0.9.99: a run of punctuation longer than a line cannot honour the line-start/line-end rules anywhere;
      // break it where the line is full rather than refuse the document.
      if (end === start) end = greedy;
      lines.push(line(atoms.slice(start, end))); start = end;
      if (atoms[start]?.text === '\n') start++;
    }
    return lines.length ? lines : [line([])];
  };
  // v0.9.99: a layout may run more than once (footer reservation from the real page count), so each field is
  // shaped and wrapped once per width, size and weight. Lines are never mutated after wrapping.
  const wrapped = new WeakMap<readonly DocumentText[number][], Map<string, Promise<Line[]>>>();
  const wrap = (text: readonly DocumentText[number][], maxWidth: number, size = 10.5, forceBold = false, fittedCell = false): Promise<Line[]> => {
    let shapes = wrapped.get(text);
    if (!shapes) { shapes = new Map(); wrapped.set(text, shapes); }
    const key = `${maxWidth}/${size}/${forceBold}/${fittedCell}`; let lines = shapes.get(key);
    if (!lines) { lines = wrapText(text, maxWidth, size, forceBold, fittedCell); shapes.set(key, lines); }
    return lines;
  };
  const tableLayouts = new WeakMap<AuthorTable, ReturnType<typeof prepareTable>>();
  const bandHeight = (rows: Line[][], band: number) => Math.max(300, ...rows.map(lines => lines[band]?.height ?? 0));
  const tableHeaderHeight = (headers: Line[][]) =>
    Math.max(...headers.map(lines => lines.reduce((sum, line) => sum + line.height, 0))) + TABLE_CELL_PAD * 2;
  async function prepareTable(table: AuthorTable) {
    const { widths, halfPoints } = await measureDocumentTable(table, bodyWidth - documentIndent(table.indent).left, metrics);
    const wrapRow = (row: DocumentText[], bold = false) => Promise.all(row.map((cell, column) =>
      wrap(cell, widths[column] - TABLE_CELL_PAD * 2, halfPoints / 2, bold, true)));
    const headers = await wrapRow(table.headers, true);
    const firstRow = table.rows.length ? await wrapRow(table.rows[0]) : [];
    return { widths, headers, firstRow, wrapRow,
      openingHeight: tableHeaderHeight(headers) + (firstRow.length ? bandHeight(firstRow, 0) + TABLE_CELL_PAD * 2 : 0) };
  }
  const tableLayout = (table: AuthorTable) => {
    let prepared = tableLayouts.get(table);
    if (!prepared) { prepared = prepareTable(table); tableLayouts.set(table, prepared); }
    return prepared;
  };
  const headers = request.document.header ? await wrap(request.document.header, bodyWidth, 9) : [];
  const headerHeight = headers.reduce((sum, line) => sum + line.height, 0);
  const bodyTop = Math.max(margin, 480 + headerHeight + 240);
  const footerFor = (page: number, total: number) => wrap([...(request.document.footer ?? []),
    { text: ` ${page} / ${total}`, bold: false, language: request.document.language }], bodyWidth, 9);
  // How far a footer reaches above its last line's top; the body stops 240 twips above the footer's first line.
  const reach = (lines: Line[]) => lines.reduce((sum, line) => sum + line.height, 0) - lines.at(-1)!.height;

  /** v0.9.99: one pass of body layout for a given body bottom. No page or line ceiling: the document paginates. */
  const layout = async (bottom: number): Promise<Page[]> => {
    const body = bottom - bodyTop;
    if (body <= 0) throw new DocumentFailure('layout-unrepresentable');
    const pages: Page[] = []; let page!: Page; let y = bodyTop;
    const newPage = () => { page = { placements: [] }; pages.push(page); y = bodyTop; };
    // Keep a group on one page when it fits on one. A group taller than a whole page starts on a fresh page and
    // flows across pages instead of failing; only a single line that no empty page can hold is unrepresentable.
    const keep = (space: number) => { if (y + space > bottom && y > bodyTop) newPage(); };
    const place = (line: Line, x: number, top: number) => {
      if (x < margin || x + line.width > width - margin + 1 || top < bodyTop || top + line.height > bottom + 1) throw new DocumentFailure('layout-unrepresentable');
      page.placements.push({ kind: 'text', line, x, top });
    };
    const paragraph = (lines: Line[], x = margin) => {
      for (let i = 0; i < lines.length; i++) {
        const remaining = lines.length - i;
        keep(lines.slice(i, i + Math.min(2, remaining)).reduce((n, l) => n + l.height, 0));
        place(lines[i], x, y); y += lines[i].height;
      }
      y += 120;
    };
    type TextBlock = Extract<CanonicalDocumentRequest['document']['blocks'][number], { type: 'paragraph' | 'heading' }>;
    const paragraphBlock = (block: TextBlock) => {
      const size = block.type === 'heading' ? MARKDOWN_HEADING_SIZES[block.level - 1] : undefined;
      return wrap(block.content, bodyWidth - documentIndent(block.indent).left, size, block.type === 'heading');
    };
    const placeParagraphBlock = async (block: TextBlock, lines: Line[]) => {
      const { left, hanging } = documentIndent(block.indent);
      const marker = block.indent?.marker;
      if (marker) {
        const number = marker.number === undefined ? '•' : marker.number + '.';
        const labelLines = await wrap([{ text: number, language: request.document.language, bold: false }], hanging);
        if (labelLines.length !== 1) throw new DocumentFailure('layout-unrepresentable');
        const [label] = labelLines;
        keep(Math.max(label.height, lines.slice(0, 2).reduce((sum, line) => sum + line.height, 0)));
        place(label, margin + left - hanging, y);
      }
      paragraph(lines, margin + left);
    };
    newPage();
    if (request.document.title) {
      const title = await wrap(request.document.title, bodyWidth, 20);
      for (const line of title) { keep(line.height); place(line, request.template === 'contract-v1' ? margin + Math.floor((bodyWidth - line.width) / 2) : margin, y); y += line.height; } y += 240;
    }
    if (request.document.subtitle) paragraph(await wrap(request.document.subtitle, bodyWidth));
    let chartOrdinal = 0;
    for (let index = 0; index < request.document.blocks.length; index++) {
      const block = request.document.blocks[index];
      if (block.type === 'page-break') { newPage(); continue; }
      if (block.type === 'paragraph') await placeParagraphBlock(block, await paragraphBlock(block));
      if (block.type === 'rule') {
        keep(300);
        page.placements.push({ kind: 'segment', x: margin + documentIndent(block.indent).left, x2: width - margin,
          top: y + 120, top2: y + 120, color: '#666666', weight: 10 });
        y += 300;
      }
      if (block.type === 'heading') {
        const lines = await paragraphBlock(block);
        const next = request.document.blocks[index + 1];
        const following = next?.type === 'paragraph' ? await paragraphBlock(next)
          : next?.type === 'clause' ? await wrap(next.content, bodyWidth - 720) : [];
        let followingHeight = following.slice(0, 2).reduce((n, line) => n + line.height, 0);
        if (next?.type === 'table') followingHeight = (await tableLayout(next)).openingHeight;
        else if (next?.type === 'signature') followingHeight = 1440;
        const before = request.template === 'contract-v1' ? 360 : 240;
        keep(before + lines.reduce((n, l) => n + l.height, 0) + 120 + followingHeight);
        y += before;
        await placeParagraphBlock(block, lines);
      }
      if (block.type === 'clause') {
        const label = await wrap(block.label, 720); const content = await wrap(block.content, bodyWidth - 720);
        const labelHeight = label.reduce((n, l) => n + l.height, 0);
        if (labelHeight > body / 2) {
          // A label too long for its narrow column reflows above the clause text at full width.
          paragraph(await wrap(block.label, bodyWidth)); paragraph(content, margin + 720);
        } else {
          keep(Math.max(labelHeight, content.slice(0, 2).reduce((n, l) => n + l.height, 0)));
          const start = y; const labelPage = pages.length; let ly = start; for (const line of label) { place(line, margin, ly); ly += line.height; }
          paragraph(content, margin + 720); if (pages.length === labelPage) y = Math.max(y, ly + 120);
        }
      }
      let chartTable: Awaited<ReturnType<typeof pdfChartTable<Line>>> = undefined;
      if (block.type === 'chart') {
        try {
          const group = await layoutPdfChart(block, index, ++chartOrdinal, request.document.language, bodyWidth, wrap);
          if (group.height > body) throw new DocumentFailure('layout-unrepresentable', index);
          keep(group.height);
          for (const mark of group.marks) {
            if (mark.kind === 'segment') page.placements.push({ ...mark, x: mark.x + margin, top: mark.top + y, x2: mark.x2 + margin, top2: mark.top2 + y });
            else page.placements.push({ ...mark, x: mark.x + margin, top: mark.top + y });
          }
          for (const placed of group.lines) place(placed.line, margin + placed.x, y + placed.top);
          y += group.height;
          chartTable = await pdfChartTable(block, group.projection, bodyWidth, wrap);
        } catch (error) {
          if (error instanceof DocumentFailure && error.code === 'layout-unrepresentable') throw new DocumentFailure(error.code, index);
          throw error;
        }
      }
      const table = block.type === 'table' ? block : chartTable;
      if (table) {
        const fitted = block.type === 'table' ? await tableLayout(block) : undefined;
        const widths = fitted?.widths ?? chartTable!.widths;
        const pad = TABLE_CELL_PAD;
        const headers = fitted?.headers ?? await Promise.all(table.headers.map((cell, c) => wrap(cell, widths[c] - pad * 2, 10.5, true)));
        const headerHeight = tableHeaderHeight(headers);
        // A header row up to a third of the page repeats on every page of the table; a taller one flows once.
        const repeat = headerHeight <= body / 3;
        const row = (cells: Line[][], bandHeight: number) => {
          for (let c = 0; c < cells.length; c++) {
            const authorTable = block.type === 'table' ? block : undefined;
            const x = margin + documentIndent(authorTable?.indent).left + widths.slice(0, c).reduce((sum, w) => sum + w, 0);
            let top = y + pad;
            page.placements.push({ kind: 'border', x, top: y, width: widths[c], height: bandHeight });
            for (const line of cells[c]) {
              const gap = widths[c] - pad * 2 - line.width;
              const alignment = authorTable?.alignments?.[c];
              const offset = alignment === 'center' ? Math.floor(gap / 2) : alignment === 'right' ? gap : 0;
              place(line, x + pad + offset, top); top += line.height;
            }
          } y += bandHeight;
        };
        const header = () => { if (repeat) row(headers, headerHeight); };
        const flow = (lines: Line[][]) => {
          let band = 0; let fresh = false; const total = Math.max(...lines.map(value => value.length));
          while (band < total) {
            const heights = Array.from({ length: total - band }, (_, i) => bandHeight(lines, band + i));
            let count = 0; let rowHeight = pad * 2;
            while (count < heights.length && y + rowHeight + heights[count] <= bottom) rowHeight += heights[count++];
            if (!count) {
              // Not even one line of this row fits on a page that holds nothing else of it: truly unrepresentable.
              if (fresh) throw new DocumentFailure('layout-unrepresentable', index);
              newPage(); header(); fresh = true; continue;
            }
            // Equal-height line bands keep every column aligned even when fonts have different metrics.
            const sliced = lines.map(value => value.slice(band, band + count).map((line, i) => ({ ...line, height: heights[i] })));
            row(sliced, rowHeight); band += count; fresh = false;
            if (band < total) { newPage(); header(); fresh = true; }
          }
        };
        if (repeat) { keep(fitted?.openingHeight ?? headerHeight + 460); header(); } else { keep(headerHeight); flow(headers); }
        for (const [rowIndex, cells] of table.rows.entries()) {
          flow(fitted ? rowIndex === 0 ? fitted.firstRow : await fitted.wrapRow(cells)
            : await Promise.all(cells.map((cell, c) => wrap(cell, widths[c] - pad * 2))));
        }
        y += 120;
      }
      if (block.type === 'signature') {
        for (let i = 0; i < block.parties.length; i += 2) {
          const parties = block.parties.slice(i, i + 2); const slot = Math.floor(bodyWidth / parties.length);
          const lines = await Promise.all(parties.map(async party => [...await wrap(party.label, slot - 160, 10.5, true),
            ...await wrap(party.name ?? [{ text: '____________________', bold: false, language: request.document.language }], slot - 160)]));
          const space = Math.max(1440, ...lines.map(value => value.reduce((n, line) => n + line.height, 0)));
          if (space > body) {
            // Signature text longer than a page flows party by party instead of side by side.
            for (const value of lines) paragraph(value);
          } else {
            keep(space); for (let c = 0; c < lines.length; c++) { let top = y;
              for (const line of lines[c]) { place(line, margin + c * slot, top); top += line.height; } } y += space;
          }
        }
      }
    }
    return pages;
  };

  // v0.9.99: the footer reservation comes from the actual page count. Lay out, wrap every page's real footer, and
  // lay out again only if a footer reaches higher than the space reserved (more digits can wrap a long footer).
  let reserved = reach(await footerFor(1, 1));
  let pages: Page[] = []; let footers: Line[][] = [];
  for (let attempt = 0; ; attempt++) {
    pages = await layout(Math.min(height - margin, height - 960 - reserved - 240));
    footers = [];
    for (let i = 0; i < pages.length; i++) footers.push(await footerFor(i + 1, pages.length));
    const needed = Math.max(...footers.map(reach));
    if (needed <= reserved) break;
    // Each pass reserves at least as much as the last, so this settles within a few digit counts.
    if (attempt >= 8) throw new DocumentFailure('layout-unrepresentable');
    reserved = needed;
  }
  // Template fields are prepared before drawing; no font binding changes during the second pass.
  const draw = (target: pdf.PDFPage, placed: Placed) => {
    let x = placed.x / 20; const size = placed.line.size;
    let link: { href: string; start: number } | undefined;
    const flushLink = () => {
      if (!link || x <= link.start) return;
      const top = (height - placed.top) / 20;
      const annotation = document.context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [link.start, top - placed.line.height / 20, x, top],
        Border: [0, 0, 0], A: { S: 'URI', URI: pdf.PDFString.of(link.href.replace(/[\\()]/g, '\\$&')) },
      });
      target.node.addAnnot(document.context.register(annotation));
    };
    for (const atom of placed.line.atoms) {
      if (atom.href !== link?.href) {
        flushLink();
        link = atom.href ? { href: atom.href, start: x } : undefined;
      }
      const use = atom.use; const run = use.adapter.layout(atom.text);
      target.node.setFontDictionary(pdf.PDFName.of(use.resource), use.embedded.ref);
      const baseline = (height - placed.top - placed.line.ascent) / 20;
      const positions = positionedPdfGlyphs(run, use.embedded.encodeText(atom.text).asString(), use.units, size, x, baseline);
      if (atom.code && atom.width > 0) target.drawRectangle({ x, y: baseline - 2, width: atom.width / 20, height: size + 3,
        color: pdf.rgb(0.94, 0.94, 0.94), borderWidth: 0 });
      for (const glyph of positions) target.pushOperators(pdf.beginText(), pdf.setFontAndSize(pdf.PDFName.of(use.resource), size),
        pdf.setTextMatrix(1, 0, atom.italic ? 0.22 : 0, 1, glyph.x, glyph.y), pdf.showText(pdf.PDFHexString.of(glyph.cidHex)), pdf.endText());
      x += atom.width / 20;
    }
    flushLink();
  };
  for (let i = 0; i < pages.length; i++) {
    const target = document.addPage([width / 20, height / 20]);
    // Vector marks below text, preserving the original text-then-table-border order for chartless PDFs.
    for (const mark of pages[i].placements) if (mark.kind !== 'text' && mark.kind !== 'border') drawChartMark(target, mark, height);
    for (const placed of pages[i].placements) if (placed.kind === 'text') draw(target, placed);
    for (const box of pages[i].placements) if (box.kind === 'border') target.drawRectangle({ x: box.x / 20, y: (height - box.top - box.height) / 20,
      width: box.width / 20, height: box.height / 20, borderWidth: 0.5, borderColor: pdf.rgb(0, 0, 0) });
    let headerTop = 480;
    for (const line of headers) { draw(target, { line, x: margin, top: headerTop }); headerTop += line.height; }
    const lines = footers[i]; let footerTop = height - 960 - lines.reduce((sum, line) => sum + line.height, 0) + lines.at(-1)!.height;
    for (const line of lines) { draw(target, { line, x: margin, top: footerTop }); footerTop += line.height; }
  }
  const bytes = Buffer.from(await document.save({ useObjectStreams: false, addDefaultPage: false }));
  const charts = request.document.blocks.filter(block => block.type === 'chart').length;
  const stats: DocumentRenderStats = { format: 'pdf', template: request.template, blocks: request.document.blocks.length,
    headings: request.document.blocks.filter(block => block.type === 'heading').length,
    clauses: request.document.blocks.filter(block => block.type === 'clause').length, tables: request.document.blocks.filter(block => block.type === 'table').length,
    ...(charts ? { charts } : {}), pages: document.getPageCount(), rendererRevision: 2,
    fontManifestDigest: createHash('sha256').update(JSON.stringify({ fontkit: '2.0.4', pdfLib: '1.17.1', uses: manifest })).digest('hex') };
  return { bytes, stats, fontPlan: manifest };
}

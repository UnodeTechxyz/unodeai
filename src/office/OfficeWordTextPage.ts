import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { WorkbookJsonIndex } from '../content/WorkbookJsonIndex';
import { appendWorkbookJsonItem } from '../content/WorkbookJsonPage';
import { workbookOutputSize, type CellPosition, type PageBudget } from '../content/WorkbookPage';
import type { OfficeInventoryManifest, OfficeRecord } from './OfficeInventory';
import { projectOfficeRecord } from './OfficeInventoryPage';
import type { WordTextRevision, WordTextRevisionAt, WordView } from './word/WordRevisionViews';

interface WordTextParagraph {
  kind: 'paragraph'; id: string;
  record: { text: string; selector: { snapshot_ref: string; paragraph_ref: string }; joins_next_in_view?: true; revisions?: WordTextRevision[] };
}
interface WordTextFragment {
  kind: 'paragraph-fragment'; id: string; selector: WordTextParagraph['record']['selector'];
  encoding: 'text-utf8'; text: string; start_byte: number; end_byte: number; total_bytes: number; joins_next_in_view?: true;
  revisions?: WordTextRevision[];
}
type OtherRevision = OfficeRecord & { kind: 'revision' | 'revision-fragment' };

/** A Word text cursor's row is the projected paragraph ordinal, column is the story ordinal, and byte is the raw text offset. */
export function officeWordTextPage(directory: string, manifest: OfficeInventoryManifest, snapshot: string, prior: CellPosition | undefined,
  cursor: string, budget: PageBudget, view: WordView, storyRef: string | undefined) {
  const inventory = manifest.word_text;
  if (!inventory) throw new Error('invalid-office-index');
  const { stories, unsupported } = inventory;
  const other = view === 'markup' ? inventory.other : undefined;
  const otherColumn = stories.length + 1;
  const selected = storyRef === undefined ? 1 : stories.findIndex(story => story.ref === storyRef) + 1;
  if (!selected) throw new Error('unknown-word-story');
  const start = prior ?? { row: 1, column: selected, byte: 0 };
  const otherPage = other && start.column === otherColumn && storyRef === undefined ? other : undefined;
  const story = otherPage ? { ref: 'other-tracked-changes', label: 'Other tracked changes', state: 'available', views: undefined } : stories[start.column - 1];
  const lane = story?.views?.[view] ?? (otherPage && { start: otherPage.start, paragraphs: 0, omitted_paragraphs: 0, omitted_revision_rows: 0 });
  const rows = otherPage?.count ?? lane?.paragraphs ?? 0;
  if (!lane || !story || ![start.row, start.column, start.byte].every(Number.isSafeInteger) || start.byte < 0
    || start.row < 1 || start.row > Math.max(1, rows) || (storyRef !== undefined && start.column !== selected)
    || (!rows && start.byte)) throw new Error('invalid-cursor');
  if (!Number.isSafeInteger(budget.limit) || budget.limit < 1 || !Number.isSafeInteger(budget.reserved) || budget.reserved < 0) throw new Error('invalid-budget');

  const counts = { paragraphs: 0, omitted_paragraphs: 0, omitted_revision_rows: 0 };
  for (const { views } of stories) {
    counts.paragraphs += views[view].paragraphs;
    counts.omitted_paragraphs += views[view].omitted_paragraphs;
    counts.omitted_revision_rows += views[view].omitted_revision_rows;
  }
  const limited = manifest.gaps > 0 || unsupported.length > 0 || stories.some(story => story.state !== 'available');
  const nextStory = storyRef === undefined && start.column < stories.length + (other ? 1 : 0) ? { row: 1, column: start.column + 1, byte: 0 } : null;
  const positionAfter = (row: number) => row < lane.paragraphs ? { row: row + 1, column: start.column, byte: 0 } : nextStory;
  const page = { schema_version: 1, kind: 'docx' as const, format: 'text' as const, view, snapshot_ref: snapshot, source_sha256: manifest.sha256,
    delivery: 'prepared' as const, delivery_ref: `office-delivery-${randomUUID()}`,
    coverage: { text: 'stored-paragraphs', limited, unsupported }, ...(limited ? { notice: 'Some document content may be missing.' } : {}),
    summary: { ...counts, stories: stories.length,
      ...(view === 'markup' ? { revisions: inventory.revisions, revision_occurrences: inventory.revision_occurrences } : {}) },
    story: { ref: story.ref, label: story.label, state: story.state, paragraphs: lane.paragraphs,
      omitted_paragraphs: lane.omitted_paragraphs, omitted_revision_rows: lane.omitted_revision_rows },
    page: { label: 'No paragraphs in this story.', first_complete: null as number | null, last_complete: null as number | null, complete: 0,
      revisions: undefined as number | undefined, revision_occurrences: undefined as number | undefined },
    revision_summary: undefined as string | undefined, revision_notice: undefined as string | undefined,
    prepared_fragments: [] as Array<WordTextParagraph | WordTextFragment | OtherRevision>, next_cursor: cursor as string | null, remaining: start as CellPosition | null };
  const countRevisions = (otherRefs?: ReadonlyMap<string, number>) => {
    if (view !== 'markup') return;
    const annotations = page.prepared_fragments.flatMap(item => item.kind === 'paragraph' ? item.record.revisions ?? []
      : item.kind === 'paragraph-fragment' ? item.revisions ?? [] : []);
    const shown = otherRefs?.size ?? new Set(annotations.map(revision => revision.revision_ref)).size;
    page.page.revisions = shown;
    page.page.revision_occurrences = otherRefs ? [...otherRefs.values()].reduce((sum, count) => sum + count, 0) : annotations.length;
    page.revision_summary = `${page.summary.revisions} tracked changes in this document. ${shown} shown on this page.`;
    page.revision_notice = (otherRefs?.size || annotations.some(revision => !revision.inline_text)) ? 'Some changes have no inline text.' : undefined;
  };
  const fits = () => workbookOutputSize(JSON.stringify(page), budget) + budget.reserved <= budget.limit;
  const advance = (position: CellPosition | null) => { page.remaining = position; page.next_cursor = position ? cursor : null; };
  if (!rows) {
    if (story.state !== 'available') page.page.label = 'Story text unavailable.';
    advance(nextStory);
    countRevisions();
    if (!fits()) throw new Error('route-bound-too-small');
    return page;
  }

  const order = new WorkbookJsonIndex<number>(directory, 'word-text-order');
  try {
    const records = new WorkbookJsonIndex<OfficeRecord>(directory, 'inventory');
    try {
      if (otherPage) {
        page.page.label = 'Other tracked changes';
        const shown = new Map<string, number>();
        for (let row = start.row; row <= rows; row++) {
          const index = order.get(otherPage.start + row - 1);
          const item = index === undefined ? undefined : records.get(index);
          if (!item || item.kind !== 'revision') throw new Error('invalid-office-index');
          const offset = row === start.row ? start.byte : 0;
          const result = appendWorkbookJsonItem(page, item.kind, item.id, item.record, offset, budget, (end, total) => {
            if (end > offset) shown.set(item.id, Number(item.record.occurrences));
            else shown.delete(item.id);
            countRevisions(shown);
            advance(end < total ? { ...start, row, byte: end } : row < rows ? { ...start, row: row + 1, byte: 0 } : null);
          });
          if (result !== 'whole') break;
        }
        return page;
      }
      let continued: number | undefined;
      const markWholeRange = (first: number | null, last: number | null, complete: number) => {
        page.page = { ...page.page, first_complete: first, last_complete: last, complete, label: !complete && continued !== undefined
          ? `Paragraph ${continued} of ${lane.paragraphs} (continued)` : `Paragraphs ${first}–${last} of ${lane.paragraphs}` };
      };
      for (let row = start.row; row <= lane.paragraphs; row++) {
        const index = order.get(lane.start + row - 1);
        const stored = index === undefined ? undefined : records.get(index);
        if (!stored) throw new Error('invalid-office-index');
        const { id, record } = projectOfficeRecord(stored, view, true);
        if (typeof record.text !== 'string') throw new Error('invalid-office-index');
        const revisions = record.revisions as WordTextRevisionAt[] | undefined;
        const revisionsIn = (from: number, to: number) => {
          const shown = revisions?.filter(item => from <= item.byte && item.byte < to).map(({ byte, ...item }) => item);
          return shown?.length ? shown : undefined;
        };
        const selector = { snapshot_ref: snapshot, paragraph_ref: id };
        const joins = record.joins_next_in_view === true ? { joins_next_in_view: true as const } : {};
        const offset = row === start.row ? start.byte : 0;
        if (!offset) {
          const previous = page.page;
          page.prepared_fragments.push({ kind: 'paragraph', id, record: { text: record.text, selector, ...joins, revisions: revisionsIn(0, Infinity) } });
          markWholeRange(previous.first_complete ?? row, row, previous.complete + 1);
          advance(positionAfter(row));
          countRevisions();
          if (fits()) continue;
          page.prepared_fragments.pop(); page.page = previous;
          advance({ row, column: start.column, byte: 0 });
          countRevisions();
          if (page.prepared_fragments.length && fits()) break;
          if (page.prepared_fragments.length) throw new Error('route-bound-too-small');
        }

        const raw = Buffer.from(record.text, 'utf8');
        if (offset >= raw.length) throw new Error(offset ? 'invalid-cursor' : 'route-bound-too-small');
        const limit = Math.min(raw.length, offset + budget.limit * 4);
        const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.subarray(offset, limit), { stream: limit < raw.length });
        continued = row;
        markWholeRange(null, null, 0);
        const fragment: WordTextFragment = { kind: 'paragraph-fragment', id, selector, encoding: 'text-utf8', text: '',
          start_byte: offset, end_byte: offset, total_bytes: raw.length, ...joins };
        page.prepared_fragments.push(fragment);
        const setEnd = (end: number) => {
          if (end < decoded.length && decoded.charCodeAt(end - 1) >= 0xd800 && decoded.charCodeAt(end - 1) <= 0xdbff) end--;
          fragment.text = decoded.slice(0, end);
          fragment.end_byte = offset + Buffer.byteLength(fragment.text, 'utf8');
          fragment.revisions = revisionsIn(offset, fragment.end_byte);
          countRevisions();
          advance(fragment.end_byte === raw.length ? positionAfter(row) : { row, column: start.column, byte: fragment.end_byte });
        };
        // The terminal cursor is shorter. Try the final tail before searching the monotone nonterminal sizes.
        setEnd(decoded.length);
        if (fragment.end_byte === raw.length && fits()) continue;
        let low = 0;
        let high = decoded.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          setEnd(middle);
          if (fits()) low = middle;
          else high = middle - 1;
        }
        setEnd(low);
        if (fragment.end_byte === offset || !fits()) throw new Error('route-bound-too-small');
        break;
      }
      return page;
    } finally { records.close(); }
  } finally { order.close(); }
}

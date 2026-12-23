import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { WorkbookJsonIndex } from '../../content/WorkbookJsonIndex';
import { indexOfficePackage, type OfficeInventoryManifest, type OfficeRecord } from '../OfficeInventory';
import { projectOfficeRecord } from '../OfficeInventoryPage';
import type { WordReviewView } from './WordReviewViews';

export interface WordReviewCopy {
  text?: string;
  coverageLimits: string[];
}

/** Build the same paragraph index used by inspect_office from the pinned attachment, then render each chosen lane once. */
export async function extractWordReviewCopies(bytes: Buffer, sourceVersion: string, views: readonly WordReviewView[],
  copyLimit: number, expansionRatio: number, expansionFloor: number, current: () => boolean): Promise<Map<WordReviewView, WordReviewCopy>> {
  const directory = await mkdtemp(join(tmpdir(), 'unode-word-review-'));
  const source = join(directory, 'source.docx');
  const check = () => { if (!current()) throw new Error('word-review-source-unavailable'); };
  try {
    check();
    await writeFile(source, bytes, { flag: 'wx' });
    const inventory = await indexOfficePackage(source, directory, sourceVersion, expansionRatio, expansionFloor, check, true);
    if (inventory.kind !== 'docx' || inventory.sha256 !== sourceVersion || !inventory.word_text) return new Map();
    const order = new WorkbookJsonIndex<number>(directory, 'word-text-order');
    try {
      const records = new WorkbookJsonIndex<OfficeRecord>(directory, 'inventory');
      try {
        return new Map(views.map(view => [view, renderCopy(inventory, order, records, view, copyLimit, check)]));
      } finally { records.close(); }
    } finally { order.close(); }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function renderCopy(inventory: OfficeInventoryManifest, order: WorkbookJsonIndex<number>,
  records: WorkbookJsonIndex<OfficeRecord>, selection: WordReviewView, limit: number, check: () => void): WordReviewCopy {
  const view = selection === 'accepted' ? 'current' : selection;
  const { stories, unsupported, other } = inventory.word_text!;
  const coverageLimits = [...unsupported];
  if (inventory.gaps || stories.some(story => story.state !== 'available')) coverageLimits.push('Some Word elements could not be extracted.');
  let truncated = false;
  let retained = 0;
  const chunks: string[] = [];
  const append = (text: string) => {
    if (!text || truncated) return;
    const remaining = limit - retained;
    const length = Buffer.byteLength(text);
    if (length <= remaining) {
      chunks.push(text);
      retained += length;
      return;
    }
    // Do not split a UTF-8 character at the retained byte limit.
    const prefix = new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.from(text).subarray(0, remaining), { stream: true });
    chunks.push(prefix);
    truncated = true;
  };
  const recordAt = (offset: number) => {
    const index = order.get(offset);
    if (index === undefined) return undefined;
    return records.get(index);
  };
  for (const story of stories) {
    if (truncated) break;
    const lane = story.views[view];
    if (!lane.paragraphs) continue;
    if (story.ref !== 'body') append(`\n[${story.label}]\n`);
    let joinsNext = false;
    for (let i = 0; i < lane.paragraphs && !truncated; i++) {
      check();
      const record = recordAt(lane.start + i);
      if (!record) {
        coverageLimits.push('A Word paragraph was unavailable.');
        continue;
      }
      const projected = projectOfficeRecord(record, view, true).record;
      if (typeof projected.text !== 'string') {
        coverageLimits.push('A Word paragraph was unavailable.');
        continue;
      }
      append(projected.text);
      joinsNext = projected.joins_next_in_view === true;
      if (!joinsNext) append('\n');
    }
    if (joinsNext) append('\n');
  }
  if (view === 'markup' && other?.count && !truncated) {
    append('\n[Other tracked changes]\n');
    for (let i = 0; i < other.count && !truncated; i++) {
      check();
      const record = recordAt(other.start + i);
      if (record) append(JSON.stringify(record.record) + '\n');
      else coverageLimits.push('A tracked change was unavailable.');
    }
  }
  if (truncated) coverageLimits.push('The extracted text exceeded the retained size limit.');
  return { text: chunks.join(''), coverageLimits: [...new Set(coverageLimits)] };
}

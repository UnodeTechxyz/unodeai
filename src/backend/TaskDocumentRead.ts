import { createHash } from 'node:crypto';
import path from 'node:path';
import type { ReviewReadReceipt } from './ReviewEvidence';
import type { InputGrant, TaskAttemptCard, TaskWordView } from './TaskContract';
import type { ToolSpec } from './WorkspaceTools';
import { WORD_REVIEW_VIEWS } from '../office/word/WordReviewViews';

export const READ_TASK_DOCUMENT = 'read_task_document';
export const TASK_DOCUMENT_UNAVAILABLE = 'No text was returned for this input. The task document reader is unavailable in this conversation.';
export const TASK_DOCUMENT_CHANGED = 'This file changed. Start reading the current version from the first page.';
export const TASK_DOCUMENT_PAGED = 'This document is available in pages.';
export const TASK_DOCUMENT_COVERAGE = 'Some document content may be missing.';
export const TASK_DOCUMENT_READ_TITLE = 'The worker received the text this reader could extract from this version of the file.';

export const READ_TASK_DOCUMENT_SPEC: ToolSpec = {
  type: 'function',
  function: {
    name: READ_TASK_DOCUMENT,
    description: 'Read a numbered page from a document declared for this task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        input_id: { type: 'string', description: 'The declared input ID from the task card.' },
        offset: { type: 'integer', minimum: 0, description: 'Zero-based line offset. Omit for the first page.' },
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of lines to return.' },
        char_offset: { type: 'integer', minimum: 0, description: 'Continue a line at the character offset returned by the reader.' },
      },
      required: ['input_id'],
    },
  },
};

export function isTaskDocumentName(name: string): boolean {
  return path.extname(name).toLowerCase() === '.docx';
}

export function taskDocumentInputs(card: TaskAttemptCard | undefined): InputGrant[] {
  return card?.grants.filter(grant => isTaskDocumentName(grant.sourceRef)
    || card.documentAssetLabels?.[grant.inputId] !== undefined) ?? [];
}

export function taskDocumentLabel(card: TaskAttemptCard, grant: InputGrant): string {
  return (card.documentAssetLabels?.[grant.inputId] ?? path.basename(grant.sourceRef)).replace(/[\r\n\t]/g, ' ').slice(0, 256);
}

export function taskDocumentGuidance(
  card: TaskAttemptCard | undefined, tool?: string, fallback?: string, unavailable?: (inputId: string) => void,
): string | undefined {
  if (!card) return undefined;
  const inputs = taskDocumentInputs(card);
  if (!inputs.length) return undefined;
  return inputs.map(grant => {
    const label = taskDocumentLabel(card, grant);
    if (tool) {
      const word = grant.wordView;
      const size = word?.textBytes === undefined ? 'Size estimate unavailable.' : `Extracted text: ${word.textBytes} bytes.`;
      return `${label}: Use ${tool} with input ID ${grant.inputId}. Cite the numbered lines you used.`
        + (word ? ` ${size}${word.coverageLimits.length ? ' ' + TASK_DOCUMENT_COVERAGE : ''}` : '');
    }
    if (fallback && grant.kind === 'workspacePath' && !grant.resolvedContentAssetId) {
      return `${label}: Use ${fallback} with path ${JSON.stringify(grant.sourceRef)} and line_numbers: true. Cite the numbered lines you used.`;
    }
    unavailable?.(grant.inputId);
    return `${label}: ${TASK_DOCUMENT_UNAVAILABLE}`;
  }).join('\n');
}

export interface DocumentLineRange { first: number; last: number }
export interface DeliveredReadVersion {
  version: string;
  total: number;
  ranges: DocumentLineRange[];
  coverageLimits?: string[];
}
export interface TaskDocumentCitation extends DocumentLineRange {
  inputId: string;
  label: string;
  version: string;
}
export interface TaskDocumentReadStatus {
  inputId: string;
  label: string;
  status: 'Read not recorded' | 'Partly read' | 'Read' | 'Changed during reading' | 'Waiting for access' | 'Could not read' | 'Read not confirmed';
  versions: DeliveredReadVersion[];
  wordView?: TaskWordView;
}
export interface TaskDocumentEvidence {
  inputs: TaskDocumentReadStatus[];
  citations: TaskDocumentCitation[];
}

export interface ReviewDocumentDelivery {
  attemptId: string;
  required: number;
  delivered?: number;
}

export function parseReviewDocumentDelivery(value: unknown): ReviewDocumentDelivery | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { attemptId, required, delivered } = value as ReviewDocumentDelivery;
  if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 500
    || !Number.isSafeInteger(required) || required < 1 || required > MAX_PAGES
    || (delivered !== undefined && (!Number.isSafeInteger(delivered) || delivered < 0 || delivered > required))) return undefined;
  return { attemptId, required, ...(delivered !== undefined ? { delivered } : {}) };
}

export const TASK_DOCUMENT_UNCONFIRMED = 'UnodeAi could not verify that the text reached this conversation.';
const MAX_PAGES = 256;
export const TASK_DOCUMENT_PAGE_LIMIT_NOTE = `[no document citation: this attempt already holds ${MAX_PAGES} document page references, the limit.]`;
const DOCUMENT_STATUSES = ['Read not recorded', 'Partly read', 'Read', 'Changed during reading', 'Waiting for access', 'Could not read', 'Read not confirmed'] as const;

interface DocumentPage {
  reference: string;
  inputId: string;
  version: string;
  total: number;
  coverageLimits: string[];
  current(): boolean;
}
type DocumentPiece = DocumentPage & (
  { receipt: ReviewReadReceipt; checkReceipt(): boolean; fragment?: never }
  | { receipt?: never; fragment: { line: number; first: number; last: number; total: number } }
);

function mergeRanges(ranges: DocumentLineRange[], range: DocumentLineRange): DocumentLineRange[] {
  const merged: DocumentLineRange[] = [];
  for (const item of [...ranges, range].sort((a, b) => a.first - b.first)) {
    const previous = merged.at(-1);
    if (previous && item.first <= previous.last + 1) previous.last = Math.max(previous.last, item.last);
    else merged.push({ ...item });
  }
  return merged;
}

export function taskDocumentTextKey(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** One attempt's host records. Pending wire results retain a digest, never a copy of the source text. */
export class TaskDocumentReads {
  private readonly pending = new Map<string, DocumentPiece>();
  private readonly delivered = new Map<string, { inputId: string; version: string; receipt: ReviewReadReceipt }>();
  private readonly lineFragments = new Map<string, DocumentLineRange[]>();
  private nextReference = 1;

  constructor(private readonly onChange?: () => void) {}

  reference(): string | undefined {
    return this.pageLimitReached() ? undefined : `D${this.nextReference++}`;
  }

  pageLimitReached(): boolean { return this.nextReference > MAX_PAGES; }
  private readonly versions = new Map<string, Map<string, DeliveredReadVersion>>();
  private readonly encountered = new Map<string, string>();
  private readonly restartRequired = new Set<string>();
  private readonly status = new Map<string, TaskDocumentReadStatus['status']>();

  latestVersion(inputId: string): string | undefined { return this.encountered.get(inputId); }
  mustRestart(inputId: string): boolean { return this.restartRequired.has(inputId); }

  encounter(inputId: string, version: string): void {
    const previous = this.encountered.get(inputId);
    if (previous && previous !== version) {
      this.restartRequired.add(inputId);
      this.status.set(inputId, 'Changed during reading');
      this.onChange?.();
    }
    this.encountered.set(inputId, version);
  }

  unavailable(inputId: string, status: 'Could not read' | 'Waiting for access'): void {
    const previous = this.status.get(inputId);
    if (previous === status || previous === 'Read' || previous === 'Partly read') return;
    this.status.set(inputId, status);
    this.onChange?.();
  }

  prepare(output: string, page: DocumentPiece): void {
    if (this.pending.size + this.delivered.size >= MAX_PAGES) return;
    this.pending.set(taskDocumentTextKey(output), page);
    if (!this.status.has(page.inputId)) {
      this.status.set(page.inputId, 'Read not confirmed');
      this.onChange?.();
    }
  }

  reframe(original: string, output: string): void {
    const key = taskDocumentTextKey(original);
    const page = this.pending.get(key);
    if (!page) return;
    this.pending.delete(key);
    this.pending.set(taskDocumentTextKey(output), page);
  }

  discard(output: string): ReviewReadReceipt | undefined {
    const key = taskDocumentTextKey(output);
    const page = this.pending.get(key);
    if (!page) return undefined;
    this.pending.delete(key);
    return page.receipt;
  }

  deliver(output: string): void {
    const key = taskDocumentTextKey(output);
    const page = this.pending.get(key);
    if (!page || !page.current() || (page.receipt && (page.receipt.contentDigest !== page.version || !page.checkReceipt()))) return;
    this.pending.delete(key);
    const { inputId, version: digest, receipt } = page;
    let range: DocumentLineRange | undefined;
    if (receipt) {
      this.delivered.set(page.reference, { inputId, version: digest, receipt });
      range = { first: receipt.startLine, last: receipt.endLine };
    } else {
      const { line, first, last, total } = page.fragment;
      const key = JSON.stringify([inputId, digest, line]);
      const fragments = mergeRanges(this.lineFragments.get(key) ?? [], { first, last });
      if (fragments.length === 1 && fragments[0].first === 0 && fragments[0].last === total - 1) {
        this.lineFragments.delete(key);
        range = { first: line, last: line };
      } else {
        this.lineFragments.set(key, fragments);
      }
    }
    const versions = this.versions.get(page.inputId) ?? new Map<string, DeliveredReadVersion>();
    this.versions.set(page.inputId, versions);
    const version = versions.get(page.version) ?? { version: page.version, total: page.total, ranges: [],
      ...(page.coverageLimits.length ? { coverageLimits: page.coverageLimits } : {}) };
    if (range) version.ranges = mergeRanges(version.ranges, range);
    versions.set(page.version, version);
    if (this.latestVersion(page.inputId) === page.version) {
      if (range?.first === 1) this.restartRequired.delete(page.inputId);
      this.status.set(page.inputId, version.ranges.length === 1 && version.ranges[0].first === 1
        && version.ranges[0].last === version.total ? 'Read' : 'Partly read');
    }
    this.onChange?.();
  }

  evidence(card: TaskAttemptCard, reply: string): TaskDocumentEvidence | undefined {
    const inputs = taskDocumentInputs(card).map(grant => ({
      inputId: grant.inputId, label: taskDocumentLabel(card, grant),
      status: this.status.get(grant.inputId) ?? (grant.readAt ? 'Read not confirmed' : 'Read not recorded'),
      ...(grant.wordView ? { wordView: grant.wordView } : {}),
      versions: [...(this.versions.get(grant.inputId)?.values() ?? [])].map(version => ({
        ...version, ranges: version.ranges.map(range => ({ ...range })),
      })),
    }));
    if (!inputs.length) return undefined;
    const citations: TaskDocumentCitation[] = [];
    for (const match of reply.matchAll(/\[\[(D\d{1,4}):(\d{1,9})-(\d{1,9})\]\]/g)) {
      const [, id, from, to] = match;
      const page = this.delivered.get(id);
      const first = Number(from);
      const last = Number(to);
      if (!page || first > last || first < page.receipt.startLine || last > page.receipt.endLine) continue;
      const input = inputs.find(item => item.inputId === page.inputId);
      if (input && citations.length < MAX_PAGES && !citations.some(item => item.inputId === input.inputId
        && item.version === page.version && item.first === first && item.last === last)) {
        citations.push({ inputId: input.inputId, label: input.label, version: page.version, first, last });
      }
    }
    return { inputs, citations };
  }

  finish(): void { this.pending.clear(); this.lineFragments.clear(); }
}

export function legacyTaskDocumentEvidence(grants: InputGrant[]): TaskDocumentEvidence | undefined {
  const inputs = grants.filter(grant => isTaskDocumentName(grant.sourceRef)).map(grant => ({
    inputId: grant.inputId, label: path.basename(grant.sourceRef),
    status: grant.readAt ? 'Read not confirmed' as const : 'Read not recorded' as const, versions: [],
  }));
  return inputs.length ? { inputs, citations: [] } : undefined;
}

export function formatTaskDocumentEvidence(evidence: TaskDocumentEvidence, forModel = false): string[] {
  const read = evidence.inputs.filter(input => input.status === 'Read').length;
  const noun = evidence.inputs.some(input => input.wordView) ? 'document inputs' : 'files';
  const lines = [`${read} of ${evidence.inputs.length} ${noun} read`];
  for (const input of evidence.inputs) {
    lines.push(`${input.label} · ${input.status}`);
    if (input.status === 'Read not confirmed' && forModel) lines.push(TASK_DOCUMENT_UNCONFIRMED);
    if (input.wordView?.coverageLimits.length || input.versions.some(version => version.coverageLimits?.length)) lines.push(TASK_DOCUMENT_COVERAGE);
  }
  for (const citation of evidence.citations) {
    lines.push(`${citation.label} · lines ${citation.first}–${citation.last} · source version ${citation.version}`);
  }
  return lines;
}

/** Parse host metadata on ledger restore. Recheck the bounded shape and the citation's saved coverage. */
export function parseTaskDocumentEvidence(value: TaskDocumentEvidence | undefined, labelOf: (text: string) => string): TaskDocumentEvidence | undefined {
  if (!Array.isArray(value?.inputs) || !Array.isArray(value.citations)) return undefined;
  const inputs: TaskDocumentReadStatus[] = [];
  for (const input of value.inputs.slice(0, MAX_PAGES)) {
    if (!input || typeof input.inputId !== 'string' || typeof input.label !== 'string'
      || !DOCUMENT_STATUSES.includes(input.status) || !Array.isArray(input.versions)) continue;
    const versions: DeliveredReadVersion[] = [];
    for (const version of input.versions.slice(0, MAX_PAGES)) {
      if (!version || typeof version.version !== 'string' || !/^[a-f0-9]{64}$/.test(version.version)
        || !Number.isSafeInteger(version.total) || version.total < 1 || !Array.isArray(version.ranges)) continue;
      const ranges = version.ranges.slice(0, MAX_PAGES).filter(range => range && Number.isSafeInteger(range.first)
        && Number.isSafeInteger(range.last) && range.first > 0 && range.last >= range.first && range.last <= version.total)
        .map(range => ({ first: range.first, last: range.last }));
      const coverageLimits = Array.isArray(version.coverageLimits) ? version.coverageLimits.slice(0, 16)
        .filter(limit => typeof limit === 'string' && limit.length > 0).map(limit => labelOf(limit.slice(0, 256))) : [];
      if (ranges.length) versions.push({ version: version.version, total: version.total, ranges,
        ...(coverageLimits.length ? { coverageLimits } : {}) });
    }
    const storedView = input.wordView;
    const wordView = storedView && WORD_REVIEW_VIEWS.includes(storedView.view)
      && typeof storedView.sourceInputId === 'string' && /^[a-f0-9]{64}$/.test(storedView.sourceVersion)
      && Array.isArray(storedView.coverageLimits)
      ? { sourceInputId: storedView.sourceInputId.slice(0, 80), sourceVersion: storedView.sourceVersion, view: storedView.view,
        coverageLimits: storedView.coverageLimits.slice(0, 16).filter(limit => typeof limit === 'string').map(limit => labelOf(limit.slice(0, 256))),
        ...(Number.isSafeInteger(storedView.textBytes) && storedView.textBytes! >= 0 ? { textBytes: storedView.textBytes } : {}) } : undefined;
    inputs.push({ inputId: input.inputId.slice(0, 100), label: labelOf(input.label.slice(0, 256)), status: input.status, versions,
      ...(wordView ? { wordView } : {}) });
  }
  if (!inputs.length) return undefined;
  const citations = value.citations.slice(0, MAX_PAGES).flatMap(citation => {
    if (!citation || !Number.isSafeInteger(citation.first) || !Number.isSafeInteger(citation.last) || citation.first > citation.last) return [];
    const input = inputs.find(candidate => candidate.inputId === citation.inputId);
    const version = input?.versions.find(candidate => candidate.version === citation.version);
    return input && version?.ranges.some(range => range.first <= citation.first && range.last >= citation.last)
      ? [{ inputId: input.inputId, label: input.label, version: version.version, first: citation.first, last: citation.last }] : [];
  });
  return { inputs, citations };
}

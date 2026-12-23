// Text views of a revision-aware Word story: current (all revisions accepted), original (all rejected) and markup.
import { escapeMarkupAuthor, type WordParagraph, type WordRevisionItem, type WordStoryModel } from './WordRevisionModel';

export type WordView = 'current' | 'original' | 'markup';
export const WORD_VIEWS: readonly WordView[] = ['current', 'original', 'markup'];
export const isWordView = (value: unknown): value is WordView => typeof value === 'string' && (WORD_VIEWS as readonly string[]).includes(value);

/** Markup comment anchors use the inventory comment_ref (M#); an unknown comment id is shown by its stored id. */
export function wordParagraphText(paragraph: WordParagraph, view: WordView, commentRef: (id: string) => string | undefined = () => undefined): string {
  if (view === 'current') return paragraph.current;
  if (view === 'original') return paragraph.original;
  return paragraph.markup.map(token => typeof token === 'string' ? token : 'comment' in token
    ? commentAnchor(token.comment, commentRef) : `[${token.opening}${escapeMarkupAuthor(token.revision.author)}: ${token.mark ? '¶]' : ''}`).join('');
}

const commentAnchor = (id: string, reference: (id: string) => string | undefined) => `[#${reference(id) ?? 'id:' + id}]`;

export interface WordTextRevision {
  revision_ref: string;
  kind: WordRevisionItem['kind'];
  scope: WordRevisionItem['scope'];
  inline_text: boolean;
}
export interface WordTextRevisionAt extends WordTextRevision { byte: number }

/** Compact annotations identify only the markers actually included in a bounded text fragment. */
export function wordParagraphMarkup(paragraph: WordParagraph, commentRef: (id: string) => string | undefined,
  revisionRef: (item: WordRevisionItem) => string, scoped: readonly WordRevisionItem[], commentText: (id: string) => string | undefined) {
  let text = '';
  let byte = 0;
  const revisions: WordTextRevisionAt[] = [];
  const anchoredComments = new Set<string>();
  const append = (value: string) => { text += value; byte += Buffer.byteLength(value); };
  const mark = (item: WordRevisionItem, opening: string, suffix: string, inline: boolean, scope = item.scope) => {
    const ref = revisionRef(item);
    revisions.push({ revision_ref: ref, kind: item.kind, scope, inline_text: inline, byte });
    append(`[${opening}${escapeMarkupAuthor(item.author)} ${ref}${suffix}`);
  };
  for (const token of paragraph.markup) {
    if (typeof token === 'string') append(token);
    else if ('comment' in token) {
      append(commentAnchor(token.comment, commentRef));
      anchoredComments.add(token.comment);
    }
    else mark(token.revision, token.opening, token.mark ? ': ¶]' : ': ', !token.mark && !!token.revision.text);
  }
  for (const item of scoped) {
    const scope = item.propertyOwner ? 'property' : item.scope;
    append(' ');
    mark(item, '~', `: ${item.propertyOwner?.local ?? scope}]`, false, scope);
  }
  for (const id of anchoredComments) {
    const body = commentText(id);
    if (body) append(`\nComment ${commentRef(id)}: ${body}`);
  }
  return { text, revisions };
}

/** How a whole-document view treats this paragraph: a removed paragraph mark joins it to the next paragraph. */
export function wordParagraphLayout(paragraph: WordParagraph, view: WordView): { joinsNext: boolean; omitted: boolean } {
  if (view === 'markup') return { joinsNext: false, omitted: false };
  const removed = view === 'current' ? ['delete', 'move-from'] : ['insert', 'move-to'];
  return { joinsNext: !!paragraph.mark && removed.includes(paragraph.mark.kind), omitted: !!paragraph.row?.item && removed.includes(paragraph.row.item.kind) };
}

/** Paragraph texts of the whole story in one view, after paragraph-mark joins and table-row omissions. */
export function wordStoryText(model: WordStoryModel, view: WordView, commentRef?: (id: string) => string | undefined): string[] {
  const output: string[] = []; let carry: string | undefined;
  for (const paragraph of model.paragraphs) {
    const layout = wordParagraphLayout(paragraph, view); if (layout.omitted) continue;
    const text = (carry ?? '') + wordParagraphText(paragraph, view, commentRef);
    if (layout.joinsNext) { carry = text; continue; }
    carry = undefined; output.push(text);
  }
  if (carry !== undefined) output.push(carry);
  return output;
}

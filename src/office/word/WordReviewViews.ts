export const WORD_REVIEW_VIEWS = ['accepted', 'original', 'markup'] as const;
export type WordReviewView = typeof WORD_REVIEW_VIEWS[number];

export const WORD_REVIEW_LABELS: Record<WordReviewView, string> = {
  accepted: 'Accepted',
  original: 'Original',
  markup: 'Markup with authors',
};

export function parseWordReviewViews(value: unknown): WordReviewView[] | undefined {
  if (!Array.isArray(value) || value.length > WORD_REVIEW_VIEWS.length
    || !value.every(item => WORD_REVIEW_VIEWS.includes(item))) return undefined;
  const views = new Set<WordReviewView>(value);
  return views.size === value.length ? [...views] : undefined;
}

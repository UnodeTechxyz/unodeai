import type { DocumentIndent } from './DocumentContracts';

export const MAX_WORD_LIST_DEPTH = 9;
export const LIST_GUTTER = 540;
export const MARKDOWN_HEADING_SIZES = [16, 13, 11.5, 11, 10.5, 10.5] as const;

export const documentCodeText = (text: string) => text === '\t' ? '    ' : text;

export function documentCodeWidth(text: string, halfPoints: number): number {
  return text === '\n' ? 0 : Math.ceil(halfPoints * 6) * Array.from(text).length;
}

export function documentIndent(indent?: DocumentIndent): { left: number; hanging: number } {
  if (!indent) return { left: 0, hanging: 0 };
  return { left: indent.quotes * 360 + (indent.listOffset ?? indent.listDepth * LIST_GUTTER),
    hanging: indent.marker?.gutter ?? 0 };
}

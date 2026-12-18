import { createHash } from 'node:crypto';
import { DocumentFailure } from './DocumentContracts';
import { fontSourceSelector, selectDocumentFontFace, type PublicFontkit } from './FontFaceSelection';
import { bindDocumentFontLayout } from './PdfFontAdapter';
import { FONT_RESOURCE_LIMITS } from './FontEmbeddingPolicy';

/** An invalid worker exchange is fatal even where document metrics are optional. */
export class DocumentFontProtocolFailure extends DocumentFailure {
  constructor() { super('font-resource-invalid'); }
}

export interface DocumentFontSource { bytes: ArrayBuffer; sha256: string; family: string; postscriptName?: string }
export type DocumentFontStyle = 'regular' | 'bold';
export type DocumentFontReader = (language: string, style: DocumentFontStyle) => Promise<DocumentFontSource[]> | AsyncIterable<DocumentFontSource>;

const scriptFor = (language: string) => /^ko(?:-|$)/.test(language) ? ['hang', 'KOR']
  : /^ja(?:-|$)/.test(language) ? ['hani', 'JAN'] : /^zh-Hans(?:-|$)/.test(language) ? ['hani', 'ZHS']
    : /^zh-Hant(?:-|$)/.test(language) ? ['hani', 'ZHT'] : ['latn', /^fr(?:-|$)/.test(language) ? 'FRA' : /^es(?:-|$)/.test(language) ? 'ESP' : 'ENG'];

export function clusterWidth(advance: number, units: number, halfPoints: number): number {
  return Math.round(advance * halfPoints * 10 / units);
}

/** Job-local face and cluster measurements, with one ordered font read in flight. */
export function documentFontMetrics(readFonts: DocumentFontReader, format: 'pdf' | 'docx' = 'pdf') {
  const load = async (language: string, style: DocumentFontStyle) => {
    const fontkit = require('fontkit') as PublicFontkit;
    let lastFailure: DocumentFailure | undefined;
    for await (const source of await readFonts(language, style)) {
      const bytes = new Uint8Array(source.bytes);
      if (createHash('sha256').update(bytes).digest('hex') !== source.sha256) throw new DocumentFailure('font-resource-changed');
      let selected: ReturnType<typeof selectDocumentFontFace>;
      let units: number;
      try {
        selected = selectDocumentFontFace(fontkit, bytes, { ...fontSourceSelector(source), style });
        units = selected.face.unitsPerEm;
      } catch (error) {
        if (format === 'docx' && !(error instanceof DocumentFailure)) throw new DocumentFailure('font-resource-invalid');
        if (!(error instanceof DocumentFailure) || (error.code !== 'font-unavailable'
          && !(source.postscriptName && ['font-resource-invalid', 'font-embedding-restricted'].includes(error.code)))) throw error;
        if (error.code === 'font-embedding-restricted') lastFailure = error;
        continue;
      }
      const [script, otLanguage] = scriptFor(language);
      const { face } = selected;
      const layout = bindDocumentFontLayout(face, script, otLanguage);
      if (!Number.isFinite(units) || units <= 0) throw new DocumentFailure('font-resource-invalid');
      const advances = new Map<string, number>();
      const advance = (text: string) => {
        if (text === '\n') return 0;
        const cached = advances.get(text);
        if (cached !== undefined) return cached;
        let width: number;
        try { width = layout(text).positions.reduce((sum, position) => sum + position.xAdvance, 0); }
        catch (error) {
          if (format === 'docx' && !(error instanceof DocumentFailure)) throw new DocumentFailure('unsupported-glyph');
          throw error;
        }
        // Keep common clusters hot without retaining every distinct cluster in a large document.
        if (advances.size < 1024) advances.set(text, width);
        return width;
      };
      return { ...selected, source, script, otLanguage, units, advance };
    }
    throw lastFailure ?? new DocumentFailure('font-unavailable');
  };
  const fonts = new Map<string, ReturnType<typeof load>>();
  let selectedProfiles = 0;
  let tail: Promise<void> = Promise.resolve();
  return (language: string, bold: boolean) => {
    const key = `${language}/${bold}`;
    const previous = fonts.get(key);
    if (previous) return previous;
    const pending = tail.then(async () => {
      if (selectedProfiles >= FONT_RESOURCE_LIMITS.instances) throw new DocumentFailure('font-budget');
      const selected = await load(language, bold ? 'bold' : 'regular');
      selectedProfiles++;
      return selected;
    });
    fonts.set(key, pending);
    tail = pending.then(() => undefined, () => undefined);
    return pending;
  };
}

export type DocumentFontMetrics = ReturnType<typeof documentFontMetrics>;
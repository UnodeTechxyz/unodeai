import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { platformSystemFontCandidates, type SystemFontDiscovery } from '../SystemFontPlatform';

it('P2 audit F4: Windows font locations and candidate order stay unchanged', () => {
  const root = path.win32.join(path.win32.sep, 'Windows'); const fonts = path.win32.join(root, 'Fonts');
  const pairs = [
    ['en', ['arial.ttf', 'segoeui.ttf'], ['arialbd.ttf', 'segoeuib.ttf']],
    ['zh-Hans', ['msyh.ttc'], ['msyhbd.ttc']], ['zh-Hant', ['msjh.ttc'], ['msjhbd.ttc']],
    ['ja', ['YuGothR.ttc', 'meiryo.ttc'], ['YuGothB.ttc', 'meiryob.ttc']], ['ko', ['malgun.ttf'], ['malgunbd.ttf']],
  ] as const;
  for (const [language, regular, bold] of pairs) for (const [style, names] of [['regular', regular], ['bold', bold]] as const)
    expect(platformSystemFontCandidates(language, style, 'win32', { WINDIR: root }).map(candidate => candidate.file)).toEqual(names.map(name => path.win32.join(fonts, name)));
  expect(platformSystemFontCandidates('zh-Hans', 'regular', 'win32', { SystemRoot: root })[0]).toMatchObject({ family: 'Microsoft YaHei', file: path.win32.join(fonts, 'msyh.ttc') });
  expect(platformSystemFontCandidates('en', 'regular', 'win32', {})).toEqual([]);
  expect(platformSystemFontCandidates('en', 'regular', 'win32', { WINDIR: 'Windows' })).toEqual([]);
});

function withFonts(run: (root: string, put: (name: string, ...folders: string[]) => string) => void) {
  const root = mkdtempSync(path.join(tmpdir(), 'unode-platform-fonts-'));
  try {
    run(root, (name, ...folders) => {
      const directory = path.join(root, ...folders); mkdirSync(directory, { recursive: true });
      const file = path.join(directory, name); writeFileSync(file, 'fixture'); return file;
    });
  } finally {
    if (path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) || !path.basename(root).startsWith('unode-platform-fonts-')) throw new Error('Invalid fixture cleanup path');
    rmSync(root, { recursive: true, force: true });
  }
}

it('finds Linux aliases in nested font roots and preserves weights and CJK region selection without fontconfig', () => withFonts((root, put) => {
  for (const weight of ['Regular', 'Bold']) {
    put(`NotoSansCJK-${weight}.ttc`, 'opentype', 'noto'); put(`LiberationSans-${weight}.ttf`, 'truetype', 'liberation');
    put(`NotoSans-${weight}.ttf`, 'truetype', 'noto');
  }
  put('DejaVuSans.ttf', 'truetype', 'dejavu'); put('DejaVuSans-Bold.ttf', 'truetype', 'dejavu'); put('DroidSansFallback.ttf');
  const discovery: SystemFontDiscovery = {};
  for (const [style, weight] of [['regular', 'Regular'], ['bold', 'Bold']] as const) {
    for (const [tag, region] of [['zh-CN', 'SC'], ['zh-TW', 'TC'], ['ja-JP', 'JP'], ['ko-KR', 'KR']]) {
      expect(platformSystemFontCandidates(tag, style, 'linux', {}, [root], discovery)).toEqual([{
        file: path.join(root, 'opentype', 'noto', `NotoSansCJK-${weight}.ttc`), family: `Noto Sans CJK ${region}`, style, postscriptName: `NotoSansCJK${region.toLowerCase()}-${weight}`,
      }]);
    }
    for (const tag of ['en', 'fr', 'es']) expect(platformSystemFontCandidates(tag, style, 'linux', {}, [root], discovery).map(c => c.family)).toEqual(['Noto Sans', 'DejaVu Sans', 'Liberation Sans']);
  }
  expect(discovery.files).toHaveLength(9);
}));

it('finds macOS named faces, Unicode filenames and Songti before Heiti, never PingFang or Black', () => withFonts((root, put) => {
  const songti = put('Songti.ttc', 'Supplemental'); const heitiLight = put('STHeiti Light.ttc'); const heitiMedium = put('STHeiti Medium.ttc');
  const w3 = put('\u30d2\u30e9\u30ae\u30ce W3.ttc'); const w6 = put('\u30d2\u30e9\u30ae\u30ce W6.ttc');
  const apple = put('AppleSDGothicNeo.ttc'); const arial = put('Arial.ttf', 'Supplemental'); const arialBold = put('Arial Bold.ttf', 'Supplemental');
  put('PingFang.ttc');
  for (const [tag, region] of [['zh-Hans', 'SC'], ['zh-Hant', 'TC']]) {
    const candidates = (style: 'regular' | 'bold') => platformSystemFontCandidates(tag, style, 'darwin', {}, [root]);
    expect(candidates('regular').map(c => [c.file, c.postscriptName])).toEqual([[songti, `STSongti-${region}-Regular`], [heitiLight, `STHeiti${region}-Light`]]);
    expect(candidates('bold').map(c => [c.file, c.postscriptName])).toEqual([[songti, `STSongti-${region}-Bold`], [heitiMedium, `STHeiti${region}-Medium`]]);
  }
  for (const [style, names] of [['regular', [w3, apple, arial]], ['bold', [w6, apple, arialBold]]] as const)
    for (const [index, tag] of ['ja', 'ko', 'en'].entries()) expect(platformSystemFontCandidates(tag, style, 'darwin', {}, [root])[0].file).toBe(names[index]);
  expect(platformSystemFontCandidates('en', 'regular', 'darwin', {}, [path.join(root, 'missing')])).toEqual([]);
}));

it('uses a bounded directory depth and entry count, not arbitrary recursive scanning', () => withFonts((root, put) => {
  put('Arial.ttf', 'a', 'b', 'c', 'd', 'e');
  expect(platformSystemFontCandidates('en', 'regular', 'darwin', {}, [root])).toEqual([]);
  for (let i = 0; i < 4096; i++) put(`entry-${i}`);
  expect(() => platformSystemFontCandidates('en', 'regular', 'darwin', {}, [root])).toThrow('font-discovery-limit');
}));

it('retains ordered candidates on truncation and shares the partial inventory across profiles', () => withFonts((root, put) => {
  const first = put('DejaVuSans.ttf', 'first');
  const second = put('LiberationSans-Regular.ttf', 'first');
  // Overflow inside a nested directory, then ensure the subsequent root is never enumerated.
  for (let i = 0; i < 4096; i++) put(`entry-${i}`, 'large', 'nested');
  const missed = put('NotoSans-Regular.ttf', 'last');
  const roots = ['first', 'large', 'last'].map(name => path.join(root, name));
  const discovery: SystemFontDiscovery = {};
  expect(platformSystemFontCandidates('en', 'regular', 'linux', {}, roots, discovery).map(c => c.file)).toEqual([first, second]);
  expect(discovery).toEqual({ files: [first, second], truncated: true });
  expect(() => platformSystemFontCandidates('ja', 'regular', 'linux', {}, roots, discovery)).toThrow('font-discovery-limit');
  expect(platformSystemFontCandidates('fr', 'regular', 'linux', {}, [path.dirname(missed)], discovery).map(c => c.file)).toEqual([first, second]);
}));

it('generator and editor both use the single platform adapter', () => {
  for (const file of [path.join(__dirname, '..', '..', 'pdf', 'PdfEditor.ts'), path.join(__dirname, '..', '..', '..', 'content', 'document', 'DocumentRenderer.ts')]) {
    const source = readFileSync(file, 'utf8');
    expect(source).not.toMatch(/WINDIR|SystemRoot|[A-Za-z]:\\/); expect(source).toContain('platformSystemFontCandidates');
  }
});

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { DocumentRenderer } from '../DocumentRenderer';
import { renderPdf } from '../PdfRenderer';
import { validateDocumentRequest } from '../DocumentValidation';
import { pdfTestFont } from './pdfTestFont';

const chinese = '降低制作和改版门槛，有机会把此前做不起的频率变成可购买的需求。';
const fonts = async (_language: string, style: 'regular' | 'bold') => {
  const bytes = Uint8Array.from(pdfTestFont(style === 'bold', chinese + '中文广告是用户判断创造的新需求企业直接付费（），。')).buffer;
  return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
};
const request = (blocks: unknown[]) => validateDocumentRequest({ schema_version: 1, path: 'mixed.pdf',
  format: 'pdf', template: 'report-v1', document: { language: 'zh-Hans', blocks } });
const render = (blocks: unknown[]) => renderPdf(request(blocks), fonts);

// Read physical baselines from the actual PDF, rather than asserting a wrapping helper's own output.
async function bodyLines(bytes: Buffer): Promise<string[]> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const reader = await getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false }).promise;
  try {
    const lines: string[] = [];
    for (let page = 1; page <= reader.numPages; page++) {
      const byBaseline = new Map<number, string>();
      const content = await (await reader.getPage(page)).getTextContent({ disableNormalization: true });
      for (const item of content.items) {
        if (!('str' in item) || item.transform[5] <= 72) continue; // Exclude the page-number footer.
        const baseline = Math.round(item.transform[5] * 1000);
        byBaseline.set(baseline, (byBaseline.get(baseline) ?? '') + item.str);
      }
      lines.push(...byBaseline.values());
    }
    return lines;
  } finally { await reader.destroy(); }
}
const compact = (value: string) => value.replace(/\s/g, '');

describe('mixed Chinese and Latin text in the direct PDF renderer', () => {
  it('fills a Chinese paragraph after an English acronym instead of wrapping back to its space', async () => {
    const value = '用户判断，AI ' + chinese.repeat(4) + ' IAB ' + chinese.repeat(2);
    const lines = await bodyLines((await render([{ type: 'paragraph', content: [{ text: value }] }])).bytes);
    // The synthetic font is 5.25 pt per cluster: an A4 body line holds 85 clusters.
    expect(lines[0].length).toBeGreaterThanOrEqual(80);
    expect(compact(lines.join(''))).toBe(compact(value));
    expect(lines.some(line => line.trim() === 'AI' || line.trim() === 'IAB')).toBe(false);
  });

  it('keeps the list number and bold mixed-language heading together across style and language runs', async () => {
    const runs = [{ text: '3. ' }, { text: 'AI', language: 'en' },
      { text: ' 广告是' }, { text: 'AI', language: 'en' }, { text: '创造的新需求'.repeat(12) }];
    const lines = await bodyLines((await render([{ type: 'heading', level: 1, content: runs }])).bytes);
    expect(lines[0].length).toBeGreaterThanOrEqual(50);
    expect(lines[0]).toContain('3. AI 广告是AI');
    expect(compact(lines.join(''))).toBe(compact(runs.map(run => run.text).join('')));
  });

  it('wraps before a Latin word that does not fit, even when its bold/language run changes inside the word', async () => {
    const runs = [{ text: '中'.repeat(70) + ' ' }, { text: 'inter', language: 'en', bold: true },
      { text: 'nationalization', language: 'en' }, { text: ' ' + chinese.repeat(3) }];
    const lines = await bodyLines((await render([{ type: 'paragraph', content: runs }])).bytes);
    expect(lines[0].trimEnd()).toBe('中'.repeat(70));
    expect(lines[1]).toContain('internationalization');
    expect(compact(lines.join(''))).toBe(compact(runs.map(run => run.text).join('')));
  });

  it('retains explicit newlines and Chinese punctuation rules while using the available line width', async () => {
    const value = 'AI ' + '中'.repeat(82) + '，' + '中'.repeat(83) + '（广告）\n用户判断，IAB ' + chinese.repeat(3);
    const lines = await bodyLines((await render([{ type: 'paragraph', content: [{ text: value }] }])).bytes);
    expect(lines[0].length).toBeGreaterThanOrEqual(80);
    expect(lines.every(line => !/^[，。！？；：、）》】」』]/.test(line))).toBe(true);
    expect(lines.every(line => !/[（《【「『]$/.test(line))).toBe(true);
    expect(lines.some(line => line.startsWith('用户判断，IAB '))).toBe(true);
    expect(compact(lines.join(''))).toBe(compact(value));
  });

  it('uses the same mixed-text wrapping through the real document worker and font broker', async () => {
    const base = path.resolve('.audit-repro', 'mixed-worker'); await mkdir(base, { recursive: true });
    const dir = await mkdtemp(path.join(base, 'job-'));
    try {
      const regular = path.join(dir, 'regular.ttf'); const bold = path.join(dir, 'bold.ttf');
      await writeFile(regular, Buffer.from((await fonts('zh-Hans', 'regular'))[0].bytes));
      await writeFile(bold, Buffer.from((await fonts('zh-Hans', 'bold'))[0].bytes));
      const bundle = await build({ entryPoints: ['src/content/document/DocumentRenderWorker.ts'], bundle: true,
        platform: 'node', format: 'cjs', target: 'node18', write: false });
      const renderer = new DocumentRenderer('unused.cjs', () => new Worker(bundle.outputFiles[0].text, { eval: true,
        execArgv: ['--require', path.resolve('scripts/document-worker-no-native.cjs')] }), {
        forbiddenRoots: () => [], candidates: (_language, style) => [{ family: 'UnodeTest', style, file: style === 'bold' ? bold : regular }],
      });
      const value = '用户判断，AI ' + chinese.repeat(4);
      const result = await renderer.render(request([{ type: 'paragraph', content: [{ text: value }] }]), new AbortController().signal, () => true);
      const lines = await bodyLines(result.bytes);
      expect(lines[0].length).toBeGreaterThanOrEqual(80);
      expect(compact(lines.join(''))).toBe(compact(value));
    } finally {
      if (path.dirname(dir) !== base || !path.basename(dir).startsWith('job-')) throw Error('Invalid PDF fixture cleanup path');
      await rm(dir, { recursive: true, force: true });
    }
  });
});

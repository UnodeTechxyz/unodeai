import { createHash } from 'node:crypto';
import { validateDocumentRequest } from '../DocumentValidation';
import { pdfTestFont } from './pdfTestFont';

export const financialLabel = '\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d\u5341'.repeat(3);
export const financialValues = ['$123,456,789', '$234,567,891', '$345,678,912', '$456,789,123', '$567,891,234', '$67,891,234'];
export const financialGrid = [1321, 1300, 1300, 1300, 1300, 1300, 1205];
export const financialTable = {
  type: 'table', headers: ['\u5408\u8ba1', 'Cashflows', '2', '3', '4', '5', '6'],
  rows: [[financialLabel, ...financialValues]],
};
export const englishProse = 'Normal prose wraps between words. The next line keeps its clear meaning.';
export const englishToken = 'INTEROPERABILITY'.repeat(3);
export const englishTable = {
  type: 'table', headers: ['Notes', 'Rate', 'Identifier'],
  rows: [[englishProse, '-12.75%', [{ text: englishToken.slice(0, 24) }, { text: englishToken.slice(24), bold: true, language: 'fr' }]]],
};
export const englishGrid = [2091, 895, 6040];

export const quantityValues = ['12,738,166 元', '13,738,167元', '24,738,168 万元', '35,738,169万元', '¥46,738,170 元', '(57,738,171) 元'];
export const quantityTable = {
  type: 'table', headers: ['Amounts', '1,234 万元', 'B', 'C', 'D', 'E', 'F'],
  rows: [[financialLabel, [{ text: '12,738,166', bold: true }, { text: ' 元' }], ...quantityValues.slice(1)]],
};

export function fittedRequest(format: 'docx' | 'pdf', table: unknown = financialTable, language = 'zh-Hans', before: unknown[] = []) {
  return validateDocumentRequest({ schema_version: 1, path: 'proof.' + format, format, template: 'report-v1',
    document: { page: 'a4', language, blocks: [...before, table] } });
}

export function tableFitFont(style: 'regular' | 'bold', extra = '', advance = style === 'bold' ? 665 : 500) {
  const bold = style === 'bold';
  const bytes = Uint8Array.from(pdfTestFont(bold, financialLabel + '\u5408\u8ba1' + extra, { advance })).buffer;
  return { bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' };
}

export const tableFitFonts = async (_language: string, style: 'regular' | 'bold') => [tableFitFont(style)];
export const quantityFitFonts = async (_language: string, style: 'regular' | 'bold') => [tableFitFont(style, '元万¥年内完成全部项目')];

export const currencyValues = ['￥12,738,166', '¥12,738,166', 'C$12,738,166', '£12,738,166', '￡ 12,738,166', 'CN￥1.2 亿'];
export const currencyTable = {
  type: 'table', headers: ['Amounts', 'A', 'B', 'C', 'D', 'E', 'F'], rows: [[financialLabel, ...currencyValues]],
};
export const currencyFitFonts = async (language: string, style: 'regular' | 'bold') =>
  [tableFitFont(style, language === 'zh-Hans' ? '￥¥£￡＄亿' : '')];

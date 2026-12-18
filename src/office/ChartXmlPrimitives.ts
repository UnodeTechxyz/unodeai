import { columnName } from '../content/WorkbookPage';
import { spreadsheetStringXml, spreadsheetString } from '../content/WorkbookXml';
export type ChartSheetCell = string | number | null;
export function chartSheetRow(values: readonly ChartSheetCell[], row: number): string {
  return `<row r="${row}">` + values.map((value, column) => {
    const ref = columnName(column + 1) + row;
    return value === null ? `<c r="${ref}"/>` : typeof value === 'number' ? `<c r="${ref}"><v>${value}</v></c>`
      : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${spreadsheetStringXml(value)}</t></is></c>`;
  }).join('') + '</row>';
}
export function chartCellMatches(expected: ChartSheetCell, type: string | undefined, raw: string): boolean {
  return expected === null ? type === undefined && raw === '' : typeof expected === 'number' ? type === undefined && raw === String(expected) : type === 'inlineStr' && spreadsheetString(raw).text === expected;
}
export const chartCachePoints = (values: readonly (string | number | null)[]) => values.map((value, index) => `<c:pt idx="${index}"><c:v>${value === null ? '' : spreadsheetStringXml(String(value))}</c:v></c:pt>`).join('');

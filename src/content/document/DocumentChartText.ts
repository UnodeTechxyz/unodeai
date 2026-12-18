const chartTextV1 = {
  en: {
    language: 'en',
    captionSeparator: ' ',
    sourceNote: 'Source note (supplied):',
    dataSupplied: 'Data: supplied',
    supplied: 'supplied',
    verifiedSource: 'Verified source:',
    categories: 'Categories:',
    seriesValues: (index: number | '{n}') => `Series ${index} values:`,
    rows: (field: string, first: number, last: number) => `${field} rows ${first}–${last}`,
    corrected: (count: number) => `${count} supplied differences corrected`,
    category: 'Category',
    categoryNumber: 'Category #',
    seriesNumber: 'Series #',
    series: 'Series',
    value: 'Value',
    x: 'X',
    exactSource: 'Exact source values (JSON)',
  },
  'zh-Hans': {
    language: 'zh-Hans',
    captionSeparator: '',
    sourceNote: '来源说明（由作者提供）：',
    dataSupplied: '数据：由作者提供',
    supplied: '由作者提供',
    verifiedSource: '已核验来源：',
    categories: '类别：',
    seriesValues: (index: number | '{n}') => `系列 ${index} 的数值：`,
    rows: (field: string, first: number, last: number) => `${field} 第 ${first}–${last} 行`,
    corrected: (count: number) => `已更正 ${count} 处作者提供的数据差异`,
    category: '类别',
    categoryNumber: '类别编号',
    seriesNumber: '系列编号',
    series: '系列',
    value: '数值',
    x: '横坐标',
    exactSource: '精确源数据（JSON）',
  },
} as const;

/** The input is a canonical document language. */
export function documentChartText(language: string) {
  return language === 'zh' || /^zh-Hans(?:-|$)/.test(language) ? chartTextV1['zh-Hans'] : chartTextV1.en;
}

/** Keep the shortest round-trip token, inserting commas only into ordinary decimal integers. */
export function groupChartValue(token: string): string {
  const parts = /^(-?\d+)(\.\d+)?$/.exec(token);
  return parts ? parts[1].replace(/\d(?=(?:\d{3})+$)/g, '$&,') + (parts[2] ?? '') : token;
}

export const GROUPED_CHART_AXIS_FORMAT = '[$-409]#,##0';

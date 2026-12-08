export const DOCUMENT_CHART_TARGET_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['kind', 'series_index', 'role'],
  properties: { kind: { const: 'chart' }, series_index: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    role: { enum: ['values', 'categories'] } },
  if: { properties: { role: { const: 'categories' } } },
  then: { properties: { series_index: { const: 0 } } },
};

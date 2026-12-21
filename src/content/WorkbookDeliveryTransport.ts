/** Decode only actual text-bearing protocol fields, never scan a whole JSON envelope or a model's receipt claim. */
export function workbookDeliveryTexts(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap(item => item && typeof item === 'object' && ['text', 'inputText', 'input_text'].includes(item.type) && typeof item.text === 'string' ? [item.text] : []);
}
export function workbookRequestTexts(wire: string, toolsOnly = false): string[] {
  try {
    const body = JSON.parse(wire);
    if (Array.isArray(body.messages)) return body.messages.flatMap((message: { role?: string; content?: unknown }) =>
      !toolsOnly || message?.role === 'tool' ? workbookDeliveryTexts(message?.content) : []);
    if (Array.isArray(body.input)) return body.input.flatMap((item: { role?: string; type?: string; content?: unknown; output?: unknown }) =>
      item?.type === 'function_call_output' ? workbookDeliveryTexts(item.output)
        : !toolsOnly && (item?.role === 'user' || item?.role === 'system') ? workbookDeliveryTexts(item.content) : []);
    return [];
  } catch { return []; }
}

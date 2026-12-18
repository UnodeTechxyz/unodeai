import { expect } from 'vitest';

// Reconstruct the immediately preceding list: the only schema changes are the alias and required path.
export function assertA3Schemas<T>(route: string, tools: T[], declaration: (tool: T) => any): T[] {
  const before = structuredClone(tools);
  for (const [index, tool] of tools.entries()) {
    const decl = declaration(tool);
    const schema = decl.parameters ?? decl.inputSchema;
    for (const key of ['anyOf', 'oneOf', 'allOf']) expect(schema).not.toHaveProperty(key);
    if (['read_file', 'write_file', 'apply_edit', 'delete_file', 'go_to_definition', 'find_references', 'read_workbook', 'inspect_office', 'read_image', 'view_pdf_pages', 'save_attachment', 'save_generated_asset', 'write_document', 'write_presentation', 'edit_office', 'edit_workbook', 'write_workbook', 'recalculate_workbook'].includes(decl.name)) {
      expect(schema.properties.file_path).toEqual({ type: 'string' });
      expect(schema.required ?? []).not.toContain('path');
      expect(schema.properties.path.type).toBe('string');
    }
    if (!schema.properties?.file_path) continue;
    const prior = declaration(before[index]);
    const old = prior.parameters ?? prior.inputSchema;
    delete old.properties.file_path;
    if (!['read_workbook', 'inspect_office', 'read_image', 'view_pdf_pages'].includes(decl.name)) {
      old.required = [...(old.required ?? []), 'path'];
    }
  }
  const oldBytes = Buffer.byteLength(JSON.stringify(before));
  const newBytes = Buffer.byteLength(JSON.stringify(tools));
  const read = (list: T[]) => list.map(declaration).find(tool => tool.name === 'read_file');
  console.log('A3 schema bytes', route, oldBytes, newBytes, newBytes-oldBytes,
    JSON.stringify(read(before)), JSON.stringify(read(tools)));
  return before;
}

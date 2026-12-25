/** The host's single-file tools; never rewrite directory, multi-file or nested paths. */
const SINGLE_FILE_TOOLS = new Set([
  'read_file', 'write_file', 'apply_edit', 'delete_file', 'go_to_definition', 'find_references', 'file_outline',
  'read_workbook', 'inspect_office', 'read_image', 'view_pdf_pages', 'save_attachment',
  'save_generated_asset', 'write_document', 'write_presentation', 'edit_office',
  'edit_workbook', 'write_workbook', 'recalculate_workbook',
]);

export function normalizeFilePath(name: string, args: Record<string, any>):
  { args: Record<string, any>; error?: never } | { error: string; args?: never } {
  if (!SINGLE_FILE_TOOLS.has(name)) return { args };
  const hasPath = Object.prototype.hasOwnProperty.call(args, 'path');
  const hasAlias = Object.prototype.hasOwnProperty.call(args, 'file_path');
  if (!hasPath && !hasAlias) return { args };
  if ((hasPath && typeof args.path !== 'string') || (hasAlias && typeof args.file_path !== 'string')) {
    return { error: 'Use a string for path or file_path. Nothing was done.' };
  }
  if (hasPath && hasAlias && args.path !== args.file_path) {
    return { error: 'Use path or file_path for the same file; the two values differ.' };
  }
  const canonical: Record<string, any> = { ...args, path: hasPath ? args.path : args.file_path };
  delete canonical.file_path;
  return { args: canonical };
}

/** Keep the existing schema portable; presence and agreement are enforced by the host. */
export function filePathAliasSchema(name: string, schema: Record<string, unknown>): Record<string, unknown> {
  if (!SINGLE_FILE_TOOLS.has(name)) return schema;
  const properties = schema.properties as Record<string, unknown>;
  return {
    ...schema,
    properties: { ...properties, file_path: { type: 'string' } },
    ...(Array.isArray(schema.required) ? { required: schema.required.filter(key => key !== 'path') } : {}),
  };
}

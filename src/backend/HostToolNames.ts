/** Closed host-owned vocabulary shared by routing and content-free diagnostics. Never provider/MCP input. */
export const HOST_WORKSPACE_TOOL_NAMES = [
  'read_task_document', 'read_file', 'read_workbook', 'transform_workbook', 'inspect_office', 'list_dir', 'search_files', 'inspect_git_tag', 'write_file', 'apply_edit', 'apply_patch', 'delete_file',
  'delete_dir', 'run_command', 'check_command', 'kill_command', 'send_message', 'fetch_url', 'web_search',
  'send_image_asset_to_model', 'read_extracted_content', 'search_extracted_content',
  'search_conversation_log', 'read_conversation_log', 'report_context_gap', 'publish_task_artifact',
  'save_task_checkpoint', 'select_workflow_branch', 'update_todos', 'memory_note',
  // v0.9.94: a reviewer's close. A coordinator's own `close_assignment` is a team tool and is routed before this one.
  'close_assignment',
  // v0.9.97
  'save_attachment',
  'write_document',
  'write_presentation',
  'edit_office',
  // v0.9.108: workbook writers; recalculation is a separate native step.
  'edit_workbook', 'write_workbook', 'recalculate_workbook',
  'build_office',
  'generate_image', 'save_generated_asset',
  'transcribe_audio',
  'render_office', 'inspect_operation', 'stop_operation',
  // v0.9.108
  'export_pdf', 'convert_pdf_to_docx',
  'view_office_images',
  // v0.9.108
  'edit_pdf', 'view_pdf_pages',
  // v0.9.110: read-only language-service navigation.
  'go_to_definition', 'find_references', 'file_outline',
  // v0.9.111: a workspace image file, decoded and sent to the current model.
  'read_image',
] as const;
export const HOST_TEAM_TOOL_NAMES = ['list_agents', 'dispatch_task', 'continue_task', 'reply_to_task', 'collect_ready_tasks',
  'inspect_task_status', 'read_saved_batches', 'cancel_task', 'publish_content_receipt', 'assign_task',
  'assign_task_async', 'await_tasks', 'record_task_disposition', 'close_assignment', 'delegation_metrics',
  'broadcast', 'run_checks'] as const;

/** Text reads with independently enforced access. A Claude launch must also register the actual guarded handler. */
export const CLAUDE_HOSTED_FILE_READS: ReadonlySet<string> = new Set([
  'read_file', 'list_dir', 'search_files', 'read_task_document', 'read_workbook', 'inspect_office',
  'read_extracted_content', 'search_extracted_content', 'read_conversation_log', 'search_conversation_log',
  'inspect_task_status',
]);

export const CLAUDE_HOSTED_TEAM_READS: ReadonlySet<string> = new Set(['list_agents', 'inspect_task_status']);

/** Categories for the workspace router. Integrations and coordination tools have no category. */
export type HostWorkCategory = 'read' | 'search' | 'write' | 'command';
const HOST_WORK_CATEGORIES: Partial<Record<(typeof HOST_WORKSPACE_TOOL_NAMES)[number], HostWorkCategory>> = {
  read_task_document: 'read', read_file: 'read', read_workbook: 'read', transform_workbook: 'read',
  inspect_office: 'read', list_dir: 'read', inspect_git_tag: 'read', fetch_url: 'read',
  read_extracted_content: 'read', read_conversation_log: 'read', view_office_images: 'read',
  view_pdf_pages: 'read', render_office: 'read', go_to_definition: 'read', read_image: 'read', file_outline: 'read',
  search_files: 'search', web_search: 'search', search_extracted_content: 'search',
  search_conversation_log: 'search', find_references: 'search',
  write_file: 'write', apply_edit: 'write', apply_patch: 'write', delete_file: 'write', delete_dir: 'write',
  save_attachment: 'write', write_document: 'write', write_presentation: 'write', edit_office: 'write',
  edit_workbook: 'write', write_workbook: 'write', recalculate_workbook: 'write', build_office: 'write',
  save_generated_asset: 'write', export_pdf: 'write', convert_pdf_to_docx: 'write', edit_pdf: 'write',
  run_command: 'command',
};

export function workspaceToolWorkCategory(name: string): HostWorkCategory | undefined {
  return Object.hasOwn(HOST_WORK_CATEGORIES, name) ? HOST_WORK_CATEGORIES[name as keyof typeof HOST_WORK_CATEGORIES] : undefined;
}

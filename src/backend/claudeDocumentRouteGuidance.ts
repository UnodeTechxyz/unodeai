/*---------------------------------------------------------------------------------------------
 *  UnodeAi - Claude route guidance for working-file locations and document routes (v0.9.111)
 *
 *  Field analysis, 2026-11-28: a Claude member asked for a PDF with tables and charts followed a PDF Skill from the
 *  person's own Claude account. It never loaded the host's document tools, which the CLI lists as deferred. It also
 *  first wrote its script into a folder that Claude Code's own settings list as an additional working directory, which
 *  UnodeAi's folder access does not cover. This guidance names the tools actually offered, under the names this
 *  session registered, says how to load a deferred one, gives the route for text-and-table PDFs and for charts, and
 *  says where working files go. Guidance only: the file tools, the command policy and the person's grants still
 *  decide every call. Other routes do not use it.
 *--------------------------------------------------------------------------------------------*/

/** Where working files go. The CLI's own additional working directories are not UnodeAi folder access. */
export function claudeWorkLocationGuidance(): string {
  return [
    '## Where working files go (host setting)',
    'Claude Code may list "additional working directories" from your own Claude settings. They are not UnodeAi folder '
      + 'access: UnodeAi’s file access and the user’s grants decide where you may write. Put scripts, rendered '
      + 'pages and other working files in a suitable folder inside your working folder. A destination the user named and '
      + 'UnodeAi gave access to is still where the deliverable goes.',
  ].join('\n');
}

export interface ClaudeDocumentRouteTools {
  /** The tool's name as this session registered it (the files bridge's qualified name). */
  name(tool: string): string;
  writeDocument: boolean;
  writePresentation: boolean;
  buildOffice: boolean;
  exportPdf: boolean;
  /** Commands can run in this session (the CLI's shell or the host's command tools). */
  commands: boolean;
}

/** The document routes this member actually has; undefined when no document tool is offered. */
export function claudeDocumentRouteGuidance(tools: ClaudeDocumentRouteTools): string | undefined {
  const offered = [
    ...(tools.writeDocument ? ['write_document'] : []),
    ...(tools.writePresentation ? ['write_presentation'] : []),
    ...(tools.buildOffice ? ['build_office'] : []),
    ...(tools.exportPdf ? ['export_pdf'] : []),
  ];
  if (!offered.length) return undefined;
  const names = offered.map(tool => tools.name(tool));
  const lines = [
    '## Document tools in this session',
    `- Offered: ${names.join(', ')}. The CLI can list them as deferred: if one is not in your tool list yet, load it with `
      + `ToolSearch ("select:${names.join(',')}") before you use it.`,
  ];
  if (tools.writeDocument) {
    lines.push('- A PDF of text, tables and bar or line charts: use write_document with format pdf when its blocks fit (headings, paragraphs, '
      + 'clauses, tables, page breaks, signatures, charts). It has no image blocks.');
  }
  const chartRoutes = [
    ...(tools.writeDocument ? ['write_document for bar and line charts'] : []),
    ...(tools.buildOffice && tools.exportPdf ? ['build_office for a DOCX or PPTX, then export_pdf'] : []),
    ...(tools.commands ? ['a script you run with commands'] : []),
  ];
  lines.push(chartRoutes.length
    ? `- A report that needs charts: choose the route that keeps every requested table and chart (${chartRoutes.join('; or ')}). `
      + 'A slide deck is not a report layout unless the user wants slides. Say in one line which route you take and why, '
      + 'and what it installs, then go on.'
    : '- A report that needs charts: no chart route is offered in this session. Tell the user so, and keep the charts in '
      + 'the deliverable plan rather than dropping them silently.');
  if (tools.commands) {
    lines.push('- Reuse packages that are already installed. When one must be installed, prefer an environment inside the '
      + 'working folder to a global install, and say where it goes.');
  }
  lines.push('- Keep the requested tables, charts, language and content whichever route you take.');
  return lines.join('\n');
}

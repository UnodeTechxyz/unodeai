/** Only facts confirmed by the completed transport response are eligible for a notice. */
export interface MetadataRedirectResponse {
  redirected?: boolean;
  url?: string;
}

export interface MetadataRedirectNotice {
  configuredHost: string;
  answeringHost: string;
}

export type MetadataRedirectReporter = (connectionId: string, notice: MetadataRedirectNotice) => void;

export function reportMetadataRedirect(
  configuredUrl: string, response: MetadataRedirectResponse, connectionId: string,
  report?: MetadataRedirectReporter,
): void {
  if (!report || response.redirected !== true || !response.url) return;
  try {
    const configured = new URL(configuredUrl);
    const answering = new URL(response.url);
    if (!configured.host || !answering.host || !['http:', 'https:'].includes(answering.protocol)) return;
    report(connectionId, { configuredHost: configured.host, answeringHost: answering.host });
  } catch { /* A notice must never change the metadata result. */ }
}

export function metadataRedirectText(notice: MetadataRedirectNotice): string {
  return `Metadata request redirected: configured host ${notice.configuredHost}; answering host ${notice.answeringHost}.`;
}

/** One replaceable slot per connection on a metadata surface. No destination history. */
export class MetadataRedirectSlots {
  private readonly slots = new Map<string, string>();

  update(connectionId: string, notice: MetadataRedirectNotice): boolean {
    const text = metadataRedirectText(notice);
    if (this.slots.get(connectionId) === text) return false;
    this.slots.set(connectionId, text);
    return true;
  }

  get(connectionId: string): string | undefined { return this.slots.get(connectionId); }
  retire(connectionId: string): void { this.slots.delete(connectionId); }
  retain(connectionIds: ReadonlySet<string>): void {
    for (const id of this.slots.keys()) if (!connectionIds.has(id)) this.retire(id);
  }
}

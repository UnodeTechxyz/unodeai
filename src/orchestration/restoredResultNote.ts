/** Provenance of a recovered async delegation result. */
export interface RestoredResultProvenance {
  source: 'result-mailbox';
  attemptId: string;
  observedAt?: string;
}

/** A recovered result is historical evidence even when collected in a new turn. The body/digest stays unchanged. */
export function restoredResultNote(provenance?: RestoredResultProvenance): string {
  if (!provenance) return '';
  return `[Historical host result from ${provenance.source}, attempt ${provenance.attemptId}${provenance.observedAt ? ` at ${provenance.observedAt}` : ''}; not a current file observation. Current host receipts take precedence.]\n`;
}

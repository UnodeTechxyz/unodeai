export const ROAM_DISPLAY_NAME = 'Roam';

export function referenceProviderDisplayName(provider: 'unode' | 'roam'): string {
  return provider === 'unode' ? 'Unode' : ROAM_DISPLAY_NAME;
}

/** Resolve display labels to the ledger connection ID when summarizing usage. */
export function spendConnectionId(id: string): string {
  return id === ROAM_DISPLAY_NAME ? 'roam' : id;
}

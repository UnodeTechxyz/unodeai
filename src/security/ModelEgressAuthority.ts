export const EGRESS_CONSENT_KEY = 'unode.egressConsentHosts';
export const EGRESS_CONSENT_DECLINES_KEY = 'unode.egressConsentDeclines.v1';

export function canonicalDestination(url: string): { destination: string; host: string } | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const hostname = parsed.hostname.toLowerCase();
    return { destination: `${parsed.protocol}//${hostname}:${port}`, host: parsed.host.toLowerCase() };
  } catch {
    return undefined;
  }
}

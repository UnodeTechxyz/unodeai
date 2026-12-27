/*---------------------------------------------------------------------------------------------
 * The only metadata transport construction point.  A service gets the already-gated transport rather
 * than a global fetch, so a future catalog/price/balance caller inherits consent by construction.
 *--------------------------------------------------------------------------------------------*/

import { consentGatedFetch, type PriceFetch } from '../models/LivePriceService';
import { cliLatestVersionUrl } from '../backend/cliRuntime';

export function createMetadataTransport(hasConsent: (host: string) => boolean, allowsUrl?: (url: string) => boolean): PriceFetch {
  return consentGatedFetch(
    (url, init) => globalThis.fetch(url, init),
    hasConsent,
    allowsUrl,
  );
}

/** This consent applies only to a CLI version check. Other metadata callers keep the host grant gate. */
export function createCliVersionMetadataTransport(allowed: () => boolean): PriceFetch {
  const fetch = createMetadataTransport(() => false, url => allowed()
    && (url === cliLatestVersionUrl('codex-cli') || url === cliLatestVersionUrl('claude-cli')));
  return (url, init) => fetch(url, { signal: init?.signal, headers: { accept: 'application/json' }, credentials: 'omit', redirect: 'error' });
}

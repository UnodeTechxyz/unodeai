import { isIP } from 'node:net';
import { isBlockedWebHost } from './webFetch';

export function codexSiteUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9/._~-]*)?$/i.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.username || url.password || url.search || url.hash || !url.hostname.includes('.') || isIP(url.hostname)
    || isBlockedWebHost(url.hostname) || /\.(?:local|localhost|internal|invalid|onion|test)\.?$/i.test(url.hostname)) return undefined;
  return url;
}

/** Approving this shape only authorizes a separate host GET. The original command always declines. */
export function codexCurlSite(transported: string, actions: readonly string[], shellKnown: boolean): URL | undefined {
  const wrapper = /^(?:"[^"\r\n]+" (?:-NoProfile )?-Command |\/(?:usr\/)?bin\/(?:sh|bash) -l?c )'([^'\r\n]+)'$/.exec(transported);
  if (wrapper && (!shellKnown || actions.length !== 1 || actions[0] !== wrapper[1])) return undefined;
  if (!wrapper && actions.some((action) => action !== transported)) return undefined;
  const command = wrapper?.[1] ?? transported;
  const read = /^(?:curl|curl\.exe)(?: -q)? (https:\/\/\S+)$/.exec(command);
  return codexSiteUrl(read?.[1]);
}

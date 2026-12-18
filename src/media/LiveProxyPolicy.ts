import type { LiveProxyAdmission } from './LiveTranscriptionTransport';

export interface LivePlatformProxy {
  readonly readFailureReason: string;
  /** Read OS settings and return the admission check for that snapshot. */
  read(consentUrl: string): Promise<LiveProxyAdmission>;
}

export function createLiveProxyPolicy(ports: {
  editorProxy(): string | undefined;
  environment(): NodeJS.ProcessEnv;
  platformProxy?: LivePlatformProxy;
}): { proxy: LiveProxyAdmission; refreshProxy?: (consentUrl: string) => Promise<void> } {
  const platformProxy = ports.platformProxy;
  let cached: LiveProxyAdmission | undefined;
  let generation = 0;
  const explicitProxy = () => !!ports.editorProxy()?.trim() ||
    Object.entries(ports.environment()).some(([key, value]) =>
      /^(https_proxy|http_proxy|all_proxy)$/i.test(key) && !!value?.trim());
  const proxy: LiveProxyAdmission = url => {
    if (explicitProxy()) return 'unsupported';
    if (platformProxy) {
      if (!cached) throw new Error(platformProxy.readFailureReason);
      return cached(url);
    }
    return 'direct';
  };
  if (!platformProxy) return { proxy };
  return { proxy, refreshProxy: async consentUrl => {
    // Keep the last qualified result available during an asynchronous stream refresh.
    const read = ++generation;
    if (explicitProxy()) { cached = undefined; return; }
    try {
      const admission = await platformProxy.read(consentUrl);
      if (read === generation) cached = admission;
    } catch {
      if (read === generation) cached = undefined;
      throw new Error(platformProxy.readFailureReason);
    }
  } };
}

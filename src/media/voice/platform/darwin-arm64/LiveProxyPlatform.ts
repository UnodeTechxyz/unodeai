import type { LivePlatformProxy } from '../../../LiveProxyPolicy';
import { runDarwinRecorder } from './VoiceRecorderCommand';

export const MAC_PROXY_READ_REASON = 'macOS proxy settings could not be read. Live dictation did not connect.';

export function createMacLiveProxy(root: string, run = runDarwinRecorder): LivePlatformProxy {
  return {
    readFailureReason: MAC_PROXY_READ_REASON,
    read: async consentUrl => {
      let code: number;
      try {
        const url = new URL(consentUrl);
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error(MAC_PROXY_READ_REASON);
        code = await run(root, ['--proxy', url.href], 2000);
      } catch { throw new Error(MAC_PROXY_READ_REASON); }
      if (code !== 0 && code !== 20) throw new Error(MAC_PROXY_READ_REASON);
      return url => {
        if (url !== consentUrl) throw new Error(MAC_PROXY_READ_REASON);
        return code === 0 ? 'direct' : 'unsupported';
      };
    },
  };
}

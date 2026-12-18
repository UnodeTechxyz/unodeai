import type { LivePlatformProxy } from '../../LiveProxyPolicy';
import { createMacLiveProxy } from './darwin-arm64/LiveProxyPlatform';
import { createWindowsLiveProxy } from './win32-x64/LiveProxyPlatform';

export function createPlatformLiveProxy(platform: NodeJS.Platform, arch?: string, extensionRoot?: string): LivePlatformProxy | undefined {
  if (platform === 'win32') return createWindowsLiveProxy();
  if (platform === 'darwin' && arch === 'arm64' && extensionRoot) return createMacLiveProxy(extensionRoot);
  return undefined;
}

import { mergeEnvironment } from '../host/mergeEnvironment';

/** MCP passes only strings; its inheritance allowlist is applied by the caller. */
export function stdioChildEnvironment(
  platform: NodeJS.Platform,
  ...sources: Record<string, string>[]
): Record<string, string> {
  return mergeEnvironment(platform, ...sources);
}

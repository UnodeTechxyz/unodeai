/** Immutable bundled profile; plain tsc/dev execution uses production. */
declare const __UNODE_BUILD_PROFILE__: string | undefined;

export const UNODE_PRODUCTION_BASE = 'https://www.unodetech.xyz/v1';
function compiledProfile(marker: unknown) {
  if (typeof marker !== 'string') throw new Error('Invalid Unode build profile');
  const [version, kind, base, stamp, ...extra] = marker.split('|');
  const expected = kind === 'production' ? UNODE_PRODUCTION_BASE
    : kind === 'live-smoke-test' ? ['https://test', 'unodetech.xyz/v1'].join('.') : undefined;
  if (version !== 'UNODE_PROFILE_V1' || !expected || base !== expected || extra.length
    || !/^(?:inputs-[0-9a-f]{12}(?:-dirty)?|unknown)$/.test(stamp ?? '')) throw new Error('Invalid Unode build profile');
  return { kind: kind as 'production' | 'live-smoke-test', base, stamp };
}

export const BUILTIN_UNODE_ENDPOINT = Object.freeze(typeof __UNODE_BUILD_PROFILE__ === 'undefined'
  ? { kind: 'production' as const, base: UNODE_PRODUCTION_BASE, stamp: 'dev' }
  : compiledProfile(__UNODE_BUILD_PROFILE__));
export const UNODE_PROFILE_REVISION = BUILTIN_UNODE_ENDPOINT.kind === 'production' ? 1 : 2;
export const UNODE_BUILD_ORIGIN = new URL(BUILTIN_UNODE_ENDPOINT.base).origin;

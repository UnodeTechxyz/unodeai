import { beforeAll, describe, it, expect, vi } from 'vitest';
import { build } from 'esbuild';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { createRequire } from 'node:module';
import { selectBuildProfile, buildIdentity, profileMarker, assertBuildIdentity, archiveName, BUILD_STAMP_INPUTS, buildStamp } from './unode-build-profile.mjs';

const stamp = 'inputs-0123456789ab';
const production = selectBuildProfile([]);
const smoke = selectBuildProfile(['--live-smoke-test']);
const require = createRequire(import.meta.url);
async function compiled(identity, marker = profileMarker(identity)) {
  const result = await build({
    stdin: { contents: `export { BUILTIN_UNODE_ENDPOINT } from './src/routes/BuiltinUnodeEndpoint';
      export { LiveTranscriptionTransport } from './src/media/LiveTranscriptionTransport';
      export { createVoiceCaptureAdapter } from './src/media/voice/platform/VoiceCapturePlatform';
      export { BUILTIN_CONNECTION_REGISTRY } from './src/routes/ConnectionRegistry';
      export { resolveOpenAICompatBaseUrl } from './src/backend/openAICompatBaseUrl';
      export { resolveLiveDictationRoute, transcriptionRouteForModel } from './src/media/DeclaredTranscriptionRoute';
      export { MediaCapabilityAuthority } from './src/media/MediaCapabilityAuthority';
      export { responsesCapabilities } from './src/routes/ResponsesCapabilities';
      export { UNODE_ONBOARDING_URLS } from './src/firstUse/unodeOnboarding';`, resolveDir: process.cwd() },
    bundle: true, write: false, external: ['vscode'], format: 'cjs', platform: 'node', target: 'node18',
    define: marker === null ? {} : { __UNODE_BUILD_PROFILE__: JSON.stringify(marker) },
  });
  const javascript = result.outputFiles[0].text;
  const module = { exports: {} };
  new Function('module', 'exports', 'require', javascript)(module, module.exports, require);
  return { javascript, ...module.exports };
}

it('bundles the pinned ws transport as pure JavaScript without resolving or loading optional native peers', async () => {
  const config = readFileSync(new URL('../esbuild.config.mjs', import.meta.url), 'utf8');
  expect(config).toContain("'process.env.WS_NO_BUFFER_UTIL': 'true'");
  expect(config).toContain("'process.env.WS_NO_UTF_8_VALIDATE': 'true'");
  const result = await build({
    entryPoints: ['src/media/LiveTranscriptionTransport.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node18',
    metafile: true, external: ['bufferutil', 'utf-8-validate'],
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
  });
  expect(Object.keys(result.metafile.inputs).some(file => file.includes('node_modules/ws/'))).toBe(true);
  expect(Object.keys(result.metafile.inputs).some(file => /bufferutil|utf-8-validate/.test(file))).toBe(false);
  expect(Object.values(result.metafile.outputs).flatMap(output => output.imports).every(imported => isBuiltin(imported.path))).toBe(true);
  const module = { exports: {} };
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, (id) => {
    expect(isBuiltin(id)).toBe(true);
    return require(id);
  });
});

describe('live Bearer authorization', () => {
  const secret = 'fixture-key_123.abc';
  let smokeTransport;
  beforeAll(async () => {
    smokeTransport = (await compiled(buildIdentity(smoke, stamp))).LiveTranscriptionTransport;
  });

  function withSocket(Transport, baseUrl, check, key = secret) {
    const socket = Object.assign(new EventEmitter(), { readyState: 0, protocol: '', terminate() {
      this.readyState = 3;
      this.emit('close', 1006);
    } });
    const factory = vi.fn(() => socket);
    const failure = vi.fn();
    const transport = new Transport({ baseUrl, secret: key, admission: () => 'direct', factory }, vi.fn(), failure);
    try {
      expect(factory).toHaveBeenCalledOnce();
      const [url, protocols, { headers, ...options }] = factory.mock.calls[0];
      expect(headers).toEqual({ Authorization: 'Bearer ' + key });
      expect(protocols).toEqual([]);
      expect(JSON.stringify({ url, protocols, options })).not.toContain(key);
      expect(options.followRedirects).toBe(false);
      check?.(socket, failure);
    } finally { transport.abort(); }
  }

  it.each(['HTTPS://TEST.UNODETECH.XYZ:443/v1/', production.base, smoke.base + '/other'])('sends the key only in Authorization from the smoke profile to %s', base => {
    // A padded Bearer key is valid in the header and would have failed the old token preflight.
    withSocket(smokeTransport, base, undefined, secret + '=');
  });

  it.each([false, true])('sends the key only in Authorization outside the smoke profile (unmarked=%s)', async dev => {
    const profile = buildIdentity(production, stamp);
    const { LiveTranscriptionTransport } = await compiled(profile, dev ? null : profileMarker(profile));
    for (const base of [production.base, smoke.base]) {
      withSocket(LiveTranscriptionTransport, base);
    }
  });

  it('fails with the fixed reason if the socket adapter opens with a non-empty protocol', () => {
    withSocket(smokeTransport, smoke.base, (socket, failure) => {
      socket.protocol = 'realtime';
      socket.emit('open');
      expect(failure).toHaveBeenCalledExactlyOnceWith('Unode realtime protocol negotiation failed.');
    });
  });

  it.each([false, true])('omits an echoed Bearer key from a 401 reason and request ID (header=%s)', header => {
    withSocket(smokeTransport, smoke.base, (socket, failure) => {
      const echoed = 'echo.' + secret;
      const headers = header ? { 'x-oneapi-request-id': echoed } : {};
      const response = Object.assign(new EventEmitter(), { statusCode: 401, headers, destroy: vi.fn() });
      socket.emit('unexpected-response', { destroy: vi.fn() }, response);
      response.emit('data', Buffer.from(JSON.stringify({ error: {
        code: 'invalid_api_key', message: `Invalid key ${secret} (request id: ${header ? 'fixture-request' : echoed})`,
      } })));
      response.emit('end');
      expect(failure).toHaveBeenCalledExactlyOnceWith('The gateway rejected the API key. Check the key in Settings > Providers.');
    });
  });

  it('redacts the key from a generic upgrade error while keeping a safe request ID', () => {
    withSocket(smokeTransport, smoke.base, (socket, failure) => {
      const response = Object.assign(new EventEmitter(), { statusCode: 500, headers: { 'x-request-id': 'fixture-request' }, destroy: vi.fn() });
      socket.emit('unexpected-response', { destroy: vi.fn() }, response);
      response.emit('data', Buffer.from(JSON.stringify({ message: 'Refused ' + secret })));
      response.emit('end');
      expect(failure).toHaveBeenCalledOnce();
      const [reason] = failure.mock.calls[0];
      expect(reason.includes(secret)).toBe(false);
      expect(reason).toContain('[redacted]');
      expect(reason).toContain('(request id: fixture-request)');
    });
  });
});

describe('immutable Unode build profile', () => {
  it('chooses production regardless of environment, rejects all other selectors', () => {
    const previous = process.env.UNODE_BUILD_PROFILE;
    try {
      process.env.UNODE_BUILD_PROFILE = '--live-smoke-test';
      expect(selectBuildProfile([])).toEqual({ kind: 'production', base: 'https://www.unodetech.xyz/v1' });
      expect(smoke).toEqual({ kind: 'live-smoke-test', base: 'https://test.unodetech.xyz/v1' });
      for (const flags of [['--production'], ['https://other.example.test'], ['--live-smoke-test', '--live-smoke-test'], ['--live-smoke-test', '--production']]) {
        expect(() => selectBuildProfile(flags)).toThrow();
      }
    } finally { if (previous === undefined) delete process.env.UNODE_BUILD_PROFILE; else process.env.UNODE_BUILD_PROFILE = previous; }
  });
  it('fingerprints profile and includes the selector in dirty inputs', () => {
    const calls = [];
    const git = args => { calls.push(args); return args[0] === 'status' ? '' : 'fixture-blob'; };
    expect(buildStamp(production, git)).not.toBe(buildStamp(smoke, git));
    expect(BUILD_STAMP_INPUTS).toContain('scripts/unode-build-profile.mjs');
    expect(calls.some(args => args[0] === 'status' && args.includes('scripts/unode-build-profile.mjs'))).toBe(true);
    expect(buildStamp(smoke, args => args[0] === 'status' ? ' M selector' : 'fixture-blob')).toMatch(/-dirty$/);
  });
  it.each([production, smoke])('compiles exactly one marker and resolves the same registered dispatch base: $kind', async profile => {
    const identity = buildIdentity(profile, stamp);
    const result = await compiled(identity);
    expect(result.BUILTIN_UNODE_ENDPOINT).toEqual(identity);
    const capture = result.createVoiceCaptureAdapter('win32', 'x64', true, 'fixture');
    expect(typeof capture.startStream).toBe('function');
    for (const [platform, arch, local] of [['linux', 'x64', true], ['darwin', 'arm64', true], ['win32', 'arm64', true], ['win32', 'x64', false]]) {
      expect(await result.createVoiceCaptureAdapter(platform, arch, local, 'fixture').availability()).toMatchObject({ supported: false });
    }
    const row = result.BUILTIN_CONNECTION_REGISTRY.connectionProfile('unode');
    const label = profile.kind === 'production' ? 'Unode' : 'Unode (test server)';
    const billing = profile.kind === 'production' ? 'Your Unode connection' : 'Your Unode test-server connection';
    expect(row).toMatchObject({ revision: profile.kind === 'production' ? 1 : 2,
      apiKeySecretName: 'UNODE_API_KEY', presentation: { endpointDefault: identity.base, displayName: label, billingLabel: billing } });
    expect(result.resolveOpenAICompatBaseUrl({ kind: 'openai-compatible', routeVersion: 1, connectionId: 'unode', modelId: 'fixture' })).toBe(identity.base);
    const authority = new result.MediaCapabilityAuthority({ get: () => undefined, update: async () => {} },
      () => result.BUILTIN_CONNECTION_REGISTRY, identity.base);
    const route = result.resolveLiveDictationRoute(authority, 'unode-realtime');
    expect(route).toMatchObject({ endpointBase: identity.base, revision: row.revision, secretName: row.apiKeySecretName, connectionLabel: label,
      method: 'realtime', model: 'gpt-live-transcribe' });
    expect(result.transcriptionRouteForModel(authority, { connectionId: 'unode', modelId: 'gpt-transcribe' }))
      .toMatchObject({ endpointBase: route.endpointBase, revision: route.revision, secretName: route.secretName });
    expect(result.UNODE_ONBOARDING_URLS.createKey).toBe(new URL(identity.base).origin + '/console/token');
    const evidence = result.responsesCapabilities({ connectionId: 'unode', profileRevision: row.revision, endpointBase: identity.base, model: 'gpt-6.1-sol' });
    expect(evidence).toHaveLength(profile.kind === 'production' ? 5 : 0);
    expect(assertBuildIdentity(result.javascript, JSON.stringify(identity), profile, identity)).toEqual(identity);
  });
  it.each(['invalid', 'UNODE_PROFILE_V1|production|https://test.unodetech.xyz/v1|unknown', 'UNODE_PROFILE_V1|production|https://www.unodetech.xyz/v1|bad'])('fails closed on compiled malformed marker %s', async marker => {
    await expect(compiled(buildIdentity(production, stamp), marker)).rejects.toThrow('Invalid Unode build profile');
  });
  it('rejects stale smoke output during ordinary build and vice versa', async () => {
    const live = buildIdentity(smoke, stamp);
    const prod = buildIdentity(production, stamp);
    const a = await compiled(live);
    const b = await compiled(prod);
    expect(() => assertBuildIdentity(a.javascript, JSON.stringify(live))).toThrow();
    expect(() => assertBuildIdentity(b.javascript, JSON.stringify(prod), smoke)).toThrow();
    expect(() => assertBuildIdentity(b.javascript, JSON.stringify({ ...prod, stamp: 'unknown' }), production, prod)).toThrow();
    expect(() => assertBuildIdentity(b.javascript + '\n"'+profileMarker(prod)+'";', JSON.stringify(prod))).toThrow();
    expect(archiveName('fixture', live)).toBe('unodeai-fixture-bundled-live-smoke-test-' + stamp + '.vsix');
  });
});

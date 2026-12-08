import { describe, it, expect } from 'vitest';
import { BoundedStderrTail, minimalInheritedEnv, normalizeMcpToolResult } from '../RealMcpClient';
import { minimalChildEnvironment } from '../../host/MinimalChildEnvironment';

describe('minimalInheritedEnv', () => {
  it('keeps OS launch essentials and drops unrelated secrets', () => {
    const env = minimalChildEnvironment('mcp', {
      PATH: 'bin',
      SystemRoot: 'windows',
      TEMP: 'temp',
      OPENAI_API_KEY: 'secret',
      GITHUB_TOKEN: 'secret',
    }, 'win32');

    expect(env.PATH).toBe('bin');
    expect(env.SystemRoot).toBe('windows');
    expect(env.TEMP).toBe('temp');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });
  it.each(['darwin', 'linux'] as const)('shares the POSIX allowlist on %s without inventing absent values', platform => {
    const host = {
      PATH: '/fixture/bin', HOME: '/fixture/home', TMPDIR: '/fixture/tmp',
      LANG: 'en_US.UTF-8', LC_ALL: 'C', USER: 'fixture', SHELL: '/bin/sh',
      XDG_CONFIG_HOME: '/fixture/config', XDG_DATA_HOME: '/fixture/data',
      XDG_CACHE_HOME: '/fixture/cache', XDG_RUNTIME_DIR: '/fixture/run',
    };
    for (const route of ['mcp', 'skill'] as const) {
      expect(minimalChildEnvironment(route, { ...host, API_KEY: 'fixture-secret', SystemRoot: 'foreign' }, platform)).toEqual(host);
      expect(minimalChildEnvironment(route, { HOME: host.HOME, TMPDIR: host.TMPDIR }, platform))
        .toEqual({ HOME: host.HOME, TMPDIR: host.TMPDIR });
    }
  });
  it('keeps the Windows Skill baseline distinct from MCP', () => {
    expect(minimalChildEnvironment('skill', { PATH: 'bin', HOME: 'home', LANG: 'locale', TMP: 'tmp', XDG_CONFIG_HOME: 'foreign' }, 'win32'))
      .toEqual({ PATH: 'bin', LANG: 'locale', TMP: 'tmp' });
    expect(minimalInheritedEnv({ PATH: 'bin', FIXTURE_SECRET: 'secret' })).toEqual({ PATH: 'bin' });
  });
  it('preserves the former SDK-only launch essentials only for MCP', () => {
    const windows = { HOMEDRIVE: 'drive', HOMEPATH: 'home', PROCESSOR_ARCHITECTURE: 'arch', SYSTEMDRIVE: 'drive', SYSTEMROOT: 'windows', USERNAME: 'user', PROGRAMFILES: 'programs' };
    expect(minimalChildEnvironment('mcp', windows, 'win32')).toEqual(windows);
    expect(minimalChildEnvironment('skill', windows, 'win32')).toEqual({});
    for (const platform of ['darwin', 'linux'] as const) {
      expect(minimalChildEnvironment('mcp', { LOGNAME: 'user', TERM: 'xterm' }, platform)).toEqual({ LOGNAME: 'user', TERM: 'xterm' });
      expect(minimalChildEnvironment('mcp', { LOGNAME: '', TERM: '() fixture' }, platform)).toEqual({});
      expect(minimalChildEnvironment('skill', { LOGNAME: 'user', TERM: 'xterm' }, platform)).toEqual({});
    }
  });
});

describe('MCP result normalization', () => {
  it('passes text through and summarizes binary/resource content without bytes', () => {
    const result = normalizeMcpToolResult({
      content: [
        { type: 'text', text: 'created issue 42' },
        { type: 'image', mimeType: 'image/png', data: Buffer.from('secret pixels').toString('base64') },
        { type: 'resource', resource: { uri: 'file:///report.txt', text: 'hello' } },
      ],
    });
    expect(result).toEqual({
      output: 'created issue 42\n[image: image/png, 13 bytes]\n[resource: file:///report.txt, 5 bytes]',
      isError: false,
      // v0.9.105 (D5-2): the image's bytes are kept beside the text, in memory; the text still holds none of them.
      images: [{ mimeType: 'image/png', data: new Uint8Array(Buffer.from('secret pixels')) }],
    });
    expect(result.output).not.toContain(Buffer.from('secret pixels').toString('base64'));
  });

  it('uses structuredContent when there is no text and retains the protocol error flag', () => {
    expect(normalizeMcpToolResult({
      isError: true,
      content: [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }],
      structuredContent: { code: 'not_allowed', retryable: false },
    })).toEqual({
      output: '[image: image/png, 1 bytes]\n[structured content from MCP server]\n{"code":"not_allowed","retryable":false}',
      isError: true,
      images: [{ mimeType: 'image/png', data: new Uint8Array(Buffer.from('a')) }],
    });
  });
});

describe('bounded MCP stderr', () => {
  it('retains only a bounded plain-text tail and redacts resolved secret values', () => {
    const tail = new BoundedStderrTail(['fixture-secret'], 2, 80);
    tail.append('old line\nfixture-secret failed\nlast line\n');
    expect(tail.text()).toBe('last line');
    const redacted = new BoundedStderrTail(['fixture-secret'], 20, 80);
    redacted.append('token=fixture-secret\nconnection closed');
    expect(redacted.text()).toContain('token=[redacted]');
    expect(redacted.text()).not.toContain('fixture-secret');
  });

  it('redacts a resolved secret even when the child splits it across stderr chunks', () => {
    const tail = new BoundedStderrTail(['fixture-secret']);
    tail.append('token=fixture-');
    tail.append('secret failed');
    expect(tail.text()).toBe('token=[redacted] failed');
  });

  it('keeps ordinary environment literals while redacting only resolved SecretStorage values', () => {
    const tail = new BoundedStderrTail(['fixture-secret']);
    tail.append('DEBUG=1 TOKEN=fixture-secret attempt 1');
    expect(tail.text()).toBe('DEBUG=1 TOKEN=[redacted] attempt 1');
  });

  it('does not reveal a partial secret when startup fails between chunks', () => {
    const tail = new BoundedStderrTail(['fixture-secret']);
    tail.append('token=fixture-');
    expect(tail.text()).toBe('token=[redacted]');
  });
});

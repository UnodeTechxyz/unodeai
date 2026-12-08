import { describe, expect, it } from 'vitest';
import { executionHostDiagnostic, executionHostLocation, fileNavigationLocation } from '../ExecutionHostFacts';
import { isFileBackedStorageScheme } from '../../security/SecurityControlLocations';

describe('execution host facts', () => {
  const facts = { arch: 'x64', workspaceExtension: true, fileStorage: true, remoteName: undefined };

  it('qualifies desktop user-data storage without treating other schemes or remote workspace hosts as local', () => {
    const fileStorage = isFileBackedStorageScheme('vscode-userdata');
    expect(executionHostLocation(fileStorage, undefined, true)).toBe('local-desktop');
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(executionHostDiagnostic({ ...facts, platform, fileStorage })).toContain(
        'location=local-desktop windowRemote=none wslRemoteHost=false');
    }
    expect(executionHostLocation(fileStorage, 'wsl', true)).toBe('remote-extension-host');
    expect(executionHostDiagnostic({ ...facts, platform: 'linux', fileStorage, remoteName: 'wsl' })).toContain(
      'location=remote-extension-host windowRemote=wsl wslRemoteHost=true');
    expect(isFileBackedStorageScheme('file')).toBe(true);
    for (const scheme of ['vscode-remote', 'untitled', 'memory', undefined]) {
      const fileStorage = isFileBackedStorageScheme(scheme);
      expect(executionHostLocation(fileStorage, undefined, true)).toBe('unknown');
      expect(executionHostDiagnostic({ ...facts, platform: 'win32', fileStorage })).toContain(
        'location=unknown windowRemote=none wslRemoteHost=unknown');
    }
  });

  it('records Windows, macOS and Linux host grammar independently of the terminal profile', () => {
    expect(executionHostDiagnostic({ ...facts, platform: 'win32' })).toBe(
      '[execution-host] platform=win32 arch=x64 location=local-desktop windowRemote=none wslRemoteHost=false declaredDirectShell=cmd grammar=cmd');
    for (const platform of ['linux', 'darwin'] as const) {
      expect(executionHostDiagnostic({ ...facts, platform })).toContain('declaredDirectShell=sh grammar=posix');
    }
  });

  it('distinguishes a WSL remote extension host from a local UI extension in a WSL window', () => {
    expect(executionHostDiagnostic({ ...facts, platform: 'linux', remoteName: 'wsl' })).toContain(
      'location=remote-extension-host windowRemote=wsl wslRemoteHost=true declaredDirectShell=sh grammar=posix');
    expect(executionHostDiagnostic({ ...facts, platform: 'win32', remoteName: 'wsl', workspaceExtension: false })).toContain(
      'location=local-desktop windowRemote=wsl wslRemoteHost=false declaredDirectShell=cmd grammar=cmd');
    expect(executionHostLocation(false, 'wsl', true)).toBe('unknown');
    expect(executionHostDiagnostic({ ...facts, platform: 'linux', remoteName: 'wsl', fileStorage: false })).toContain('wslRemoteHost=unknown');
    expect(executionHostDiagnostic({ ...facts, platform: 'linux', remoteName: '/private/remote' })).not.toContain('/private');
  });
});

it('qualifies file navigation independently of the host platform', () => {
  for (const kind of [true, false]) {
    expect(fileNavigationLocation(['file'], false, undefined, kind)).toBe('local');
    expect(fileNavigationLocation([], true, undefined, kind)).toBe('local');
  }
  for (const remote of ['ssh-remote', 'wsl']) {
    for (const storage of ['file', 'vscode-userdata']) {
      expect(fileNavigationLocation(['file'], isFileBackedStorageScheme(storage), remote, true)).toBe('remote');
      expect(fileNavigationLocation(['file'], isFileBackedStorageScheme(storage), remote, false)).toBe('unqualified');
    }
    expect(fileNavigationLocation(['file'], false, remote, true)).toBe('unqualified');
  }
  for (const scheme of ['vscode-userdata', 'memory', 'vscode-remote']) {
    expect(fileNavigationLocation(['file', scheme], true, 'ssh-remote', true)).toBe('virtual');
    expect(fileNavigationLocation([scheme], true, undefined, false)).toBe('virtual');
  }
});

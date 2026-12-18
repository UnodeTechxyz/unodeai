import * as path from 'node:path';
import { expect, it } from 'vitest';
import { CodexStartupStderr } from '../codexStartupStderr';

it('retains only whole recent nonempty lines within the stderr excerpt budget', () => {
  const stderr = new CodexStartupStderr({});
  stderr.push('old\n\nsecond\r\nthird\n');
  stderr.push('last');
  expect(stderr.text()).toBe('second | third | last');
  const oversized = new CodexStartupStderr({});
  const recent = 'b'.repeat(230);
  oversized.push('a'.repeat(300) + '\n' + 'z'.repeat(2100) + '\n' + recent + '\nlast');
  expect(oversized.text()).toBe(recent + ' | last');
});

it('redacts startup credentials and environment echoes before shortening the excerpt', () => {
  const home = path.resolve('synthetic-home');
  const stderr = new CodexStartupStderr({ ARBITRARY: 'opaque-environment-string' }, home);
  const keyType = 'PRIVATE KEY';
  stderr.push('-----BEGIN ' + keyType + '-----\nopaque-key-body\n-----END ' + keyType + '-----\n');
  stderr.push('EXAMPLE=fixture value\n"refresh_token": "quoted payload"\nAuthorization: ' + ['Basic', 'fixture-auth'].join(' ') + '\n');
  stderr.push('\u001b[31mBearer synthetic-frag');
  stderr.push('mented-token\u001b[0m\r\necho opaque-environment-string\n' + path.join(home, 'config.toml') + ':220:23: bad field');
  expect(stderr.text()).toBe('Bearer [redacted] | echo [redacted] | ~' + path.sep + 'config.toml:220:23: bad field');
});

it.each([
  ['error at line 1 column 2: expected value', { COUNT: '1' }],
  ['failed to read ' + path.win32.join('C:' + path.win32.sep, 'ProgramData', 'codex', 'config.toml'),
    { ProgramData: path.win32.join('C:' + path.win32.sep, 'ProgramData'), ALLUSERSPROFILE: path.win32.join('C:' + path.win32.sep, 'ProgramData') }],
  ['expected x64, false, -123456789 or 1.23456e-9', { ARCH: 'x64', FLAG: 'false', LIMIT: '-123456789', RATE: '1.23456e-9' }],
])('preserves ordinary diagnostic text: %s', (line, env) => {
  const stderr = new CodexStartupStderr(env, path.resolve('synthetic-home'));
  stderr.push(line);
  expect(stderr.text()).toBe(line);
});

import { expect, it } from 'vitest';
import { emailDraft, formatReport, newReport, reportProblemFields, reportValues } from '../reportProblemDraft';

const facts = {
  extensionVersion: '1.2.3', editorVersion: '1.93.0-insider',
  platform: 'linux', release: '6.10.2-private-hostname', location: 'remote-extension-host', remoteName: 'ssh-remote',
} as const;

it('renders only bounded platform, version and remote facts', () => {
  expect(newReport(facts)).toMatchObject({
    unodeai_version: '1.2.3', vscode_version: '1.93.0-insider',
    system_version: 'Extension host (remote): Linux, kernel release 6.10.2. Remote window: SSH',
    steps_to_reproduce: '', expected_result: '', actual_result: '', connection_type: '', last_error: '', gateway_request_id: '',
  });
  expect(newReport({ ...facts, platform: 'darwin', release: '24.1.0-private.example', location: 'local-desktop', remoteName: 'wsl' }).system_version)
    .toBe('Extension host (local): macOS, kernel release 24.1.0. Remote window: WSL');
  expect(newReport({ ...facts, remoteName: 'ssh-remote+private.example' }).system_version)
    .toBe('Extension host (remote): Linux, kernel release 6.10.2. Remote window: Other remote');
  expect(newReport({ ...facts, location: 'unknown', platform: 'win32', release: '10.0.42' }).system_version)
    .toBe('Extension host: Windows, release 10.0.42');
  expect(newReport({ ...facts, location: 'unknown', platform: 'private-platform' }).system_version).toBe('');
  const malformed = { ...facts, extensionVersion: '1.2.3-/private/name', editorVersion: `${'1'.repeat(41)}.2.3`, release: '/private/release' };
  expect(newReport(malformed)).toMatchObject({ unodeai_version: '', vscode_version: '',
    system_version: 'Extension host (remote): Linux. Remote window: SSH' });
});

it('rejects snapshots with missing, extra or non-text fields', () => {
  const values = newReport(facts);
  expect(reportValues(values)).toEqual(values);
  expect(reportValues(undefined)).toBeUndefined();
  expect(reportValues(null)).toBeUndefined();
  expect(reportValues('not a snapshot')).toBeUndefined();
  expect(reportValues({ ...values, recipient: 'other@example.net' })).toBeUndefined();
  expect(reportValues({ ...values, subject: 10 })).toBeUndefined();
  const { subject, ...rest } = values;
  expect(reportValues(rest)).toBeUndefined();
  const inheritedSubject = Object.assign(Object.create({ subject }), { ...rest, extra: '' });
  expect(reportValues(inheritedSubject)).toBeUndefined();
});

it('projects fixed connection labels and leaves unknown error details out', () => {
  const interruption = { schemaVersion: 1, kind: 'unknown', phase: 'unknown', retry: 'not-retryable' } as const;
  for (const status of [undefined, 200, 401.5, 600]) {
    const fields = reportProblemFields({ interruption, ...(status === undefined ? {} : { http: { status, code: 'private prose' } }) });
    expect(fields).toEqual({ connection_type: '', last_error: 'This turn was interrupted by an error and did not finish normally.', gateway_request_id: '' });
  }
  expect(reportProblemFields({ interruption, connection: { kind: 'claude-headless', billingKind: 'cli-account' } }).connection_type).toBe('Claude CLI');
  expect(reportProblemFields({ interruption, connection: { kind: 'codex-headless', billingKind: 'cli-account' } }).connection_type).toBe('Codex CLI');
  expect(reportProblemFields({ reason: 'invalid-response', billingKind: 'custom-account' }).connection_type).toBe('Custom gateway');
});

it('encodes email fields once and keeps subject line breaks out of mail headers', () => {
  const subject = 'Subject\r\nBcc: test@example.net\u2028&%';
  const report = formatReport({ ...newReport(facts), subject, actual_result: 'a\rb\r\nc\nd\ud800' });
  const { paste, url } = emailDraft(subject, report);
  const params = new URL(url).searchParams;
  expect(paste).toBe(false);
  expect(params.get('subject')).toBe('Subject Bcc: test@example.net &%');
  expect(Array.from(params.keys())).toEqual(['subject', 'body']);
  expect(params.get('body')).toContain('Actual result:\r\na\r\nb\r\nc\r\nd\ufffd');
});

it('uses the full draft at the cap and a grapheme-safe handoff beyond it', () => {
  const prefix = emailDraft('', '').url;
  const report = 'a'.repeat(1800 - prefix.length);
  expect(emailDraft('', report)).toEqual({ url: prefix + report, paste: false });
  expect(emailDraft('', report + 'a').paste).toBe(true);
  const character = '👩🏽‍💻';
  const shortened = emailDraft(character.repeat(90), '日本語'.repeat(400));
  expect(shortened.paste).toBe(true);
  expect(shortened.url.length).toBeLessThanOrEqual(1800);
  const params = new URL(shortened.url).searchParams;
  const subject = params.get('subject')!;
  expect(subject.length).toBeGreaterThan(0);
  expect(subject).toBe(character.repeat(Math.floor(subject.length / character.length)));
  expect(params.get('body')).toBe('Paste the report here.');
});

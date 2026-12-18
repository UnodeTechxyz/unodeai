import { homedir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { redactSecretText } from '../security/diagnosticRedaction';

const MAX_RAW_LINE = 2048;
const MAX_LINES = 3;
const MAX_EXCERPT = 500;
export const CODEX_STARTUP_FAILURE_SUMMARY = 'Codex CLI could not start. Open Settings → Providers → Codex CLI and press Check.';
const SEPARATOR = ' | ';
const GUIDANCE = 'Fix the problem it names, or choose another Codex CLI in Settings → Providers → Codex CLI → Choose program…';
const SYSTEM_FOLDERS = new Set([
  'ALLUSERSPROFILE', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'SYSTEMROOT', 'WINDIR',
]);
const PLAIN_VALUE = /^(?:true|false|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i;

function escapePattern(value: string): string {
  return value.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
}

/** One process's startup stderr. Discard overlong lines whole so a sliced credential cannot evade redaction. */
export class CodexStartupStderr {
  private pending = '';
  private overflow = false;
  private privateKey = false;
  private readonly lines: string[] = [];
  private readonly home: RegExp;
  private readonly environmentValues: RegExp | undefined;

  constructor(env: NodeJS.ProcessEnv, home = homedir()) {
    const forms = process.platform === 'win32' ? [home, home.replace(/\\/g, '/')] : [home];
    this.home = new RegExp('(?:' + forms.map(escapePattern).join('|') + ')(?=[/\\\\]|$)', process.platform === 'win32' ? 'gi' : 'g');
    const values = [...new Set(Object.entries(env).flatMap(([name, value]) => SYSTEM_FOLDERS.has(name.toUpperCase()) ? [] : value?.split(/\r?\n/) ?? [])
      .filter(value => value.trim().length >= 8 && value.length <= MAX_RAW_LINE && !PLAIN_VALUE.test(value.trim())))].sort((a, b) => b.length - a.length);
    this.environmentValues = values.length ? new RegExp(values.map(escapePattern).join('|'), 'g') : undefined;
  }

  push(chunk: string): void {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf('\n', from);
      const end = newline < 0 ? chunk.length : newline;
      const remaining = MAX_RAW_LINE - this.pending.length;
      if (end - from > remaining) this.overflow = true;
      this.pending += chunk.slice(from, Math.min(end, from + remaining));
      if (newline < 0) break;
      this.finishLine();
      from = newline + 1;
    }
  }

  private finishLine(): void {
    const line = stripVTControlCharacters(this.pending).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '').trim();
    this.pending = '';
    const overflow = this.overflow;
    this.overflow = false;
    if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(line)) this.privateKey = true;
    if (this.privateKey) {
      if (/-----END [^-]*PRIVATE KEY-----/i.test(line)) this.privateKey = false;
      return;
    }
    if (overflow || !line) return;
    let safe = line.replace(this.home, '~');
    // Drop assignments and credential-bearing records, including quoted values and environment dumps.
    if (/(?:^|\s|["'{,])[A-Z][A-Z0-9_]*\s*=/.test(safe)
      || /(?:^|\s|["'{,])[\w-]*(?:token|password|secret|api[_-]?key|authorization|credential|cookie)[\w-]*["']?\s*[:=]/i.test(safe)) return;
    if (this.environmentValues) safe = safe.replace(this.environmentValues, '[redacted]');
    safe = redactSecretText(safe);
    if (safe.length > MAX_EXCERPT) return;
    this.lines.push(safe);
    while (this.lines.length > MAX_LINES || this.lines.join(SEPARATOR).length > MAX_EXCERPT) this.lines.shift();
  }

  text(): string {
    this.finishLine();
    return this.lines.join(SEPARATOR);
  }
}

export function codexStartupFailureMessage(version: string | undefined, reason: string): string {
  const label = version ? 'Codex CLI ' + version : 'Codex CLI';
  return label + ' could not start: ' + reason + '\n' + GUIDANCE;
}

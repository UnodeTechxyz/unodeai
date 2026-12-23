import * as fs from 'node:fs';
import * as path from 'node:path';
import { WEB_ACCESS_HUMAN_WINDOW_MS } from './WebAccessPolicy';

/**
 * The hook command is the path inside double quotes. Measured runners (scripts/prototypes/claude-hook-runner-check.cjs):
 * - Windows, Claude CLI 2.1.335: `cmd.exe /c "<path>"`. cmd keeps those quotes only when no character of
 *   `& < > ( ) @ ^ |` is between them (`cmd /?`); otherwise it strips them and parses the path unquoted, where `&`
 *   splits it into two commands, `^` is removed, and a space makes cmd try shorter prefixes of the path as programs.
 *   Measured: `&`, `^`, and `@` with a space failed; the path ran unquoted with `( )`. Inside the kept quotes cmd
 *   still expands `%` and, with delayed expansion enabled in the registry, `!`.
 * - macOS, Claude CLI 2.1.337: sh; inside double quotes `$`, backtick, `"`, and `\` before those or another `\`
 *   (doubled/final backslash checked below) are not literal. Linux uses the same sh grammar; not yet measured.
 * - PowerShell would also treat the typographic quotes U+201C U+201D U+201E as quotes.
 * Refuse all of these and control characters on every platform. Every other character, for example
 * `' # ~ + , ; = [ ] { }`, a space and non-ASCII letters, ran on both measured runners, so a user whose temp folder
 * contains one (a username such as O'Brien) can still start Claude.
 */
const NON_LITERAL_PATH_CHAR = /[\u0000-\u001f\u007f"“”„$`%!&<>()@^|]/u;
export const SESSION_START_TIMEOUT_SECONDS = 10;
export const TOOL_GATE_HEARTBEAT_MS = 1_000;
const TOOL_GATE_LIVENESS_MS = { SessionStart: 3_000, PreToolUse: 10_000 };

export function claudeHookCommand(wrapper: string): string {
  // A doubled or final backslash would also be interpreted inside sh's double quotes.
  if (!wrapper || NON_LITERAL_PATH_CHAR.test(wrapper) || wrapper.includes('\\\\') || wrapper.endsWith('\\')) throw new Error('unsafe wrapper path');
  return `"${wrapper}"`;
}

export function claudeToolGateHook(wrapper: string) {
  return { matcher: '*', hooks: [{ type: 'command' as const, command: claudeHookCommand(wrapper), timeout: Math.ceil(WEB_ACCESS_HUMAN_WINDOW_MS / 1000) + 10 }] };
}

export function claudeSessionStartHook(wrapper: string) {
  return { hooks: [{ type: 'command' as const, command: claudeHookCommand(wrapper), timeout: SESSION_START_TIMEOUT_SECONDS }] };
}

/** Both entry points use the same wrapper grammar and carry their event-specific deadline. */
export function claudeToolGateWrapperSource(node: string, script: string, endpoint: string, token: string,
  platform: NodeJS.Platform, event: 'PreToolUse' | 'SessionStart' = 'PreToolUse'): string {
  const values = {
    ELECTRON_RUN_AS_NODE: '1',
    UNODE_CLAUDE_TOOL_GATE_URL: endpoint,
    UNODE_CLAUDE_TOOL_GATE_TOKEN: token,
    UNODE_CLAUDE_TOOL_GATE_TIMEOUT_MS: String(WEB_ACCESS_HUMAN_WINDOW_MS),
    UNODE_CLAUDE_TOOL_GATE_LIVENESS_MS: String(TOOL_GATE_LIVENESS_MS[event]),
    UNODE_CLAUDE_TOOL_GATE_EVENT: event,
  };
  const quote = (value: string) => {
    if (/[\r\n\0]/.test(value)) throw new Error('unsafe wrapper argument');
    if (platform === 'win32') {
      if (/[%!"]/.test(value)) throw new Error('unsafe cmd wrapper argument');
      return `"${value}"`;
    }
    return "'" + value.replace(/'/g, "'\\''") + "'";
  };
  const command = `${quote(node)} ${quote(script)}`;
  return platform === 'win32'
    ? ['@echo off', 'setlocal DisableDelayedExpansion', ...Object.entries(values).map(([key, value]) => `set ${quote(key + '=' + value)}`),
      command, 'if errorlevel 1 exit /b 2', 'exit /b 0', ''].join('\r\n')
    : ['#!/bin/sh', ...Object.entries(values).map(([key, value]) => `export ${key}=${quote(value)}`),
      command, 'status=$?', '[ "$status" -eq 0 ] && exit 0', 'exit 2', ''].join('\n');
}

export function claudeGateWrapperPaths(folder: string, platform: NodeJS.Platform) {
  const ext = platform === 'win32' ? 'cmd' : 'sh';
  const tool = path.join(folder, `claude-tool-gate.${ext}`);
  const session = path.join(folder, `claude-session-start.${ext}`);
  return { tool, session, hooks: { PreToolUse: [claudeToolGateHook(tool)], SessionStart: [claudeSessionStartHook(session)] } };
}

export function writeClaudeGateWrappers(folder: string, node: string, script: string, endpoint: string, token: string, platform: NodeJS.Platform) {
  const files = claudeGateWrapperPaths(folder, platform);
  const sources = [
    [files.tool, claudeToolGateWrapperSource(node, script, endpoint, token, platform)],
    [files.session, claudeToolGateWrapperSource(node, script, endpoint, token, platform, 'SessionStart')],
  ];
  const created: string[] = [];
  try {
    for (const [file, source] of sources) {
      fs.writeFileSync(file, source, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
      created.push(file);
      fs.chmodSync(file, 0o700);
    }
  } catch (error) {
    for (const file of created) { try { fs.unlinkSync(file); } catch { /* cleanup */ } }
    throw error;
  }
  return files;
}

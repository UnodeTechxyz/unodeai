import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { makePdf } from '../../office/pdf/__tests__/pdfFixtures';
import { WindowsPdfRasterizer } from '../../office/WindowsPdfRasterizer';
import { AUTHENTICODE_SCRIPT } from '../windowsAuthenticode';
import { PROCESS_CREATION_SCRIPT } from '../managedCli/processIdentity';
import { runWindowsPowerShell, windowsPowerShellEnvironment, windowsPowerShellPath } from '../windowsPowerShell';

const windows = process.platform === 'win32';
const legacyRun = promisify(execFile);
const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
const inputVariable = 'UNODE_TEST_INPUT';

function fixedRequest(cwd: string, script: string) {
  return { script, inputVariable, input: '', cwd, tmp: cwd, maxInputChars: 32, maxStdoutBytes: 4096, timeoutMs: 15_000 };
}

async function compare(cwd: string, script: string) {
  // Give the legacy transport the same module scope so the comparison measures stdin behavior.
  const legacyScript = '$env:PSModulePath = "$PSHOME\\Modules"\n' + script;
  const legacy = await legacyRun(windowsPowerShellPath(systemRoot),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-EncodedCommand', Buffer.from(legacyScript, 'utf16le').toString('base64')],
    { cwd, env: windowsPowerShellEnvironment(systemRoot, cwd, inputVariable, ''), windowsHide: true, timeout: 15_000 })
    .then(result => ({ ...result, code: 0 }), error => ({ stdout: error.stdout, stderr: error.stderr, code: error.code }));
  const actual = await runWindowsPowerShell(fixedRequest(cwd, script));
  expect(actual).toMatchObject({ status: 'exited', code: legacy.code, stdout: legacy.stdout });
  if (actual.status !== 'exited') throw Error(actual.detail);
  // The old stderr can be CLIXML and stdin stderr can be plain text. Compare the error identifiers.
  const errorId = (stderr: string) => /FullyQualifiedErrorId\s*:\s*(.*?)(?:_x000D_|[\r\n]|$)/.exec(stderr)?.[1];
  expect(errorId(actual.stderr)).toBe(errorId(legacy.stderr));
  expect(Boolean(actual.stderr)).toBe(Boolean(legacy.stderr));
  return actual;
}

it.runIf(windows)('Windows PowerShell stdin preserves block text and error exits', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'unode-ps-compat-'));
  try {
    const block = "function Show-Literal {\n\n@'\nquote ' and backslash \\\nlast line\n'@\n}\nShow-Literal";
    const crlfBlock = "function Show-Value {\r\n\r\n'one'\r\n}\r\nShow-Value";
    for (const [script, exit] of [
      [block, 0],
      [crlfBlock, 0],
      ["'before'; exit 7", 7],
      ["try {\nthrow 'fixture'\n} catch {\n'caught'\n} finally {\n'finally'\n}", 0],
      ["'before'; throw 'fixture'; 'after'", 1],
      ["'before'; Write-Error 'fixture'", 1],
      ["Write-Error 'fixture'; 'after'", 0],
    ] as const) expect((await compare(cwd, script)).code, script).toBe(exit);
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}, 120_000);

it.runIf(windows)('Windows PowerShell stdin preserves the constrained-language helper replies', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'unode-ps-constrained-'));
  try {
    for (const [script, prefix] of [[AUTHENTICODE_SCRIPT, 'UNODE-AC1'], [PROCESS_CREATION_SCRIPT, 'UNODE-PC1']]) {
      const actual = await compare(cwd, "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n" + script);
      expect(actual.code).toBe(3);
      expect(actual.stdout.trim()).toBe(prefix + ':CLM');
    }
  } finally { await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}, 60_000);

it.runIf(windows)('Windows PowerShell stdin rasterizes a generated PDF through the document runner', async () => {
  const pages: number[] = [];
  const result = await new WindowsPdfRasterizer().rasterize(
    await makePdf([{ text: 'Synthetic page' }]), new AbortController().signal, () => true,
    page => { pages.push(page.page); });
  expect(result).toMatchObject({ state: 'passed', total_pages: 1, staging_cleanup: 'removed' });
  expect(pages).toEqual([1]);
}, 90_000);

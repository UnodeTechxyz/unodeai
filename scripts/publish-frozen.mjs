#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PUBLIC_REPOSITORY } from './check-public-source-drop.mjs';
import { verifyPublicRelease, verifyVsixHash } from './public-release.mjs';

const PLAN = new URL('./mutation-ci-plan.json', import.meta.url);
const CLI = {
  ovsx: ['ovsx', 'bin', 'ovsx'],
  vsce: ['@vscode', 'vsce', 'vsce'],
};
const OIDC_KEYS = ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
const RUNTIME_KEYS = ['PATH', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR'];

function redactPublisherOutput(output, requestToken) {
  return output.replaceAll(requestToken, '[redacted]')
    .replace(/(?<![\w-])eyJ[\w-]*\.[\w-]+\.[\w-]*/g, '[redacted]')
    .replace(/([?&](?:[\w-]+[_-])?token=)[^&#\s"'<>]+/gi, '$1[redacted]');
}

export async function publishFrozen(argv, {
  env = process.env, root = process.cwd(), fetchImpl, log = console.log, launch = spawnSync,
} = {}) {
  const { values: args } = parseArgs({
    args: argv,
    options: {
      file: { type: 'string' }, sha256: { type: 'string' }, registry: { type: 'string', default: 'ovsx' },
      audit: { type: 'string' }, run: { type: 'string' }, 'dry-run': { type: 'boolean' }, oidc: { type: 'boolean' },
    },
  });
  if (!Object.hasOwn(CLI, args.registry)) throw new Error('Use --registry ovsx or --registry vsce.');
  if (args.oidc && args.registry !== 'vsce') throw new Error('Use --oidc only with --registry vsce.');
  if (!args.file?.toLowerCase().endsWith('.vsix')) throw new Error('Name the frozen package with --file <path.vsix>.');
  const bytes = readFileSync(args.file);
  const expected = args.sha256?.trim().toLowerCase();
  const hash = verifyVsixHash(bytes, expected);
  log('Verified SHA-256 ' + hash + ' (' + bytes.length + ' bytes).');

  const dryRun = args['dry-run'];
  if (dryRun && !args.audit && !args.run) {
    log('dry run: verified only the hash; no credentials or network used.');
    return;
  }
  if (!args.audit || !args.run) throw new Error('Supply --audit <release-audit.json> and --run <public release run ID>.');
  const inActions = env.GITHUB_ACTIONS === 'true';
  if (inActions && (env.GITHUB_REF_PROTECTED !== 'true' || args.run !== env.GITHUB_RUN_ID)) {
    throw new Error('Use the protected tag run that scheduled this publish job.');
  }
  const cli = join(root, 'node_modules', ...CLI[args.registry]);
  let publisherEnv;
  if (!dryRun) {
    if (!inActions || env.GITHUB_REPOSITORY !== PUBLIC_REPOSITORY || env.GITHUB_REF_TYPE !== 'tag') {
      throw new Error('Publish from the protected public release tag in GitHub Actions.');
    }
    if (args.registry === 'vsce' && !args.oidc) {
      throw new Error('Use --oidc to publish to Visual Studio Marketplace.');
    }
    if (OIDC_KEYS.some((key) => !env[key]?.trim())) {
      throw new Error('GitHub did not provide a publishing identity. Check the release job’s id-token permission.');
    }
    const runtimeEnv = Object.fromEntries(RUNTIME_KEYS.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
    if (args.oidc) {
      const help = launch(process.execPath, [cli, 'publish', '--help'], {
        cwd: root, env: runtimeEnv, encoding: 'utf8', windowsHide: true,
      });
      if (help.status !== 0 || !/^\s+--oidc\s/m.test(help.stdout)) {
        throw new Error('Use @vscode/vsce 4.1.1 or later to publish with --oidc.');
      }
    }
    // Registry options and stored credentials in the parent environment must never override OIDC.
    publisherEnv = { ...runtimeEnv, GITHUB_ACTIONS: 'true' };
    for (const key of OIDC_KEYS) publisherEnv[key] = env[key];
  }
  const audit = JSON.parse(readFileSync(args.audit, 'utf8'));
  const plan = JSON.parse(readFileSync(PLAN, 'utf8'));
  const receipt = await verifyPublicRelease({
    audit, runId: args.run, plan, acceptedHash: hash, vsix: bytes, token: env.GITHUB_TOKEN, fetchImpl,
    activeAttempt: inActions ? Number(env.GITHUB_RUN_ATTEMPT) : undefined,
  });
  if (inActions && (receipt.tag !== env.GITHUB_REF_NAME || ![receipt.commit, receipt.tagObject].includes(env.GITHUB_SHA))) {
    throw new Error('Release receipt differs from the triggering public tag.');
  }
  log(JSON.stringify(receipt));
  if (dryRun) {
    log('dry run: verified the release evidence. No registry credentials or upload used.');
    return receipt;
  }
  // Publish the bytes we verified, even if the caller's file changes during verification.
  const staging = mkdtempSync(join(tmpdir(), 'unode-publish-'));
  try {
    const file = join(staging, receipt.file);
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    const flags = args.registry === 'ovsx' ? ['--trusted-publishing', file] : ['--packagePath', file, '--oidc'];
    const result = launch(process.execPath, [cli, 'publish', ...flags], {
      cwd: root, env: publisherEnv, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', windowsHide: true,
    });
    const diagnostics = [result.stdout, result.stderr];
    if (result.error) diagnostics.push('Publisher spawn error: ' + result.error.message);
    if (result.signal) diagnostics.push('Publisher terminated by ' + result.signal + '.');
    for (const output of diagnostics) {
      if (output?.trim()) log(redactPublisherOutput(output, publisherEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN).trimEnd());
    }
    if (result.status !== 0 || result.error || result.signal) {
      const registry = args.registry === 'ovsx' ? 'Open VSX' : 'Visual Studio Marketplace';
      throw new Error(registry + ' publish failed. Check the registry before retrying.');
    }
    log('Published the verified VSIX at SHA-256 ' + hash + '.');
    return receipt;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publishFrozen(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

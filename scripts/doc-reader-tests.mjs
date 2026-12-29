import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DOC_READER_TESTS = [
  'src/__tests__/uxVocabulary.test.ts',
  'src/dialogs.priceCoefficient.test.ts',
  'src/mcp/__tests__/DeveloperGuide.test.ts',
  'src/__tests__/routeDocumentation.smoke.test.ts',
  'src/session/__tests__/OvernightWork.test.ts',
];

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = spawnSync(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=2',
    'scripts/doc-reader-tests.test.mjs', ...DOC_READER_TESTS,
  ], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}

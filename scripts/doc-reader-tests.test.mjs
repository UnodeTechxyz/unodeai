import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOC_READER_TESTS } from './doc-reader-tests.mjs';

/** Test files that name one of the documents only for a fixture of their own, and read no shipped copy. */
const FIXTURE_DOC_NAMES_ONLY = {
  'src/__tests__/ActivatedExtension.flows.test.ts': 'creates and indexes documentation in a temporary workspace',
  'src/__tests__/ActivatedImportedTeamReview.flows.test.ts': 'uses documentation paths in its temporary workspace',
  'scripts/ci-reuse-pr.test.mjs': 'names documentation paths in mocked Git diffs and reads only the workflow',
  'scripts/doc-reader-tests.test.mjs': 'scans test source for path strings and plants a reader',
  'scripts/run-mutation-changed.test.mjs': 'creates and deletes docs/other.md in a temporary Git repository',
  'src/backend/__tests__/CodexBackend.test.ts': 'uses documentation paths in temporary workspaces and protocol fixtures',
  'src/backend/__tests__/TaskContract.test.ts': 'uses documentation paths in task contract fixtures',
  'src/backend/__tests__/TaskContractSnapshotScope.test.ts': 'creates and reads docs/brief.md in temporary snapshot fixtures',
  'src/backend/__tests__/TeamTools.test.ts': 'uses documentation paths in temporary team workspaces',
  'src/backend/__tests__/TeamToolsAttemptLifecycle.test.ts': 'uses docs as a folder-scope fixture and reads a generated Word attachment',
  'src/backend/__tests__/WorkspaceToolsFolderAccess.test.ts': 'reads documentation from its temporary workspace',
  'src/backend/__tests__/WorkspaceToolsTemporaryFolder.test.ts': 'uses documentation paths in its temporary workspace',
  'src/host/__tests__/HostCompletionVerification.test.ts': 'uses documentation paths in temporary verification workspaces',
  'src/host/orchestration/__tests__/OrchestrationHostAdapter.fullAccessTaskScope.test.ts': 'uses documentation paths in its temporary workspace',
  'src/host/orchestration/__tests__/OrchestrationHostAdapter.test.ts': 'uses documentation paths in temporary orchestration workspaces',
  'src/security/__tests__/RepositoryCliConfig.test.ts': 'uses documentation paths in its temporary repository',
  'src/views/__tests__/AgentBuilderPanel.test.ts': 'uses documentation paths in panel fixtures',
  'src/views/__tests__/ChatViewProvider.test.ts': 'uses documentation paths in chat fixtures',
  'scripts/change-scope.test.mjs': 'checks the README packaging lane in the private workflow',
  'scripts/public-clean.test.mjs': 'writes and reads document names only in temporary export fixtures',
  'src/__tests__/ActivatedReportProblem.flows.test.ts': 'names SECURITY.md only in the expected URL',
  'src/backend/__tests__/MergeOrchestrator.test.ts': 'writes and reads README.md in its temporary repositories',
  'src/backend/__tests__/OpenAICompatBackend.test.ts': 'edits README.md in a temporary workspace',
  'src/backend/__tests__/WorkspaceToolsApplyEdit.test.ts': 'edits README.md in a temporary workspace',
  'src/backend/__tests__/WorkspaceToolsProtectedNames.test.ts': 'uses README.md as a file name in a temporary workspace',
  'src/backend/__tests__/WorkspaceToolsSecurity.test.ts': 'reads README.md from a temporary workspace',
  'src/backend/__tests__/WorkspaceToolsStrictTargets.test.ts': 'reads README.md from a temporary workspace',
  'src/backend/__tests__/WorktreeManager.test.ts': 'writes README.md in its temporary repository',
  'src/__tests__/runtimeLicenseText.test.ts': 'reads the README.md of packages under node_modules',
  'scripts/package-doc-gate.test.mjs': 'names README.md in planted git output',
  'src/backend/__tests__/WorkFamilyArtifacts.flows.test.ts': 'writes and reads analysis/README.md in a temporary workspace',
  'src/host/__tests__/windowsAuthenticode.test.ts': 'names a README.md path in a planted signature check',
  'src/__tests__/checkpointRestoreFlow.test.ts': 'names USAGE.md only in a comment',
  'src/backend/__tests__/CheckpointRestore.test.ts': 'names CHANGELOG and USAGE.md only in a comment',
  'src/backend/__tests__/Checkpoints.test.ts': 'names USAGE.md only in a comment',
  'src/backend/__tests__/ClaudeHeadlessBackend.test.ts': 'names SECURITY.md only in a comment',
  'src/backend/__tests__/WorkspaceToolsRawCheckpoints.test.ts': 'names USAGE.md only in a comment',
  'src/backend/__tests__/posixCodexNpmClosure.test.ts': 'uses synthetic npm package README.md buffers, not shipped documents',
};

/**
 * A test file that may read a shipped document: it names one (or the wiki folder) and reads a file or a folder. It
 * over-finds on purpose; a file it finds is in the lane or on the fixture list with its reason.
 */
const DOC_NAME = /(?:^|[\\/'"`\s(,])(?:README|USAGE|CHANGELOG|SECURITY)\.md\b|docs[\\/][^\s'"]+\.(?:md|html|cjs)\b|['"]docs['"]\s*,/;
const FILE_READ = /\b(?:readFileSync|readFile|readdirSync|readdir|createReadStream)\s*\(/;
function mayReadRepositoryDoc(text) {
  return DOC_NAME.test(text) && FILE_READ.test(text);
}

function unitTestFiles() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'out') continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (/\.test\.(?:ts|mjs)$/.test(entry.name)) found.push(child);
    }
  };
  // vitest's own include list: src/**/*.test.ts, tools/**/*.test.mjs, scripts/**/*.test.mjs.
  for (const top of ['src', 'scripts', 'tools']) walk(top);
  return { root, files: found.sort() };
}

function unlistedReaders(readers) {
  return readers.filter((file) => !DOC_READER_TESTS.includes(file) && !Object.hasOwn(FIXTURE_DOC_NAMES_ONLY, file));
}

describe('documentation reader coverage', () => {
  it('reports a new reader outside the shared list', () => {
    const planted = 'src/new-reader.test.ts';
    const source = "readFileSync(join(ROOT, 'docs', 'guide.md'), 'utf8')";
    expect(unlistedReaders(mayReadRepositoryDoc(source) ? [planted] : [])).toEqual([planted]);
    expect(mayReadRepositoryDoc("readdirSync(join(ROOT, 'docs', 'wiki'))")).toBe(true);
    expect(mayReadRepositoryDoc("readFileSync(new URL('../SECURITY.md', import.meta.url))")).toBe(true);
    expect(mayReadRepositoryDoc("expect(name).toBe('README.md')")).toBe(false);
  });

  it('lists every reader or documents its fixture', () => {
    const { root, files } = unitTestFiles();
    const readers = files.filter((file) => mayReadRepositoryDoc(readFileSync(join(root, file), 'utf8')));
    expect(unlistedReaders(readers)).toEqual([]);
    expect(DOC_READER_TESTS.filter((file) => !readers.includes(file) || Object.hasOwn(FIXTURE_DOC_NAMES_ONLY, file))).toEqual([]);
    expect(Object.keys(FIXTURE_DOC_NAMES_ONLY).filter((file) => files.includes(file) && !readers.includes(file))).toEqual([]);
  });
});

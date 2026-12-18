import esbuild from 'esbuild';
import { selectBuildProfile, buildIdentity, profileMarker } from './scripts/unode-build-profile.mjs';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DOCUMENT_WORKER_ENTRY, assertDocumentWorkerBundleGraph } from './scripts/document-worker-bundle.mjs';
import { PRESENTATION_WORKER_ENTRY, assertPresentationWorkerBundleGraph } from './scripts/presentation-worker-bundle.mjs';
import { WORKBOOK_WORKER_ENTRY, assertWorkbookWorkerBundleGraph } from './scripts/workbook-worker-bundle.mjs';
import { OFFICE_INVENTORY_WORKER_ENTRY, assertOfficeInventoryWorkerBundleGraph } from './scripts/office-inventory-worker-bundle.mjs';
import { OFFICE_EDIT_WORKER_ENTRY, assertOfficeEditWorkerBundleGraph } from './scripts/office-edit-worker-bundle.mjs';
import { OFFICE_ATTACHMENT_TYPE_WORKER_ENTRY, assertOfficeAttachmentTypeWorkerBundleGraph } from './scripts/office-attachment-type-worker-bundle.mjs';
import { OFFICE_RENDER_PURE_WORKER_ENTRY, assertOfficeRenderPureWorkerBundleGraph } from './scripts/office-render-pure-worker-bundle.mjs';
import { IMAGE_DECODE_WORKER_ENTRY, assertImageDecodeWorkerBundleGraph, copyWebpDecoderWasm } from './scripts/image-decode-worker-bundle.mjs';
import { CONTAINER_AUDIO_WORKER_ENTRY, assertContainerAudioWorkerBundleGraph } from './scripts/container-audio-worker-bundle.mjs';
import { runtimePackageDirectories } from './scripts/runtime-package-directories.mjs';
import { MANAGED_OFFICE_RUNNER_ENTRY, assertManagedOfficeRunnerBundleGraph } from './scripts/managed-office-runner-bundle.mjs';
import { docxEmbeddedNanoidPatch } from './scripts/docx-embedded-nanoid-patch.mjs';

const identity = buildIdentity(selectBuildProfile(process.argv.slice(2)));

const result = await esbuild.build({
  entryPoints: {
    extension: 'src/extension.ts',
    'content/PdfWorker': 'src/content/PdfWorker.ts',
    'content/PdfEditWorker': 'src/office/pdf/PdfEditWorker.ts',
    'content/OfficeWorker': 'src/content/OfficeWorker.ts',
    'content/WorkbookWorker': WORKBOOK_WORKER_ENTRY,
    'content/OfficeInventoryWorker': OFFICE_INVENTORY_WORKER_ENTRY,
    'content/OfficeEditWorker': OFFICE_EDIT_WORKER_ENTRY,
    'content/OfficeAttachmentTypeWorker': OFFICE_ATTACHMENT_TYPE_WORKER_ENTRY,
    'content/OfficeRenderPureWorker': OFFICE_RENDER_PURE_WORKER_ENTRY,
    'content/ImageDecodeWorker': IMAGE_DECODE_WORKER_ENTRY,
    'content/ContainerAudioWorker': CONTAINER_AUDIO_WORKER_ENTRY,
    'content/document/DocumentRenderWorker': DOCUMENT_WORKER_ENTRY,
    'office/PresentationWorker': PRESENTATION_WORKER_ENTRY,
    'office/DocumentRunner': MANAGED_OFFICE_RUNNER_ENTRY,
    'skills/SkillActionRunner': 'src/skills/SkillActionRunner.ts',
    'media/voice/VoiceCaptureChild': 'src/media/voice/VoiceCaptureChild.ts',
    'backend/cliClosureWorker': 'src/backend/cliClosureWorker.ts',
  },
  outdir: 'out',
  bundle: true,
  plugins: [docxEmbeddedNanoidPatch],
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: false,
  external: ['vscode', 'bufferutil', 'utf-8-validate'],
  // jsonc-parser's `main` is a UMD build whose factory receives `require` as a parameter, so a bundler cannot
  // see its internal modules and the bundle fails at runtime. Its ESM build bundles cleanly.
  alias: { 'jsonc-parser': './node_modules/jsonc-parser/lib/esm/main.js' },
  metafile: true,
  logLevel: 'info',
  define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true', __BUILD_SHA__: JSON.stringify(identity.stamp), __UNODE_BUILD_PROFILE__: JSON.stringify(profileMarker(identity)) },
});

// ws must stay pure JavaScript, even on the machine that happens to have an optional peer installed.
const nativeAccelerators = /(?:^|[\\/])(?:bufferutil|utf-8-validate)(?:$|[\\/])/;
if (Object.keys(result.metafile.inputs).some(path => nativeAccelerators.test(path)) ||
    Object.values(result.metafile.outputs).some(output => output.imports.some(item => nativeAccelerators.test(item.path)))) {
  throw new Error('Optional ws native accelerators must not enter the runtime bundle.');
}
const runtimePackages = runtimePackageDirectories(Object.keys(result.metafile.inputs));
assertDocumentWorkerBundleGraph(result.metafile);
assertPresentationWorkerBundleGraph(result.metafile);
assertManagedOfficeRunnerBundleGraph(result.metafile);
assertWorkbookWorkerBundleGraph(result.metafile);
assertOfficeInventoryWorkerBundleGraph(result.metafile);
assertOfficeEditWorkerBundleGraph(result.metafile);
assertOfficeAttachmentTypeWorkerBundleGraph(result.metafile);
assertOfficeRenderPureWorkerBundleGraph(result.metafile);
assertImageDecodeWorkerBundleGraph(result.metafile);
assertContainerAudioWorkerBundleGraph(result.metafile);
// The one WebAssembly file the extension ships: libwebp's decoder, unchanged and held to its pinned hash.
copyWebpDecoderWasm();
writeFileSync(
  'out/bundle-runtime-packages.json',
  `${JSON.stringify(runtimePackages, null, 2)}\n`,
);

writeFileSync('out/unode-build-profile.json', JSON.stringify(identity) + '\n');

const gateTarget = join(process.cwd(), 'out', 'claudeToolGate.cjs');
mkdirSync(dirname(gateTarget), { recursive: true });
copyFileSync(join(process.cwd(), 'src', 'claudeToolGate.cjs'), gateTarget);

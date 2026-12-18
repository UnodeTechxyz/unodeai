/*
 * v0.9.111 (PDF route guidance): a Claude member is told which document tools it actually has, by the names this
 * session registered and how to load a deferred one, the route for text-and-table PDFs and for charts, and where
 * working files go. Through the real backend's first-turn composition with the host's own file tools; the guidance
 * function's branches are checked directly. What the model then chooses is not something these checks can show.
 */
import { EventEmitter } from 'events';
import { afterEach, describe, expect, it } from 'vitest';
import { TranscriptClaudeBackend as ClaudeHeadlessBackend } from './TranscriptClaudeBackend';
import type { AgentConfig } from '../../types';
import { saveHost } from './attachmentSaveFixtures';
import { removeTemporaryFolders } from './pathSafetyFixtures';
import { claudeDocumentRouteGuidance } from '../claudeDocumentRouteGuidance';
import { documentRouteRenderer } from './documentRouteFixtures';
import { DOCUMENT_AUTHORING_GUIDANCE } from '../../content/document/DocumentTool';

afterEach(removeTemporaryFolders);

function fakeSpawn() {
  return (_cmd: string, _args: string[]) => {
    const proc = new EventEmitter() as any;
    proc.pid = 4321; proc.exitCode = null;
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdout.setEncoding = () => undefined; proc.stderr.setEncoding = () => undefined;
    proc.stdin = { write: () => true, end: () => undefined };
    proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0); return true; };
    setTimeout(() => proc.emit('spawn'), 0);
    return proc;
  };
}

async function firstTurnText(allowedTools: string[], capabilities?: string[], deps: { restrictShell?: boolean } = {}) {
  const h = await saveHost(capabilities ? { capabilities } : {});
  const config: AgentConfig = { id: 'claude-1', name: 'Claude Dev', role: 'developer', skill: '',
    provider: { providerId: 'anthropic', apiKeySecretName: 'ANTHROPIC_API_KEY' }, model: 'claude-sonnet-4-5',
    systemPrompt: 'Follow the role.', autoApprove: true, allowedTools, backend: 'claude', workingDirectory: h.root };
  // As the host wires it: write_document is offered once a document renderer is set.
  const tools = h.tools('claude-1'); tools.setDocumentRenderer(await documentRouteRenderer());
  const backend = new ClaudeHeadlessBackend(config, undefined, undefined, { spawn: fakeSpawn() as any, writeRoots: [h.root],
    delegationContentAssets: h.assets, hostFileTools: tools, ...deps });
  await backend.start({} as NodeJS.ProcessEnv, { pin: 'take' });
  try {
    const text = String((backend as any).composeTurnText('Deliver the plan as a PDF with tables and charts.', {}));
    return { text, files: (backend as any).bridgeIds.files as string, commandTools: (backend as any).hostCommandToolNames() as string[] };
  } finally { await backend.stop(50); await h.assets.dispose(); }
}

describe('Claude document route guidance (v0.9.111)', () => {
  it('names the offered document tools as this session registered them, with the loader for a deferred tool', async () => {
    const { text, files } = await firstTurnText(['read', 'write', 'execute']);
    expect(text).toContain('## Document tools in this session');
    expect(text).toContain(DOCUMENT_AUTHORING_GUIDANCE);
    const writeDocument = `mcp__${files}__write_document`;
    expect(text).toContain(writeDocument);
    const select = text.match(/ToolSearch \("select:([^"]+)"\)/)?.[1]?.split(',') ?? [];
    expect(select).toContain(writeDocument);
    // Every name it offers is one the files bridge registers, never a bare or invented alias.
    expect(select.every(name => name.startsWith(`mcp__${files}__`))).toBe(true);
    expect(text).toMatch(/write_document for bar and line charts/); expect(text).toMatch(/no image blocks/);
    expect(text).toMatch(/a script you run with commands/);
    expect(text).toMatch(/prefer an environment inside the working folder/);
    // Where working files go: the CLI's own directories are not access, and a granted destination the user named stays.
    expect(text).toContain('## Where working files go (host setting)');
    expect(text).toMatch(/not UnodeAi folder access/);
    expect(text).toMatch(/destination the user named and UnodeAi gave access to is still where the deliverable goes/);
  });

  it('offers no script route and no install advice to a member that cannot run commands', async () => {
    const { text } = await firstTurnText(['read', 'write']);
    expect(text).toContain('## Document tools in this session');
    expect(text).not.toMatch(/a script you run with commands/);
    expect(text).not.toMatch(/must be installed/);
  });

  it('offers no script route to a member whose shell is restricted, though its command tools are registered', async () => {
    // Codex's audit of 9a384a98, N2: restricted Folder Access disallows the CLI's shell and makes run_command refuse.
    const { text, commandTools } = await firstTurnText(['read', 'write', 'execute'], ['read', 'write', 'execute'], { restrictShell: true });
    expect(commandTools).toContain('run_command');
    expect(text).toContain('## Document tools in this session');
    expect(text).not.toMatch(/a script you run with commands/);
    expect(text).not.toMatch(/must be installed/);
  });

  it('advertises no document tool and no working-file guidance to a read-only member', async () => {
    const { text } = await firstTurnText(['read'], ['read']);
    expect(text).not.toContain('## Document tools in this session');
    expect(text).not.toContain('## Where working files go (host setting)');
    expect(text).not.toMatch(/__write_document/);
  });

  it('names no tool while no files bridge has registered it', async () => {
    const h = await saveHost();
    const tools = h.tools('claude-1'); tools.setDocumentRenderer(await documentRouteRenderer());
    const config: AgentConfig = { id: 'claude-1', name: 'Claude Dev', role: 'developer', skill: '',
      provider: { providerId: 'anthropic', apiKeySecretName: 'ANTHROPIC_API_KEY' }, model: 'claude-sonnet-4-5',
      systemPrompt: 'Follow the role.', autoApprove: true, allowedTools: ['read', 'write'], backend: 'claude', workingDirectory: h.root };
    // Not started: the files bridge does not exist yet, so no tool name can be one it registered.
    const backend = new ClaudeHeadlessBackend(config, undefined, undefined, { spawn: fakeSpawn() as any, writeRoots: [h.root], hostFileTools: tools });
    try {
      const text = String((backend as any).composeTurnText('Deliver a PDF.', {}));
      expect(text).not.toContain('## Document tools in this session');
    } finally { await h.assets.dispose(); }
  });

  it('lists only the chart routes this member has', () => {
    const base = { name: (tool: string) => `mcp__files__${tool}`, writeDocument: true, writePresentation: false, buildOffice: false, exportPdf: false, commands: false };
    expect(claudeDocumentRouteGuidance(base)).toMatch(/write_document for bar and line charts/);
    const office = claudeDocumentRouteGuidance({ ...base, buildOffice: true, exportPdf: true })!;
    expect(office).toMatch(/build_office for a DOCX or PPTX, then export_pdf/);
    expect(office).toMatch(/not a report layout unless the user wants slides/);
    // build_office alone makes no PDF, so it is not offered as a chart route for one.
    expect(claudeDocumentRouteGuidance({ ...base, buildOffice: true })).not.toMatch(/build_office for a DOCX or PPTX/);
    expect(claudeDocumentRouteGuidance({ ...base, writeDocument: false })).toBeUndefined();
  });
});

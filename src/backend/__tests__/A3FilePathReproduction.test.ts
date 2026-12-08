import { it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { WorkspaceTools } from '../WorkspaceTools';
import { OpenAICompatBackend } from '../OpenAICompatBackend';
import { XmlToolProtocol } from '../toolProtocol/XmlToolProtocol';
import { NativeToolProtocol } from '../toolProtocol/NativeToolProtocol';
import { responsesTool } from '../ResponsesTransport';
import { assertA3Schemas } from './a3SchemaFixture';
import { saveHost } from './attachmentSaveFixtures';
import { removeTemporaryFolders } from './pathSafetyFixtures';
import { normalizeFilePath, filePathAliasSchema } from '../FilePathAlias';

it('A3 real host canonical and alias calls have identical bytes; invalid inputs have no effect', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-a3-'));
  const file = path.join(root, 'fixture.txt');
  try {
    const tools = new WorkspaceTools(root, new Set(['read', 'write']), 'a3');
    for (const name of ['read_file', 'apply_edit', 'write_file']) {
      const extras = name === 'apply_edit' ? { old_string: 'A3', new_string: 'A4' } : name === 'write_file' ? { content: 'replacement' } : {};
      await fs.writeFile(file, 'A3 harmless fixture');
      const canonical = await tools.run(name, { path: 'fixture.txt', ...extras });
      expect(canonical.status).toBe('success');
      const bytes = await fs.readFile(file);
      for (const selectors of [{ file_path: 'fixture.txt' }, { path: 'fixture.txt', file_path: 'fixture.txt' }]) {
        await fs.writeFile(file, 'A3 harmless fixture');
        const result = await tools.run(name, { ...selectors, ...extras });
        expect(result.status).toBe('success');
        expect(result.output).toBe(canonical.output);
        expect(await fs.readFile(file)).toEqual(bytes);
      }
      await fs.writeFile(file, 'A3 harmless fixture');
      const evidence = tools.taskAttemptEvidence();
      for (const selectors of [{ path: 'fixture.txt', file_path: 'other.txt' }, { path: 'fixture.txt', file_path: 'fixture.txt ' },
        { path: 42 }, { file_path: null }, { path: 'fixture.txt', file_path: false }]) {
        const result = await tools.run(name, { ...selectors, ...extras });
        expect(result.status).toBe('failed');
        expect(result.output).toMatch(/two values differ|Use a string/);
        expect(result.observedRead).toBeUndefined();
        expect(result.readReceipt).toBeUndefined();
        expect(tools.fileEffectTarget(name, selectors)).toBeUndefined();
        expect(tools.taskAttemptEvidence()).toEqual(evidence);
        expect(await fs.readFile(file, 'utf8')).toBe('A3 harmless fixture');
      }
      expect((await tools.run(name, extras)).output).toContain('missing required parameter(s): path');
    }
  } finally {
    await fs.unlink(file);
    await fs.rmdir(root);
  }
});

it('A3 exact single-file allowlist and pure raw-string normalization', () => {
  const allow = ['read_file', 'write_file', 'apply_edit', 'delete_file', 'go_to_definition', 'find_references',
    'read_workbook', 'inspect_office', 'read_image', 'view_pdf_pages', 'save_attachment', 'save_generated_asset',
    'write_document', 'write_presentation', 'edit_office', 'edit_workbook', 'write_workbook', 'recalculate_workbook'];
  for (const name of allow) {
    const args = { file_path: ' a ', nested: { file_path: 'nested' }, other: 3 };
    const normalized = normalizeFilePath(name, args);
    expect(normalized.args).toEqual({ path: ' a ', nested: args.nested, other: 3 });
    expect(args).not.toHaveProperty('path');
    expect(normalizeFilePath(name, normalized.args!)).toEqual(normalized);
    expect(normalizeFilePath(name, { path: 'A', file_path: 'a' }).error).toContain('two values differ');
    for (const bad of [undefined, null, 0, false, {}, []]) {
      expect(normalizeFilePath(name, { path: bad, file_path: 'a' }).error).toContain('string');
      expect(normalizeFilePath(name, { path: 'a', file_path: bad }).error).toContain('string');
    }
    expect(normalizeFilePath(name, { source_ref: 'asset' }).args).toEqual({ source_ref: 'asset' });
    expect(normalizeFilePath(name, { file_path: '' }).args).toEqual({ path: '' });
    const schema = { type: 'object', properties: { path: { type: 'string' }, other: { type: 'string' } },
      required: ['path', 'other'], additionalProperties: false };
    expect(filePathAliasSchema(name, schema)).toEqual({ ...schema, properties: { ...schema.properties, file_path: { type: 'string' } }, required: ['other'] });
    expect(filePathAliasSchema(name, { type: 'object', properties: schema.properties })).not.toHaveProperty('required');
  }
  for (const name of ['list_dir', 'search_files', 'delete_dir', 'transcribe_audio', 'export_pdf', 'edit_pdf', 'convert_pdf_to_docx', 'apply_patch', 'build_office', 'transform_workbook', 'foreign']) {
    const args = { file_path: 'a', path: 'b' };
    expect(normalizeFilePath(name, args).args).toBe(args);
    expect(filePathAliasSchema(name, args)).toBe(args);
  }
});

it('A3 API JSON XML and legacy aliases reach the host', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-a3-api-'));
  const file = path.join(root, 'fixture.txt');
  try {
    await fs.writeFile(file, 'A3 harmless fixture');
    const backend = new OpenAICompatBackend({ id: 'a3', name: 'A3', role: 'developer', skill: '', provider: { providerId: 'custom', apiKeySecretName: 'UNUSED' },
      model: 'fixture', systemPrompt: '', autoApprove: true, allowedTools: ['read', 'write'], workingDirectory: root } as never,
      async () => { throw new Error('No model request expected'); });
    const route = backend as any;
    const specs = route.turnToolSpecs();
    const advertised = specs.map((spec: any) => ({ type: spec.type, function: spec.function }));
    const before = assertA3Schemas('API Chat', advertised, (tool) => tool.function);
    const responses = advertised.map((spec: any) => responsesTool(spec.function));
    expect(responses.every((tool: any) => tool.strict === false)).toBe(true);
    assertA3Schemas('API Responses', responses, tool => tool);
    assertA3Schemas('Workspace', new WorkspaceTools(root, new Set(['read', 'write'])).specs(), tool => tool.function);
    const xml = new XmlToolProtocol(specs);
    const native = new NativeToolProtocol(specs);
    const oldGuide = Buffer.byteLength(new XmlToolProtocol(before as any).renderToolGuide());
    const newGuide = Buffer.byteLength(xml.renderToolGuide());
    console.log('A3 XML guide bytes', oldGuide, newGuide, newGuide-oldGuide);
    for (const [parser, message] of [
      [xml, { content: '<read_file><file_path>fixture.txt</file_path></read_file>' }],
      [xml, { content: '<use_tool><tool>read_file</tool><file_path>fixture.txt</file_path></use_tool>' }],
      [native, { content: '<read_file><file_path>fixture.txt</file_path></read_file>' }],
      [native, { content: null, tool_calls: [{ id: '1', function: { name: 'read_file', arguments: '{"file_path":"fixture.txt"}' } }] }],
      [native, { content: null, tool_calls: [{ id: '2', function: { name: 'read_file', arguments: { file_path: 'fixture.txt' } } }] }],
    ] as const) {
      const [call] = parser.parseCalls(message as any);
      expect(call.args).toEqual({ file_path: 'fixture.txt' });
      expect(await route.routeToolCall(call.name, call.args)).toMatchObject({ ok: true, output: expect.stringContaining('A3 harmless fixture') });
    }
    for (const name of ['Read', 'Edit', 'Write']) {
      for (const key of name === 'Write' ? ['filename', 'filepath'] : ['filename', 'filepath', 'file']) {
        await fs.writeFile(file, 'A3 harmless fixture');
        const [call] = xml.parseCalls({ content: '<use_tool><tool>'+name+'</tool><'+key+'>fixture.txt</'+key+'><old_string>A3</old_string><new_string>A4</new_string><content>replacement</content></use_tool>' });
        expect(await route.routeToolCall(call.name, call.args)).toMatchObject({ ok: true });
      }
      const result = await route.routeToolCall(name, { path: 'fixture.txt', file_path: 'other.txt', content: 'bad', old_string: 'A3', new_string: 'bad' });
      expect(result).toMatchObject({ ok: false, output: 'Use path or file_path for the same file; the two values differ.' });
    }
    const [conflict] = xml.parseCalls({ content: '<read_file><path>fixture.txt</path><file_path>other.txt</file_path></read_file>' });
    expect(await route.routeToolCall(conflict.name, conflict.args)).toMatchObject({ ok: false });
    expect(route.aliasToolCall('LS', { file_path: '.' })).toEqual({ name: 'list_dir', args: { path: '.' } });
  } finally {
    await fs.unlink(file);
    await fs.rmdir(root);
  }
});

it('A3 invalid input never records a request file effect', async () => {
  const effects: unknown[] = [];
  const h = await saveHost({ onEffect: effect => effects.push(effect) });
  try {
    const tools = h.tools();
    await fs.writeFile(path.join(h.root, 'fixture.txt'), 'original');
    expect((await tools.run('write_file', { file_path: 'fixture.txt', content: 'changed' })).status).toBe('success');
    expect(effects).toHaveLength(1);
    const originalEffects = [...effects];
    for (const selectors of [{ path: 'fixture.txt', file_path: 'other.txt' }, { file_path: false }]) {
      expect((await tools.run('write_file', { ...selectors, content: 'bad' })).status).toBe('failed');
      expect((await tools.run('apply_edit', { ...selectors, old_string: 'changed', new_string: 'bad' })).status).toBe('failed');
    }
    expect(effects).toEqual(originalEffects);
    expect(await fs.readFile(path.join(h.root, 'fixture.txt'), 'utf8')).toBe('changed');
  } finally {
    await h.assets.dispose();
    await removeTemporaryFolders();
  }
});

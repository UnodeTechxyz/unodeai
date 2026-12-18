import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { parseMcpArgs, parseMcpEnvInput } from '../McpForm';
import { resolveServerPlaceholders } from '../McpPlaceholders';
import { resolveMcpSecretEnvironment } from '../McpSecretEnvironment';
import { createRealMcpClient } from '../RealMcpClient';
import { validateTeamFile } from '../../state/TeamFileSchema';
import type { MCPServerConfig } from '../../types';

const root = path.resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const guide = read('USAGE.md').split('### Developer guide: a local MCP tool\n')[1].split(/^#{1,3} /m)[0];
const field = (label: string) => {
  const line = guide.split('\n').find(row => row.includes(`**${label}**: `));
  expect(line, label).toBeDefined();
  return line!.split('`')[1];
};

function exampleConfig(): MCPServerConfig {
  const parsedEnv = parseMcpEnvInput(field('Add MCP Server: Environment'));
  expect(parsedEnv).toEqual({ ok: true });
  return {
    id: 'user-local-example-fixture',
    name: field('Add MCP Server: Name'),
    transport: 'stdio',
    command: field('Add MCP Server: Command'),
    args: parseMcpArgs(field('Add MCP Server: Arguments')),
  };
}

it('validates the documented local MCP configuration with the production form and registry schema', () => {
  const config = exampleConfig();
  expect(config).toEqual({
    id: 'user-local-example-fixture', name: 'Local example', transport: 'stdio',
    command: 'node', args: ['${WORKDIR}/docs/mcp-example.cjs'],
  });
  expect(validateTeamFile({ members: [], mcpServers: [config] }, undefined, { authority: 'host-owned' }).mcpServers)
    .toEqual([config]);
  expect(guide.split('```js\n')[1].split('\n```')[0] + '\n').toBe(read('docs/mcp-example.cjs'));
});

it('lists and calls the documented example through the real Test client', async () => {
  const config = resolveServerPlaceholders(exampleConfig(), { WORKDIR: root });
  expect(path.normalize(config.args![0])).toBe(path.join(root, 'docs', 'mcp-example.cjs'));
  const { env, secretValues } = await resolveMcpSecretEnvironment(config.env, () => undefined);
  const controller = new AbortController();
  // Use the current Node executable rather than depend on a particular PATH.
  const client = await createRealMcpClient({ ...config, command: process.execPath }, env, secretValues, controller.signal);
  try {
    expect(await client.listTools()).toEqual([{
      name: 'example_status',
      description: 'Return a fixed example status.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }]);
    expect(await client.callTool('example_status', {})).toEqual({ output: 'Local example is ready.', isError: false });
  } finally {
    // RealMcpClient joins OwnedStdioTransport's per-platform process-tree cleanup.
    await client.close();
  }
  // It starts and stops a real program. The mutation worker's 5 s default is too short for that on a slow machine.
}, 30_000);

it('checks every quoted developer guide UI label against the current source', () => {
  const sources: Record<string, [string, string]> = {
    'UnodeAi: Open Marketplace': ['package.json', '"title": "UnodeAi: Open Marketplace"'],
    'Marketplace': ['src/views/MarketplacePanel.ts', '<h1>Marketplace</h1>'],
    'Integrations': ['src/views/MarketplacePanel.ts', '>Integrations</button>'],
    'Add MCP server': ['src/views/MarketplacePanel.ts', '>Add MCP server</button>'],
    'Add MCP Server': ['src/extension.ts', "title: 'Add MCP Server'"],
    'Add with guided form': ['src/extension.ts', "label: '$(server) Add with guided form'"],
    'Your integrations': ['src/views/MarketplacePanel.ts', '>Your integrations</h2>'],
    'Test': ['src/views/MarketplacePanel.ts', "testRunning ? 'Stop' : 'Test'"],
    'Approve & Test': ['src/extension.ts', "'Skip', 'Approve & Test'"],
    'Grant to\u2026': ['src/views/MarketplacePanel.ts', '>Grant to\u2026</button>'],
    'Available on the next request': ['src/mcp/IntegrationGrants.ts', "'Available on the next request'"],
    'Available after the next start': ['src/mcp/IntegrationGrants.ts', "'Available after the next start'"],
    ...Object.fromEntries(['Name', 'Transport', 'Command', 'Arguments', 'Environment', 'Endpoint'].map(name => [
      `Add MCP Server: ${name}`, ['src/extension.ts', `title: 'Add MCP Server: ${name}'`],
    ] as const)),
    ...Object.fromEntries(['stdio', 'streamable-http', 'sse'].map(label => [
      label, ['src/extension.ts', `label: '${label}'`],
    ] as const)),
  };
  const quoted = [...new Set([...guide.matchAll(/\*\*([^*]+)\*\*/g)].map(match => match[1]))].sort();
  expect(quoted).toEqual(Object.keys(sources).sort());
  for (const label of quoted) {
    const [file, literal] = sources[label];
    expect(read(file), label).toContain(literal);
  }
});

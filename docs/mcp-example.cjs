// A local, read-only MCP example. Stdout is reserved for JSON-RPC messages.
const { createInterface } = require('node:readline');

const tool = {
  name: 'example_status',
  description: 'Return a fixed example status.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

createInterface({ input: process.stdin }).on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request?.id === undefined) return; // Notifications need no response.
  let result;
  let error;
  switch (request.method) {
    case 'initialize':
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'local-example', version: '1.0.0' },
      };
      break;
    case 'ping': result = {}; break;
    case 'tools/list': result = { tools: [tool] }; break;
    case 'tools/call':
      if (request.params?.name === tool.name) {
        result = { content: [{ type: 'text', text: 'Local example is ready.' }] };
        break;
      }
      error = { code: -32602, message: 'Unknown tool' };
      break;
    default: error = { code: -32601, message: 'Method not found' };
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }),
  }) + '\n');
});

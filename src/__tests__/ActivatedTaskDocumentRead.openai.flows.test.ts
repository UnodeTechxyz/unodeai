import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { agent, fakeFetch, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, scripts, workspace,
  type chatScreen } from './support/activatedHarness';
import { docxClauses, docxInputs, taskDocumentContract, writeTaskDocuments } from './support/taskDocumentFixture';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const responsesModel = 'gpt-6.1-sol';
const responsesRequests: Record<string, any>[] = [];
const documentTool = 'read_task_document';
const results: string[] = [];
const answer = 'Clause 4 conflicts: 15 days and 30 days [[D1:1-1]] [[D2:1-1]]. See Currency [[D3:3-3]].';

async function fetchForDocuments(input: unknown, init?: { body?: unknown; signal?: AbortSignal }): Promise<Response> {
  if (!String(input).endsWith('/responses')) return fakeFetch(input, init);
  const request = JSON.parse(String(init?.body));
  responsesRequests.push(request);
  const outputs = request.input.filter((item: { type: string }) => item.type === 'function_call_output');
  const index = outputs.length;
  const output = index < 4 ? [{
    type: 'function_call', status: 'completed', id: `fc_${index}`, call_id: `call_${index}`, name: documentTool,
    arguments: JSON.stringify({ input_id: index === 3 ? 'undeclared' : `doc-${index}` }),
  }] : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
  if (index) {
    await new Promise(resolve => setTimeout(resolve, 60));
    results.push(outputs.at(-1).output);
  }
  const response = { id: `response_${index}`, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5 } };
  return request.stream
    ? new Response(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    : new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
}

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, ready => { screen = ready.screen; }, {
  agents: [agent('pm', 'pm', 'PM', 'pm-model'), agent('senior-dev', 'dev', 'Dev', 'dev-model'),
    agent('senior-dev', 'responses', 'Responses', responsesModel)],
  fetch: fetchForDocuments,
});

it.each(['dev', 'responses'])('delivers three declared document reads and checked citations through %s', async worker => {
  await writeTaskDocuments(workspace);
  const original = await Promise.all(docxInputs.map(file => readFile(path.join(workspace, file))));
  const received: string[] = [];
  const resultStart = results.length;
  const responsesStart = responsesRequests.length;
  const marker = `Compare synthetic documents via ${worker}`;
  let report = '';
  let firstInventory: string[] = [];
  scripts.set('dev-model', async request => {
    const boundary = request.messages.map(message => message.role).lastIndexOf('user');
    const count = request.messages.slice(boundary + 1).filter(message => message.role === 'tool').length;
    if (count === 0) {
      expect(latestUser(request)).toContain('with input ID doc-2');
      firstInventory = request.tools!.map(spec => spec.function.name);
    } else {
      await new Promise(resolve => setTimeout(resolve, 60));
      received.push(lastToolResult(request)!);
    }
    if (count >= 4) return { text: answer };
    return { calls: [{ name: documentTool, args: { input_id: count === 3 ? 'undeclared' : `doc-${count}` } }] };
  });
  scripts.set('pm-model', request => {
    const input = latestUser(request);
    expect(request.tools?.filter(spec => spec.function.name === documentTool)).toEqual([]);
    if (input.includes('Async delegation result')) {
      report = input;
      return { text: `PM received the comparison from ${worker}.` };
    }
    if (!lastToolResult(request) && input.includes(marker)) return { calls: [{ name: 'dispatch_task',
      args: { agent: worker, instruction: marker, contract: taskDocumentContract() } }] };
    return { text: 'The comparison is underway.' };
  });
  await screen.select('pm');
  await screen.send(`${marker}: ${docxInputs.join(', ')}.`);
  await pumpWhile(() => worker === 'responses' ? responsesRequests.length === responsesStart : !firstInventory.length,
    screen.pump, { deadlineMs: 10_000, detail: () => JSON.stringify(replies('pm')) });
  if (worker === 'responses') firstInventory = responsesRequests[responsesStart].tools.map((tool: { name: string }) => tool.name);
  expect(firstInventory.filter(name => name === documentTool)).toEqual([documentTool]);
  await pumpWhile(() => !report.includes(answer), screen.pump, { deadlineMs: 10_000, detail: () => report || JSON.stringify(replies('pm')) });
  await pumpWhile(() => !replies('pm').some(text => text.includes(`PM received the comparison from ${worker}.`)), screen.pump,
    { deadlineMs: 10_000, detail: () => JSON.stringify(replies('pm')) });
  if (worker === 'responses') received.push(...results.slice(resultStart));
  expect(received).toHaveLength(4);
  expect(received[0]).toContain(docxClauses[0]);
  expect(received[1]).toContain(docxClauses[1]);
  expect(received[2]).toContain('¥ 円');
  expect(received[3]).toContain('Use only a declared input ID');
  expect(report).toContain('3 of 3 files read');
  expect(report).toContain('a.docx · lines 1–1 · source version');
  expect(report).toContain('b.docx · lines 1–1 · source version');
  expect(report).toContain('Some document content may be missing.');
  expect(await Promise.all(docxInputs.map(file => readFile(path.join(workspace, file))))).toEqual(original);
});

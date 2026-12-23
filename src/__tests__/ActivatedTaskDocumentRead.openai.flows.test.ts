import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { agent, fakeFetch, installActivatedExtension, lastToolResult, latestUser, pumpWhile, replies, scripts, workspace,
  type chatScreen } from './support/activatedHarness';
import { docxClauses, docxInputs, taskDocumentContract, writeTaskDocuments, writeTaskDocx } from './support/taskDocumentFixture';
import { TaskInputResolver } from '../backend/TaskContract';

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

it('delegates the Word views selected on a staged attachment in PM chat', async () => {
  const delivery = vi.spyOn(TaskInputResolver.prototype, 'reviewDocumentDelivery');
  restoreDelivery = () => delivery.mockRestore();
  const marker = 'Review the staged Word comparison';
  const source = path.join(workspace, 'selected.docx');
  await writeTaskDocx(source, 'Shared Word text', false, '<w:p>'
    + '<w:del w:id="1" w:author="Sam"><w:r><w:delText>Former clause</w:delText></w:r></w:del>'
    + '<w:ins w:id="2" w:author="Rae"><w:r><w:t>Current clause</w:t></w:r></w:ins></w:p>');
  const original = await readFile(source);
  const received: string[] = [];
  let dispatch = '';
  let refusal = '';
  let requests = 0;
  let report = '';
  scripts.set('dev-model', request => {
    const boundary = request.messages.map(message => message.role).lastIndexOf('user');
    const count = request.messages.slice(boundary + 1).filter(message => message.role === 'tool').length;
    if (count === 1 || count === 2) received.push(lastToolResult(request)!);
    if (count === 2) return { calls: [{ name: 'close_assignment', args: { review_evidence: {
      schemaVersion: 1, coverage: 'complete', findings: [], searches: [],
    } } }] };
    if (count > 2) return { text: 'The Word comparison is ready.' };
    return { calls: [{ name: documentTool, args: { input_id: `word#word-${count ? 'original' : 'accepted'}` } }] };
  });
  scripts.set('pm-model', request => {
    const input = latestUser(request);
    if (input.includes('Async delegation result')) {
      report = input;
      return { text: 'Word comparison received.' };
    }
    if (!input.includes(marker)) return { text: 'Waiting for the Word file.' };
    const assetId = /source_ref "(content-\d+)"/.exec(input)?.[1];
    expect(assetId).toBeDefined();
    expect(input).toContain('The person selected accepted, original.');
    const prior = lastToolResult(request) ?? '';
    if (requests === 1) refusal = prior;
    if (requests >= 2) {
      dispatch = prior;
      return { text: 'Word comparison dispatched.' };
    }
    const views = requests++ ? ['accepted', 'original'] : ['markup'];
    return { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: marker,
      contract: { ...taskDocumentContract(), review: { input_id: 'word' }, inputs: [{ input_id: 'word', kind: 'contentAsset', asset_id: assetId,
        purpose: marker, required: true, freshness: 'attempt-start', provenance: { kind: 'user-turn', source_refs: [] },
        word_views: views }] } } }] };
  });
  await screen.select('pm');
  const page = screen.page();
  page.dispatchElementEvent(page.elements.get('composer')!, 'drop', { preventDefault() {},
    dataTransfer: { files: [new File([new Uint8Array(original)], 'selected.docx')] } });
  await pumpWhile(() => !page.postedMessages.some((message: any) => message.command === 'attachmentChunk'),
    screen.pump, { deadlineMs: 5_000 });
  const strip = page.elements.get('attachmentChips')!;
  const controls = (node: any): any[] => [node, ...Array.from(node.children ?? []).flatMap(controls)];
  const details = controls(strip).find(node => node.children?.[0]?.textContent === 'Attach full Word text');
  expect(details).toBeDefined();
  const choices = controls(details).filter(node => node.type === 'checkbox');
  expect(choices.map(choice => choice.checked)).toEqual([false, false, false]);
  for (const choice of choices.slice(0, 2)) {
    choice.checked = true;
    page.dispatchElementEvent(choice, 'change');
  }
  await screen.send(marker);
  await pumpWhile(() => !report, screen.pump, { deadlineMs: 12_000, detail: () => JSON.stringify({ refusal, dispatch, received, replies: replies('pm') }) });
  expect(refusal).toContain('person did not select');
  expect(dispatch).toContain('Handle:');
  expect(received).toHaveLength(2);
  expect(received[0]).toContain('Current clause');
  expect(received[0]).not.toContain('Former clause');
  expect(received[1]).toContain('Former clause');
  expect(received[1]).not.toContain('Current clause');
  expect(report).toContain('The Word comparison is ready.');
  expect(report).toContain('[required input receipts] declared 2; read receipt not observed 0.');
  expect(delivery.mock.results.some(result => result.value?.required === 2 && result.value?.delivered === 2)).toBe(true);
  expect(await readFile(source)).toEqual(original);
});

let restoreDelivery: (() => void) | undefined;
afterEach(() => { restoreDelivery?.(); restoreDelivery = undefined; });

it.each([0, 1, 'unavailable'] as const)('shows a complete review claim beside Word delivery evidence (%s)', async delivered => {
  await writeTaskDocuments(workspace);
  if (delivered === 'unavailable') {
    const original = TaskInputResolver.prototype.reviewDocumentDelivery;
    const spy = vi.spyOn(TaskInputResolver.prototype, 'reviewDocumentDelivery').mockImplementation(function (this: TaskInputResolver, attemptId) {
      const receipt = original.call(this, attemptId);
      return receipt && { attemptId, required: receipt.required };
    });
    restoreDelivery = () => spy.mockRestore();
  }
  const marker = `Review synthetic Word documents with ${delivered} deliveries`;
  const contract = { ...taskDocumentContract(), review: { input_id: 'doc-0' } };
  const sentence = 'Reviewer reported complete coverage. ' + (delivered === 'unavailable'
    ? 'Evidence unavailable.' : `UnodeAi recorded ${delivered} of 3 documents as fully delivered.`);
  const row = `Reviewer: complete \u00b7 ${delivered === 'unavailable' ? 'Evidence unavailable' : `Delivered: ${delivered} of 3`}`;
  const pages = delivered === 1 ? 1 : 0;
  let report = '';
  let statusRequested = false;
  let status = '';
  scripts.set('dev-model', request => {
    const boundary = request.messages.map(message => message.role).lastIndexOf('user');
    const count = request.messages.slice(boundary + 1).filter(message => message.role === 'tool').length;
    if (pages && !count) return { calls: [{ name: documentTool, args: { input_id: 'doc-0' } }] };
    if (count === pages) return { calls: [{ name: 'close_assignment', args: { review_evidence: {
      schemaVersion: 1, coverage: 'complete', findings: [], searches: [],
    } } }] };
    return { text: 'Review fixture is complete.' };
  });
  scripts.set('pm-model', request => {
    const input = latestUser(request);
    if (input.includes('Async delegation result')) {
      report = input;
      if (!statusRequested) {
        statusRequested = true;
        const handle = /=== dev \(([^)]+)\) ===/.exec(input)?.[1];
        expect(handle).toBeDefined();
        return { calls: [{ name: 'inspect_task_status', args: { handles: [handle] } }] };
      }
      status = lastToolResult(request) ?? '';
      return { text: 'Review fixture received.' };
    }
    if (!lastToolResult(request) && input.includes(marker)) {
      return { calls: [{ name: 'dispatch_task', args: { agent: 'dev', instruction: marker, contract } }] };
    }
    return { text: 'Review underway.' };
  });
  await screen.select('pm');
  await screen.send(marker);
  await pumpWhile(() => !status, screen.pump, { deadlineMs: 10_000, detail: () => report || JSON.stringify(replies('pm')) });
  expect(report).toContain('Review fixture is complete.');
  expect(report).toContain(sentence);
  expect(status).toContain(sentence);
  await pumpWhile(() => !screen.transcript().includes(row), screen.pump, { deadlineMs: 10_000, detail: screen.transcript });
  expect(screen.transcript()).toContain(`${sentence} Delivery records show the document text the host handed over.`);
});

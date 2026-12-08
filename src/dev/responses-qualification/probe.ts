import { responsesRequest, responsesTool } from '../../backend/ResponsesTransport';
import { parseSseEvents } from '../../backend/sseParser';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../params/ModelParamResolver';

export const QUALIFICATION_MODEL = 'gpt-6.1-sol';
export const QUALIFICATION_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type QualificationEffort = typeof QUALIFICATION_EFFORTS[number];
export { DEFAULT_MAX_OUTPUT_TOKENS };

const tool = {
  type: 'function',
  name: 'qualification_lookup',
  description: 'Look up a synthetic value by name.',
  parameters: {
    type: 'object',
    properties: { name: { type: 'string' }, uppercase: { type: 'boolean' } },
    required: ['name'],
    additionalProperties: false,
  },
  strict: false,
};
const prompt = {
  role: 'user',
  content: 'Call qualification_lookup once with name "sample" and omit uppercase. After the tool result, reply with only its value, exactly as returned.',
};
const value = 'cobalt-4827';

type Attempt = {
  requestFields: string[];
  httpStatus?: number;
  requestId?: string;
  responseId?: string;
  terminal?: string;
  usage?: Record<string, number>;
  reportedCost?: number;
  reasoningItems?: number;
  encryptedReasoningItems?: number;
};

type EffortResult = {
  effort: QualificationEffort;
  attempts: Attempt[];
  optionalArgumentPresent?: boolean;
  replayedToolResult: boolean;
  outcome: 'passed' | 'inconclusive' | 'blocked';
};

export interface ResponsesQualificationReceipt {
  date: string;
  connectionId: string;
  profileRevision: number;
  endpoint: string;
  model: string;
  shape: { stream: true; store: false; maxOutputTokens: number; tool: { type: 'function'; strict: false; optionalArguments: readonly string[] } };
  efforts: EffortResult[];
  outcome: EffortResult['outcome'];
  blockedReason?: string;
}

export class QualificationEgressBlocked extends Error {}

export async function runResponsesQualification(
  route: { connectionId: string; profileRevision: number; endpoint: string },
  card: { efforts: readonly QualificationEffort[]; maxOutputTokens: number; recordRequestIds: boolean },
  key: string,
  assertEgress: () => Promise<void>,
): Promise<ResponsesQualificationReceipt> {
  const shape = {
    stream: true, store: false, maxOutputTokens: card.maxOutputTokens,
    tool: { type: 'function', strict: false, optionalArguments: ['uppercase'] },
  } as const;
  const receipt: ResponsesQualificationReceipt = {
    date: new Date().toISOString(),
    ...route,
    model: QUALIFICATION_MODEL,
    shape,
    efforts: [],
    outcome: 'passed',
  };
  function permittedId(value: unknown) {
    const id = card.recordRequestIds ? opaqueId(value) : undefined;
    return id && !id.includes(key) ? id : undefined;
  }
  async function request(attempts: Attempt[], body: Record<string, unknown>) {
    await assertEgress();
    const attempt: Attempt = { requestFields: Object.keys(body).sort() };
    attempts.push(attempt);
    const response = await fetch(route.endpoint, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
    });
    attempt.httpStatus = response.status;
    const requestId = permittedId(response.headers.get('x-request-id'));
    if (requestId) attempt.requestId = requestId;
    if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      return undefined;
    }
    return completedOutput(parseSseEvents(response.body), attempt, permittedId);
  }

  async function roundTrip(result: EffortResult) {
    const requestShape = { ...shape, effort: result.effort };
    const output = await request(result.attempts,
      responsesRequest(QUALIFICATION_MODEL, requestShape, [prompt], [responsesTool(tool)]));
    const call = output && qualificationCall(output);
    if (!output || !call) return;
    result.optionalArgumentPresent = call.optionalArgumentPresent;
    const answer = await request(result.attempts, responsesRequest(QUALIFICATION_MODEL, requestShape,
      [prompt, ...output, { type: 'function_call_output', call_id: call.id, output: call.result }], []));
    result.replayedToolResult = answer !== undefined;
    if (answer && exactAnswer(answer, call.result)) result.outcome = 'passed';
  }

  for (const effort of card.efforts) {
    const result: EffortResult = { effort, attempts: [], replayedToolResult: false, outcome: 'inconclusive' };
    receipt.efforts.push(result);
    try {
      await roundTrip(result);
    } catch (error) {
      if (error instanceof QualificationEgressBlocked) {
        result.outcome = 'blocked';
        receipt.outcome = 'blocked';
        receipt.blockedReason = error.message;
        break;
      }
      // A provider error may contain credentials, arguments or opaque state. Keep only the receipt fields above.
    }
    if (result.outcome !== 'passed') receipt.outcome = 'inconclusive';
  }
  return receipt;
}

async function completedOutput(
  events: AsyncIterable<unknown>, attempt: Attempt, permittedId: (value: unknown) => string | undefined,
) {
  let output: Record<string, unknown>[] | undefined;
  for await (const event of events) {
    const frame = record(event);
    const type = frame?.type;
    if (type !== 'response.completed' && type !== 'response.failed' && type !== 'response.incomplete' && type !== 'error') continue;
    if (attempt.terminal) return undefined;
    attempt.terminal = type;
    const response = record(frame?.response);
    const responseId = permittedId(response?.id);
    if (responseId) attempt.responseId = responseId;
    const usage = record(response?.usage);
    const reportedUsage = {
      input_tokens: usage?.input_tokens, output_tokens: usage?.output_tokens, total_tokens: usage?.total_tokens,
      cached_tokens: record(usage?.input_tokens_details)?.cached_tokens,
      reasoning_tokens: record(usage?.output_tokens_details)?.reasoning_tokens,
    };
    for (const [field, count] of Object.entries(reportedUsage)) {
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) (attempt.usage ??= {})[field] = count;
    }
    if (typeof usage?.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) attempt.reportedCost = usage.cost;
    if (type !== 'response.completed' || response?.status !== 'completed' || !Array.isArray(response.output)) return undefined;
    output = response.output.map(record).filter(item => item !== undefined);
    if (output.length !== response.output.length) return undefined;
    const reasoning = output.filter(item => item.type === 'reasoning');
    attempt.reasoningItems = reasoning.length;
    attempt.encryptedReasoningItems = reasoning.filter(item => typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0).length;
  }
  return output;
}

function qualificationCall(output: Record<string, unknown>[]) {
  if (output.some(item => item.type !== 'reasoning' && item.type !== 'message' && item.type !== 'function_call')) return undefined;
  const calls = output.filter(item => item.type === 'function_call');
  if (calls.length !== 1) return undefined;
  const call = calls[0];
  const id = opaqueId(call.call_id);
  if (!id || call.name !== tool.name || call.status !== 'completed' || typeof call.arguments !== 'string') return undefined;
  const args = record(JSON.parse(call.arguments));
  if (args?.name !== 'sample' || Object.keys(args).some(key => key !== 'name' && key !== 'uppercase')
    || (args.uppercase !== undefined && typeof args.uppercase !== 'boolean')) return undefined;
  return { id, result: args.uppercase ? value.toUpperCase() : value, optionalArgumentPresent: Object.hasOwn(args, 'uppercase') };
}

function exactAnswer(output: Record<string, unknown>[], expected: string): boolean {
  const messages = output.filter(item => item.type === 'message');
  if (messages.length !== 1 || output.some(item => item.type !== 'message' && item.type !== 'reasoning')) return false;
  const [message] = messages;
  if (message.role !== 'assistant' || message.status !== 'completed' || !Array.isArray(message.content) || message.content.length !== 1) return false;
  const content = record(message.content[0]);
  return content?.type === 'output_text' && content.text === expected;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function opaqueId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

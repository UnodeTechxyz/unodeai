import type { AgentModelParams } from '../types';
import { modelRequiresResponses, type ResponsesRoute, type ResponsesShape } from '../routes/ResponsesCapabilities';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../params/ModelParamResolver';
import type { ChatMessage, ToolCall } from './OpenAICompatBackend';
import { sha256Utf8 } from '../compaction/ReadReferenceProjection';
import type { OpenAIStreamUsage } from './sseParser';

type Item = Record<string, unknown>;

export function responsesRequest(model: string, shape: ResponsesShape, input: readonly Item[], tools: readonly Item[]) {
  return {
    model, stream: shape.stream, store: false, max_output_tokens: shape.maxOutputTokens,
    ...(shape.effort === undefined ? {} : { reasoning: { effort: shape.effort } }),
    ...(shape.temperature === undefined ? {} : { temperature: shape.temperature }),
    ...(shape.topP === undefined ? {} : { top_p: shape.topP }),
    ...(shape.parallelToolCalls === undefined ? {} : { parallel_tool_calls: shape.parallelToolCalls }),
    ...(shape.encryptedReasoningInclude ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(shape.textFormat ? { text: { format: shape.textFormat } } : {}),
    ...(shape.toolChoice && tools.length ? { tool_choice: ['auto', 'none', 'required'].includes(shape.toolChoice)
      ? shape.toolChoice : { type: 'function', name: shape.toolChoice } } : {}),
    input, ...(tools.length ? { tools } : {}),
  };
}

export function responsesTool(fn: { name: string; description?: string; parameters: object }): Item {
  return { type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters, strict: false };
}

export function responsesShape(
  params: AgentModelParams, stream: boolean, maxOutputTokens: number,
): ResponsesShape {
  return {
    stream, maxOutputTokens, effort: params.reasoning_effort,
    temperature: params.temperature,
    topP: params.top_p === 1 ? undefined : params.top_p,
    textFormat: params.response_format,
    toolChoice: params.tool_choice,
  };
}

export function textProtocol(route: ResponsesRoute, endpointRefused: boolean): 'responses' | 'chat' {
  return !endpointRefused && modelRequiresResponses(route.connectionId, route.model) ? 'responses' : 'chat';
}

export function textProtocolRequest(protocol: ReturnType<typeof textProtocol>, model: string,
  messages: readonly { role: string; content: string }[], params: AgentModelParams = {}) {
  if (protocol === 'responses') {
    const { max_output_tokens, ...body } = responsesRequest(model,
      responsesShape(params, false, params.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS), messages, []);
    return params.max_tokens === undefined ? body : { ...body, max_output_tokens };
  }
  return { model, messages, stream: false,
      ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
      ...(params.max_tokens === undefined ? {} : { max_tokens: params.max_tokens }) };
}

export function textProtocolFailure(protocol: ReturnType<typeof textProtocol>, result: { ok: boolean; status: number; text: string }) {
  if (!result.ok) return result;
  if (protocol !== 'responses') return undefined;
  const response = responsesRecord(JSON.parse(result.text));
  return response?.status === 'failed' && response.error
    ? { status: 400, text: JSON.stringify({ error: response.error }) } : undefined;
}

export function textProtocolCompletion(protocol: ReturnType<typeof textProtocol>, json: string) {
  const data = JSON.parse(json);
  if (protocol === 'responses') {
    const output = completedResponsesOutput(data, new Set(), new Set());
    return { text: output.refused ? '' : output.text, data: { id: data.id, usage: responsesUsage(data) } };
  }
  const content = data?.choices?.[0]?.message?.content;
  return { text: typeof content === 'string' ? content : '', data };
}

export function responseRouteKey(route: ResponsesRoute): string {
  return JSON.stringify([route.connectionId, route.profileRevision, route.endpointBase, route.model]);
}

/** Only a refusal to carry this request can teach a compatibility repair. */
export function requestRefusal(status: number, body: string) {
  let error: Item | undefined;
  try { error = responsesRecord(responsesRecord(JSON.parse(body))?.error); } catch { /* Plain HTTP error text. */ }
  const detail = typeof error?.message === 'string' ? error.message : body.slice(0, 1000);
  const code = typeof error?.code === 'string' ? error.code : '';
  const param = typeof error?.param === 'string' ? error.param : undefined;
  const excluded = /quota|billing|insufficient (?:balance|credits?)|rate.limit|authenticat|unauthorized|forbidden|permission denied|invalid.*api.?key|timed? ?out|timeout|overloaded|content.policy/i
    .test(code + ' ' + String(error?.type ?? '') + ' ' + detail);
  return { detail, code, param, excluded, badRequest: !excluded && (status === 400 || status === 422) };
}

export function responsesProtocolRefusal(status: number, body: string): 'endpoint' | 'tools' | undefined {
  const { detail, code, param, excluded, badRequest } = requestRefusal(status, body);
  if (excluded) return undefined;
  if ([400, 404, 405, 422, 501].includes(status) && (code === 'unsupported_endpoint'
    || /(?:Cannot POST|no route for|unknown endpoint|unsupported endpoint)\s+[^\s"']*\/responses\b/i.test(detail)
    || /\/responses\b.{0,30}(?:is not supported|not implemented)/i.test(detail))) return 'endpoint';
  if (badRequest && (param === undefined || param === 'tools') && (code === 'tools_not_supported'
    || /(?:function tools|function calling|Responses tools) (?:is |are )?not supported/i.test(detail))) return 'tools';
  return undefined;
}

const fieldRejected = /deprecated|removed|unsupported|not supported|not permitted|not allowed|unknown|unrecognized|invalid|cannot|can't|must (?:not|be|equal)|may (?:not|only)|does not support|extra inputs?/i;

export function refusedRequestField(status: number, body: string, fields: readonly string[]): string | undefined {
  const refused = refusedRequestFields(status, body, fields);
  return refused.length === 1 ? refused[0] : undefined;
}

export function refusedRequestFields(status: number, body: string, fields: readonly string[]): string[] {
  const { detail, code, param, badRequest } = requestRefusal(status, body);
  if (!badRequest) return [];
  const explicit = /^(?:unsupported_parameter|unsupported_value|invalid_value|unknown_parameter)$/.test(code);
  const rejected = fieldRejected.test(detail);
  const named = new Set(detail.toLowerCase().split(/[^a-z0-9_.]+/).map(word => word.replace(/\.+$/, '')));
  return fields.filter(field => (field === param && (explicit || rejected)) || (rejected && named.has(field)));
}

/** A rejected value is applied only to the matching field on the next request to this route. */
export class RejectedRequestFields {
  private readonly values = new Map<string, Set<string>>();

  remember(field: string, value: unknown, isDefault = false): void {
    const known = this.values.get(field) ?? new Set<string>();
    if (known.size >= 32) known.delete(known.values().next().value!);
    known.add(JSON.stringify([isDefault, value]));
    this.values.set(field, known);
  }

  omitFrom(body: Record<string, unknown>, isDefault?: (field: string, value: unknown) => boolean): void {
    for (const [field, values] of this.values) {
      if (field in body && values.has(JSON.stringify([isDefault?.(field, body[field]) ?? false, body[field]]))) delete body[field];
    }
  }
}

export function hasResponsesImages(history: readonly ChatMessage[]): boolean {
  return history.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
}

export function responsesRecord(value: unknown): Item | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Item : undefined;
}

function argumentsObject(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { return responsesRecord(JSON.parse(value)) !== undefined; } catch { return false; }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export interface ResponsesTerminal {
  type: 'response.completed' | 'response.failed' | 'response.incomplete' | 'error';
  response: unknown;
}

export function responsesTerminal(event: Item): ResponsesTerminal | undefined {
  switch (event.type) {
    case 'response.completed':
    case 'response.failed':
    case 'response.incomplete':
      return { type: event.type, response: event.response };
    case 'error':
      return { type: event.type, response: event.response ?? { error: event.error ?? event } };
    default: return undefined;
  }
}

export function responsesUsage(response: unknown): OpenAIStreamUsage | undefined {
  const usage = responsesRecord(responsesRecord(response)?.usage);
  if (!usage) return undefined;
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const total = count(usage.total_tokens);
  const cache = count(responsesRecord(usage.input_tokens_details)?.cached_tokens);
  const reasoning = count(responsesRecord(usage.output_tokens_details)?.reasoning_tokens);
  const validCache = cache !== undefined && input !== undefined && cache <= input ? cache : undefined;
  const validReasoning = reasoning !== undefined && output !== undefined && reasoning <= output ? reasoning : undefined;
  if ([input, output, total, validCache, validReasoning].every(value => value === undefined)) return undefined;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: total,
    ...(validCache !== undefined ? { prompt_tokens_details: { cached_tokens: validCache } } : {}),
    ...(validReasoning !== undefined ? { completion_tokens_details: { reasoning_tokens: validReasoning } } : {}) };
}

export class InvalidResponsesOutput extends Error {
  constructor() { super('The Responses API did not return a valid completed response.'); }
}

export interface CompletedResponsesOutput {
  items: Item[];
  text: string;
  calls: ToolCall[];
  refused: boolean;
}

/** The terminal output is authoritative. Incremental item/argument events never grant dispatch authority. */
export function completedResponsesOutput(
  response: unknown, offered: ReadonlySet<string>, used: ReadonlySet<string>, requireEncryptedReasoning?: true,
): CompletedResponsesOutput {
  const value = responsesRecord(response);
  if (value?.status !== 'completed' || !Array.isArray(value.output)) throw new InvalidResponsesOutput();
  const items: Item[] = [];
  const calls: ToolCall[] = [];
  const seen = new Set(used);
  let text = '';
  let refused = false;
  let encryptedReasoning = false;
  for (const raw of value.output) {
    const item = responsesRecord(raw);
    if (item?.type === 'reasoning') {
      if (requireEncryptedReasoning && (typeof item.encrypted_content !== 'string' || !item.encrypted_content)) {
        throw new InvalidResponsesOutput();
      }
      encryptedReasoning ||= typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
    } else if (item?.type === 'function_call') {
      if (item.status !== 'completed' || !validId(item.call_id) || seen.has(item.call_id)
        || typeof item.name !== 'string' || !offered.has(item.name) || !argumentsObject(item.arguments)) {
        throw new InvalidResponsesOutput();
      }
      seen.add(item.call_id);
      calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else if (item?.type === 'message') {
      if (item.role !== 'assistant' || item.status !== 'completed' || !Array.isArray(item.content)) {
        throw new InvalidResponsesOutput();
      }
      for (const rawPart of item.content) {
        const part = responsesRecord(rawPart);
        if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text;
        else if (part?.type === 'refusal' && typeof part.refusal === 'string') {
          refused = true;
          text += part.refusal;
        } else throw new InvalidResponsesOutput();
      }
    } else throw new InvalidResponsesOutput();
    items.push(item);
  }
  if (calls.length && (refused || requireEncryptedReasoning && !encryptedReasoning)) throw new InvalidResponsesOutput();
  return { items, text, calls, refused };
}

function messageItem(message: ChatMessage): Item | undefined {
  if (typeof message.content === 'string') return message.content ? { role: message.role, content: message.content } : undefined;
  if (!Array.isArray(message.content)) return undefined;
  return {
    role: message.role,
    content: message.content.flatMap<Item>(part => part.type === 'image_url'
      ? [{ type: 'input_image', image_url: part.image_url.url, detail: 'auto' }]
      : part.type === 'text' ? [{ type: 'input_text', text: part.text }] : []),
  };
}

export function responsesPrefixes(history: readonly ChatMessage[]): string[] {
  let prefix = '';
  return history.map(message => {
    prefix = sha256Utf8(prefix + JSON.stringify([message.role, message.content, message.tool_calls, message.tool_call_id, message.hostIdentity]));
    return prefix;
  });
}

export interface ResponsesReplayEntry {
  prefix: string;
  items: readonly Item[];
}

export function encodeResponsesInput(history: readonly ChatMessage[], replay: ReadonlyMap<number, ResponsesReplayEntry>) {
  const input: Item[] = [];
  const measurement: ChatMessage[] = [];
  const sourceIndexes: number[] = [];
  const callIds = new Set<string>();
  const pairedResults = new Set<number>();
  const replayed = new Set<number>();
  let opaque = false;
  history.forEach((message, index) => {
    if (message.role === 'tool') {
      if (pairedResults.has(index)) {
        input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' });
        measurement.push(message);
      } else {
        const result: ChatMessage = { role: 'user', content: `[Earlier tool result] ${typeof message.content === 'string' ? message.content : ''}` };
        input.push(messageItem(result)!);
        measurement.push(result);
      }
      sourceIndexes.push(index);
      return;
    }
    const results = new Map<string, number>();
    for (let next = index + 1; history[next]?.role === 'tool'; next++) {
      const id = history[next].tool_call_id;
      if (id) results.set(id, results.has(id) ? -1 : next);
    }
    const calls = (message.tool_calls ?? []).filter(call => {
      if (!validId(call.id) || callIds.has(call.id) || !argumentsObject(call.function.arguments)) return false;
      const result = results.get(call.id);
      if (result === undefined || result < 0) return false;
      pairedResults.add(result);
      callIds.add(call.id);
      return true;
    });
    const entry = replay.get(index);
    // Never replay a call whose matching canonical result is absent (including an interrupted batch).
    const priorCalls = entry?.items.filter(item => item.type === 'function_call') ?? [];
    if (entry && priorCalls.length === calls.length && priorCalls.every((item, i) => item.call_id === calls[i].id)) {
      input.push(...entry.items);
      replayed.add(index);
      opaque ||= entry.items.some(item => item.type === 'reasoning');
    } else {
      const prompt = messageItem(message);
      if (prompt) input.push(prompt);
      input.push(...calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.function.name,
        arguments: call.function.arguments })));
    }
    if (entry || messageItem(message) || calls.length) {
      const { reasoning_content: _chatReasoning, tool_calls: _chatCalls, ...visible } = message;
      measurement.push(calls.length ? { ...visible, tool_calls: calls } : visible);
      sourceIndexes.push(index);
    }
  });
  return { input, callIds, measurement, sourceIndexes, opaque, replayed };
}

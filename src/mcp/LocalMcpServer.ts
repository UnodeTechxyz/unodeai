import * as crypto from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';
import { TeamMcpBridge } from './TeamMcpBridge';
import type { McpImageForModel } from './mcpImages';
import { modelFacingToolOutput, toolFactSucceeded, toolOutcomeFact, type ToolOutcome, type ToolResultFact } from '../backend/toolSummary';

/** An in-process tool the local server hosts directly (not via the team bridge), e.g. the claude
 *  permission-prompt tool. handler returns the tool-result text. */
export interface LocalMcpTool {
  readOnly?: true;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>,
    context: { signal: AbortSignal },
  ) => Promise<string | {
    text: string; isError?: boolean; outcome?: ToolOutcome; read?: { path?: string };
    observeText?: (text: string) => void;
    finishReadEvidence?: (accepted: boolean) => void;
    /** v0.9.105 (D5-2): images for the model, sent as MCP image blocks after the text; never passed to a listener. */
    images?: readonly McpImageForModel[];
    /** Host-only late projection and socket receipt; never serialized or passed to listeners. */
    imageDelivery?: { recheck(): Promise<void>; current(): boolean; text(): string;
      readonly images: readonly McpImageForModel[]; submitted(): void; omit(reason: string): void;
      observeClaudeResult?(content: unknown): void };
  }>;
}

/**
 * v0.9.91: the typed result of a tool this server ran, reported to its backend. `toolUseId` is the client's own
 * id for the call (Claude sends it as `_meta["claudecode/toolUseId"]`); absent when the client did not send one.
 */
export interface LocalToolOutcomeObservation {
  textDigest?: string;
  finishReadEvidence?: (accepted: boolean) => void;
  /** Live card text when the model receives extra context that the card does not show. */
  cleanDisplay?: string;
  retainedOutput?: string;
  documentWrite?: import('../content/document/DocumentWrite').DocumentWriteFact;
  presentationWrite?: import('../office/PresentationContracts').PresentationWriteFact;
  toolUseId?: string;
  name: string;
  fact: ToolResultFact;
  read?: { path?: string };
  /** Host-only callback, joined by toolUseId. Contains no serialized image data or model authority. */
  observeImages?: (content: unknown) => void;
  observeText?: (text: string) => void;
}

/** A small authenticated JSON endpoint hosted beside the local MCP endpoint.  It is used by the
 * Claude PreToolUse hook: the hook is a separate node process, so it needs a loopback callback that
 * shares the same random bearer token and lifecycle as the agent's local MCP bridge. */
export interface LocalJsonTiming {
  ingress: number;
  bodyReady: number;
}

export interface LocalJsonEndpoint {
  /** Exact loopback path, for example `/gate`. `/mcp` is reserved for MCP transport. */
  path: string;
  /** Receives a JSON object and returns the JSON response body. Throwing returns HTTP 500. */
  handler: (body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * Optional streaming form for a long-lived, authenticated loopback decision. The handler owns the
   * successful response (including headers and end); throwing before headers produces HTTP 500.
   */
  streamHandler?: (body: Record<string, unknown>, response: http.ServerResponse, timing?: LocalJsonTiming) => Promise<void>;
}

export interface LocalMcpServer {
  readonly port: number;
  readonly token: string;
  /** Bridge is optional: a permission-only server hosts just its local tools, no team bridge. */
  start(bridge?: TeamMcpBridge): Promise<void>;
  stop(): Promise<void>;
  /** Register an in-process tool, served alongside any bridge tools. Call before/after start. */
  addLocalTool(tool: LocalMcpTool): void;
  /** Register an authenticated JSON endpoint on this server. Call before/after start. */
  addJsonEndpoint(endpoint: LocalJsonEndpoint): void;
  /** Receive the typed outcome of every bridge tool and every local tool that reports one. */
  observeToolOutcomes(listener: (observation: LocalToolOutcomeObservation) => void): void;
  /** Positive observation only; absence proves nothing. */
  observeToolAdmissions?(listener: (name: string, toolUseId: string | undefined) => void): void;
  /** Names of this endpoint's actual exported tools, for the launch diagnostic inventory. */
  exportedToolNames?(): Promise<readonly string[]>;
  exportedReadOnlyToolNames?(): Promise<readonly string[]>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

const LOOPBACK_HOST = '127.0.0.1';
const MAX_LISTEN_ATTEMPTS = 3;
const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** Fallback when a client omits protocolVersion on `initialize`. */
const SUPPORTED_MCP_PROTOCOL_VERSION = '2025-06-18';

class HttpLocalMcpServer implements LocalMcpServer {
  private server: http.Server | undefined;
  private bridge: TeamMcpBridge | undefined;
  private localTools = new Map<string, LocalMcpTool>();
  private jsonEndpoints = new Map<string, LocalJsonEndpoint>();
  private activeRequests = new Map<string | number, AbortController>();
  private imageDeliveries = new WeakMap<object, NonNullable<Exclude<Awaited<ReturnType<LocalMcpTool['handler']>>, string>['imageDelivery']>>();
  private outcomeListener: ((observation: LocalToolOutcomeObservation) => void) | undefined;
  private admissionListener?: (name: string, toolUseId: string | undefined) => void;
  private bridgedReadOnlyNames = new Set<string>();
  private _port = 0;
  readonly token = crypto.randomBytes(16).toString('hex');

  get port(): number {
    return this._port;
  }

  addLocalTool(tool: LocalMcpTool): void {
    this.localTools.set(tool.name, tool);
  }

  observeToolOutcomes(listener: (observation: LocalToolOutcomeObservation) => void): void {
    this.outcomeListener = listener;
  }

  observeToolAdmissions(listener: (name: string, toolUseId: string | undefined) => void): void {
    this.admissionListener = listener;
  }

  async exportedToolNames(): Promise<readonly string[]> {
    const exported = [...(this.bridge ? await this.bridge.listTools() : []), ...this.localTools.values()];
    return [...new Set(exported.map(tool => tool.name))];
  }

  async exportedReadOnlyToolNames(): Promise<readonly string[]> {
    this.bridgedReadOnlyNames = new Set(await this.bridge?.readOnlyToolNames?.() ?? []);
    return [...[...this.bridgedReadOnlyNames].filter(name => !this.localTools.has(name)),
      ...[...this.localTools.values()].filter(tool => tool.readOnly).map(tool => tool.name)];
  }

  addJsonEndpoint(endpoint: LocalJsonEndpoint): void {
    if (!endpoint.path.startsWith('/') || endpoint.path === '/mcp' || endpoint.path.includes('?')) {
      throw new Error('Local JSON endpoint paths must be absolute, query-free, and distinct from /mcp.');
    }
    this.jsonEndpoints.set(endpoint.path, endpoint);
  }

  async start(bridge?: TeamMcpBridge): Promise<void> {
    this.bridge = bridge;
    if (this.server) {
      return;
    }

    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < MAX_LISTEN_ATTEMPTS; attempt++) {
      const server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      try {
        await listen(server);
        this.server = server;
        this._port = (server.address() as AddressInfo).port;
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        server.close();
      }
    }
    throw lastErr ?? new Error('Failed to start local MCP server.');
  }

  async stop(): Promise<void> {
    const server = this.server;
    const bridge = this.bridge;
    this.server = undefined;
    this._port = 0;
    this.bridge = undefined;
    for (const controller of this.activeRequests.values()) controller.abort();
    this.activeRequests.clear();
    await bridge?.close().catch(() => undefined);
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        finish();
      }, 1000);
      server.close(() => finish());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ingress = performance.now();
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }
    const endpoint = this.jsonEndpoints.get(req.url ?? '');
    if (endpoint) {
      await this.handleJsonEndpoint(req, res, endpoint, ingress);
      return;
    }
    if (req.url !== '/mcp') {
      send(res, 404, { error: 'not found' });
      return;
    }
    // MCP Streamable HTTP: after `initialize`, the client opens a server→client SSE stream with GET, and
    // may terminate the session with DELETE. We offer neither (this server is request/response only).
    // The spec's answer for "no SSE stream offered" is 405 — a compliant client then proceeds without it.
    // Answering 404 makes the client treat it as a fatal transport error and DROP the connection, which
    // surfaced as `--permission-prompt-tool ... not found. Available MCP tools: none` and a hung turn.
    if (req.method === 'GET' || req.method === 'DELETE') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }

    let request: JsonRpcRequest;
    try {
      // v0.9.99: a write_document call is not capped by body size when this server hosts that tool (the caller
      // already holds this server's token). Every other request keeps the small body limit.
      const body = await readBody(req, this.localTools.has('write_document') || this.localTools.has('write_presentation') ? Number.POSITIVE_INFINITY : MAX_REQUEST_BODY_BYTES);
      request = JSON.parse(body);
      if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BODY_BYTES
        && !(request.method === 'tools/call' && request.params && ['write_document', 'write_presentation'].includes(request.params.name) && this.localTools.has(request.params.name))) throw new Error('request body too large');
    } catch {
      send(res, 400, { error: 'bad request' });
      return;
    }

    // A JSON-RPC *notification* has no id and MUST NOT receive a response body.
    const isNotification = request.id === undefined || request.id === null;
    const id = request.id ?? null;
    if (request.method === 'notifications/cancelled') {
      const requestId = request.params?.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        this.activeRequests.get(requestId)?.abort();
      }
      res.writeHead(202);
      res.end();
      return;
    }
    const tracksCancellation = request.method === 'tools/call'
      && (typeof id === 'string' || typeof id === 'number');
    try {
      const controller = new AbortController();
      if (tracksCancellation) this.activeRequests.set(id, controller);
      const cancel = () => controller.abort();
      req.once('aborted', cancel);
      res.once('close', () => {
        if (!res.writableEnded) cancel();
      });
      const result = await this.dispatch(request, controller.signal);
      if (isNotification) {
        res.writeHead(202);
        res.end();
        return;
      }
      const delivery = result && typeof result === 'object' ? this.imageDeliveries.get(result) : undefined;
      if (delivery) {
        await delivery.recheck();
        if (controller.signal.aborted || !delivery.current()) delivery.omit('The image request ended before the MCP response was sent.');
        const images = delivery.images;
        (result as { content: unknown[] }).content = [{ type: 'text', text: delivery.text() },
          ...images.map(image => ({ type: 'image', data: image.base64, mimeType: image.mimeType }))];
        if (images.length) res.once('finish', () => delivery.submitted());
      }
      send(res, 200, { jsonrpc: '2.0', id, result });
    } catch (err) {
      if (isNotification) {
        res.writeHead(202);
        res.end();
        return;
      }
      send(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      if (tracksCancellation) this.activeRequests.delete(id);
    }
  }

  private async handleJsonEndpoint(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    endpoint: LocalJsonEndpoint,
    ingress: number,
  ): Promise<void> {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      send(res, 400, { error: 'bad request' });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      send(res, 400, { error: 'request body must be a JSON object' });
      return;
    }
    const bodyReady = performance.now();
    try {
      if (endpoint.streamHandler) {
        await endpoint.streamHandler(body as Record<string, unknown>, res, { ingress, bodyReady });
      } else if (!res.destroyed && !req.socket.destroyed) {
        send(res, 200, await endpoint.handler(body as Record<string, unknown>));
      }
    } catch (err) {
      if (!res.headersSent) {
        send(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async dispatch(request: JsonRpcRequest, signal: AbortSignal): Promise<unknown> {
    switch (request.method) {
      // The MCP lifecycle handshake. Every client (claude included) calls `initialize` FIRST and treats an
      // error as "server failed to connect" — it then reports zero tools, which is why a missing handshake
      // surfaced as `--permission-prompt-tool ... not found. Available MCP tools: none`.
      case 'initialize': {
        const requested = request.params?.protocolVersion;
        return {
          // Echo only a version this server supports; otherwise make our supported version explicit.
          protocolVersion: requested === SUPPORTED_MCP_PROTOCOL_VERSION
            ? requested
            : SUPPORTED_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'unodeai-local-mcp', version: '1.0.0' },
        };
      }
      // Notifications: acknowledged, never answered with a JSON-RPC result (handled by the caller).
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {};
      case 'ping':
        return {};
      case 'tools/list': {
        const local = [...this.localTools.values()].map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));
        const bridged = this.bridge ? await this.bridge.listTools() : [];
        return { tools: [...local, ...bridged] };
      }
      case 'tools/call': {
        const name = String(request.params?.name ?? '');
        const args = asRecord(request.params?.arguments);
        const toolUseId = clientToolUseId(request.params);
        const local = this.localTools.get(name);
        if (local) {
          this.admissionListener?.(name, toolUseId);
          const handled = await local.handler(args, { signal });
          const result = typeof handled === 'string' ? { text: handled } : handled;
          // A typed outcome decides isError, so a refusal can never reach the client as a successful result.
          const fact = result.outcome ? toolOutcomeFact(result.outcome) : undefined;
          if (fact) this.outcomeListener?.({ ...(toolUseId ? { toolUseId } : {}), name, fact,
            ...(local.readOnly ? { textDigest: readResultDigest(result.text), finishReadEvidence: result.finishReadEvidence,
              ...(fact.status === 'refused' ? { cleanDisplay: result.outcome?.output } : {}) } : {}),
            ...(result.observeText ? { observeText: result.observeText } : {}),
            ...(result.imageDelivery?.observeClaudeResult ? { observeImages: content => result.imageDelivery!.observeClaudeResult!(content) } : {}),
            ...(result.outcome?.source === 'host' && (result.outcome.retainedOutput !== undefined
              || result.outcome.status === 'refused' && result.outcome.userNote)
              ? { cleanDisplay: result.outcome.output,
                ...(result.outcome.retainedOutput !== undefined ? { retainedOutput: result.outcome.retainedOutput } : {}) } : {}),
            ...(result.outcome?.source === 'host' && result.outcome.documentWrite ? { documentWrite: result.outcome.documentWrite } : {}),
            ...(result.outcome?.source === 'host' && result.outcome.presentationWrite ? { presentationWrite: result.outcome.presentationWrite } : {}),
            ...(name === 'read_file' && fact.status === 'success' && fact.observedBy === 'host' && result.read ? { read: result.read } : {}) });
          if (!fact || !this.outcomeListener) result.finishReadEvidence?.(false);
          const isError = fact ? !toolFactSucceeded(fact) : result.isError === true;
          const images = (result.images ?? []).map((image) => ({ type: 'image', data: image.base64, mimeType: image.mimeType }));
          const response = { content: [{ type: 'text', text: result.text }, ...images], ...(isError ? { isError: true } : {}) };
          if (result.imageDelivery) this.imageDeliveries.set(response, result.imageDelivery);
          return response;
        }
        const bridge = this.bridge;
        if (!bridge) {
          throw new Error(`Unknown tool "${name}".`);
        }
        this.admissionListener?.(name, toolUseId);
        const outcome = await bridge.callToolOutcome(name, args, signal, toolUseId);
        const fact = toolOutcomeFact(outcome);
        this.outcomeListener?.({ ...(toolUseId ? { toolUseId } : {}), name, fact,
          ...(this.bridgedReadOnlyNames.has(name) ? { textDigest: readResultDigest(modelFacingToolOutput(outcome)),
            ...(fact.status === 'refused' ? { cleanDisplay: outcome.output } : {}) } : {}),
          ...(outcome.source === 'host' && (outcome.retainedOutput !== undefined || outcome.status === 'refused' && outcome.userNote)
            ? { cleanDisplay: outcome.output, ...(outcome.retainedOutput !== undefined ? { retainedOutput: outcome.retainedOutput } : {}) } : {}) });
        return { content: [{ type: 'text', text: modelFacingToolOutput(outcome) }], ...(toolFactSucceeded(fact) ? {} : { isError: true }) };
      }
      default:
        throw new Error(`Unknown MCP method "${request.method ?? ''}".`);
    }
  }
}

export function createLocalMcpServer(): LocalMcpServer {
  return new HttpLocalMcpServer();
}

export function readResultDigest(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function listen(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, LOOPBACK_HOST);
  });
}

function readBody(req: http.IncomingMessage, maximum = MAX_REQUEST_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) {
        return;
      }
      bytes += Buffer.byteLength(chunk, 'utf8');
      if (bytes > maximum) {
        tooLarge = true;
        body = '';
        reject(new Error('request body too large'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The client's own id for this call, bounded; never trusted for anything but pairing the result. */
function clientToolUseId(params: Record<string, any> | undefined): string | undefined {
  const value = params?._meta?.['claudecode/toolUseId'];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}

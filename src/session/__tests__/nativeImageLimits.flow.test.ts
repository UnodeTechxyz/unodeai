/**
 * v0.9.111 (presence-only design of 2026-11-28 §3.3): native image attempts under a request's limits, end to end through
 * the host's real wiring: the session manager starts the turns, the real request ceiling is its limits port, the spend
 * port is metered by the real meter, and the member's real Codex backend asks the real agent boundary
 * (agentRequestBoundary, bound to the manager's current request as extension.ts binds it). Only App Server is a
 * deterministic transport, and the binary's identity and qualification are stand-ins (a fixture binary is in no record).
 *
 * The limit is three provider requests. The lead's own request is one, each of the member's turns is one, and every
 * native image attempt is one, counted at its first event and never given back.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { REQUEST_LIMIT_STOP, SessionManager, type SpendSessionPort } from '../SessionManager';
import { meteredSpendPort } from '../meteredSpendPort';
import { MessageBus } from '../../bus/MessageBus';
import type { AgentBackend, BackendEvent, BackendEventHandler } from '../../backend/AgentBackend';
import { RequestCeilingGate, type RequestCeilingDecision, type RequestCeilingDecisionFacts } from '../../host/RequestCeiling';
import { RequestLimitMeter } from '../../host/RequestLimitMeter';
import { agentRequestBoundary } from '../../host/RequestLimitBinding';
import { saveHost } from '../../backend/__tests__/attachmentSaveFixtures';
import { removeTemporaryFolders } from '../../backend/__tests__/pathSafetyFixtures';
import { managedCodexTransport } from '../../backend/__tests__/managedNativeFixtures';
import { fixedCodexProgram } from '../../backend/__tests__/codexProgramFixture';
import { solidScreenshotPng } from '../../backend/__tests__/presentationImageFixtures';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { ImageConnectionRegistry } from '../../image/ImageConnectionRegistry';
import { ImageGenerationHost } from '../../image/ImageGenerationHost';
import { CODEX_NATIVE_IMAGE_BINDING, type MediaSelection } from '../../models/MediaModelSelection';
import type { AgentConfig } from '../../types';

vi.mock('../../backend/codexRuntimeIdentity', () => ({
  codexRuntimeIdentity: async () => ({ version: '0.171.0-alpha.13.2', platform: 'win32-x64', sha256: 'a'.repeat(64) }),
}));
const { CodexBackend, CODEX_CLI_DEFAULT_MODEL, NATIVE_IMAGE_LIMIT_STOP_NOTICE } = await import('../../backend/CodexBackend');

/** The lead: an API-route agent whose provider requests the host sees one by one. */
class LeadBackend implements AgentBackend {
  readonly agentId: string;
  pid = 4321;
  private handler?: BackendEventHandler;
  private alive = false;
  constructor(config: AgentConfig) { this.agentId = config.id; }
  onEvent(h: BackendEventHandler): () => void { this.handler = h; return () => (this.handler = undefined); }
  async start(): Promise<void> { this.alive = true; }
  sendUserTurn(): void { /* the test drives the lead's turn */ }
  async stop(): Promise<void> { this.alive = false; this.emit({ kind: 'exit', code: 0 }); }
  abort(): void { /* the session ends the turn */ }
  isAlive(): boolean { return this.alive; }
  emit(e: BackendEvent): void { this.handler?.(e); }
}

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const remove of cleanup.splice(0).reverse()) await remove(); });
afterAll(removeTemporaryFolders);

const settle = async (): Promise<void> => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };
const png = solidScreenshotPng(32, 24);

async function team() {
  const h = await saveHost();
  const tools = h.tools('native-member');
  const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [] });
  let selection: MediaSelection | undefined = CODEX_NATIVE_IMAGE_BINDING;
  const connections = new ImageConnectionRegistry(() => registry, () => undefined, () => selection);
  const setSelection = (next: MediaSelection | undefined) => { selection = next; connections.invalidateMember('native-member'); };
  const previews: unknown[] = [];
  const images = new ImageGenerationHost(h.assets, { connections, secret: async () => undefined, egress: async () => {}, egressCurrent: () => true,
    fetch: async () => { throw new Error('no API image call is expected'); }, preview: receipt => { previews.push(receipt); } });
  tools.setImageGeneration(images);
  const transport = managedCodexTransport({ uniqueTurnIds: true });
  const prompts: Array<{ facts: RequestCeilingDecisionFacts; answer(decision: RequestCeilingDecision): void }> = [];
  const bus = new MessageBus();
  const gate = new RequestCeilingGate({
    readLimits: () => ({ providerTurns: 3 }),
    decide: facts => new Promise<RequestCeilingDecision>(resolve => { prompts.push({ facts, answer: resolve }); }),
    stopRequest: requestId => { manager.stopRequest(requestId, REQUEST_LIMIT_STOP); },
    reachableRequests: () => manager.reachableRequestIds(),
    timers: { set: () => 0, clear: () => undefined },
  });
  const spend: SpendSessionPort = { beginRequest: () => undefined, beginUsageUnit: () => undefined, noteModelRequest: () => undefined,
    noteUsageProgress: () => undefined, settleUsageUnit: () => undefined, closeUsageUnit: () => undefined };
  const events: BackendEvent[] = [];
  let lead!: LeadBackend;
  let member!: InstanceType<typeof CodexBackend>;
  const manager: SessionManager = new SessionManager(5, bus, {
    createBackend: (config) => {
      if (config.id === 'lead') return lead = new LeadBackend(config);
      member = new CodexBackend(config, undefined, { spawn: transport.spawn, launchProgram: fixedCodexProgram('C:/tools/codex.exe'),
        hostFileTools: tools,
        nativeImageQualification: () => ({ available: true, exposures: ['code-mode'] }),
        // As extension.ts's requestBoundaryFor binds it: the gate, and the request of this agent's running turn.
        requestBoundary: agentRequestBoundary(config.id, { gate: () => gate, currentRequestId: id => manager.currentRequestId(id),
          personWait: (_id, wait) => wait() }),
        access: () => ({ trusted: true, restricted: false, readRoots: [h.root], writeRoots: [h.root] }),
        killProcessTree: async () => { await transport.stop(); } });
      member.onEvent(event => events.push(event));
      return member;
    },
    resolveEnv: async () => ({}),
    spend: meteredSpendPort(spend, new RequestLimitMeter(gate, agentId => manager.get(agentId)?.config.backend === 'codex')),
    requestLimits: gate,
  });
  const leadConfig: AgentConfig = { id: 'lead', name: 'lead', role: 'senior-dev', skill: '', provider: { providerId: 'unode', apiKeySecretName: 'UNODE_API_KEY' },
    model: 'deepseek-v4.1-flash', systemPrompt: '', autoApprove: true, allowedTools: [] };
  const memberConfig: AgentConfig = { id: 'native-member', name: 'Native member', role: 'developer', backend: 'codex', skill: '',
    provider: { providerId: 'codex', apiKeySecretName: 'unused' }, model: CODEX_CLI_DEFAULT_MODEL, workingDirectory: h.root,
    allowedTools: ['read', 'write', 'execute'], autoApprove: true, systemPrompt: 'Work.' };
  manager.create(leadConfig); manager.create(memberConfig);
  await manager.start('lead', { pin: 'take' }); lead.emit({ kind: 'ready' });
  await manager.start('native-member', { pin: 'take' });
  cleanup.push(() => h.assets.dispose(), () => { tools.retire(); images.dispose(); connections.dispose(); }, () => manager.dispose());

  const turnStarts = () => transport.messages.filter(m => m.method === 'turn/start');
  /** The lead asks the member for a turn of the request it works on. */
  const assign = async (instruction: string) => {
    bus.send('lead', 'native-member', 'task.assign', { instruction, mode: 'act' });
    await settle();
  };
  const waitTurn = async (count: number) => vi.waitFor(() => expect(turnStarts()).toHaveLength(count));
  const image = (id: string, completed: boolean) => ({ threadId: 'thread-native', turnId: transport.turnId(),
    item: { type: 'imageGeneration', id, status: completed ? 'completed' : 'in_progress', result: completed ? png.toString('base64') : '' } });
  const endTurn = async (status: 'completed' | 'interrupted') => {
    const turnId = transport.turnId();
    if (status === 'completed') transport.notify('item/completed', { threadId: 'thread-native', turnId, item: { type: 'agentMessage', id: `reply-${turnId}`, text: 'Done.' } });
    transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: turnId, status } });
    await vi.waitFor(() => expect((member as unknown as { turnId?: string }).turnId).toBeUndefined());
  };
  const observed = () => gate.facts(manager.currentRequestId('lead')!)?.providerTurns?.observed;
  const interrupts = () => transport.messages.filter(m => m.method === 'turn/interrupt');
  const steers = () => transport.messages.filter(m => m.method === 'turn/steer');
  const limitNotices = () => events.filter(e => e.kind === 'runtime_notice' && e.text === NATIVE_IMAGE_LIMIT_STOP_NOTICE);
  const features = () => transport.installed.map(i => (i.features as { image_generation?: boolean } | undefined)?.image_generation);
  return { manager, bus, gate, transport, prompts, lead, member: () => member, previews, events, assign, waitTurn, image, endTurn, observed,
    interrupts, steers, limitNotices, features, setSelection };
}

describe('native image attempts under the request’s limits (presence-only design §3.3)', () => {
  it('counts each attempt once at its first event, stops the turn once at the first unadmitted one, keeps the images, '
    + 'loads the next turn without the tool, and offers it again once a Continue leaves room', async () => {
    const t = await team();
    // 1. The CLI-turn baseline: the lead's request is one, the member's turn is one, the tool is offered.
    t.bus.send('user', 'lead', 'ask.question', { instruction: 'Make two pictures.', mode: 'act' });
    await settle();
    t.lead.emit({ kind: 'model_request' });
    expect(t.observed()).toBe(1);
    await t.assign('Draw two pictures.');
    await t.waitTurn(1);
    await vi.waitFor(() => expect(t.observed()).toBe(2));
    expect(t.features()).toEqual([true]);

    // 2. The first attempt has room: counted, nothing stopped.
    t.transport.notify('item/started', t.image('img-a', false));
    await vi.waitFor(() => expect(t.observed()).toBe(3));
    // 3. A repeated start of the same attempt is not counted again.
    t.transport.notify('item/started', t.image('img-a', false));
    await settle(); await new Promise(resolve => setTimeout(resolve, 30));
    expect(t.observed()).toBe(3);
    expect(t.interrupts()).toEqual([]);
    expect(t.limitNotices()).toEqual([]);

    // 4. The second attempt has no room: it is still counted, one stop is requested and the person is told once. A third
    //    attempt in the same turn is counted too, with no second stop or notice. Nobody is asked anything.
    t.transport.notify('item/started', t.image('img-b', false));
    await vi.waitFor(() => expect(t.interrupts()).toHaveLength(1));
    expect(t.interrupts()[0].params).toEqual({ threadId: 'thread-native', turnId: 'turn-native-1' });
    expect(t.observed()).toBe(4);
    t.transport.notify('item/started', t.image('img-c', false));
    await vi.waitFor(() => expect(t.observed()).toBe(5));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(t.interrupts()).toHaveLength(1);
    expect(t.limitNotices()).toHaveLength(1);
    expect(t.prompts).toEqual([]);

    // 6. An attempt that still completes is kept: its image is previewed once, and the agent is told at its next turn,
    //    not by a steer into the stopping turn.
    t.transport.notify('item/completed', t.image('img-a', true));
    await vi.waitFor(() => expect(t.previews).toHaveLength(1));
    await vi.waitFor(() => expect(t.events.some(e => e.kind === 'runtime_notice' && /agent will be told at its next turn/.test(e.text ?? ''))).toBe(true));
    expect(t.steers()).toEqual([]);

    // 5. The turn ends as stopped; nothing it counted is given back, and no decision was opened.
    await t.endTurn('interrupted');
    expect(t.gate.facts(t.manager.currentRequestId('lead')!)).toMatchObject({ providerTurns: { observed: 5 }, crossings: 0, decision: 'none' });

    // 7. The member's next turn of the same request: the turn start is held at the limit, the person continues it, and the
    //    allowance (six) is used up by that turn itself, so the turn is loaded without the tool, in a new process.
    await t.assign('Go on.');
    await vi.waitFor(() => expect(t.prompts).toHaveLength(1));
    t.prompts[0].answer('continue');
    await t.waitTurn(2);
    expect(t.features()).toEqual([true, false]);
    expect(t.member().nativeImagePresence()).toEqual({ enabled: false, reason: 'request-limit' });
    expect(t.observed()).toBe(6);
    // The agent is told about the kept image at this turn.
    const second = t.transport.messages.filter(m => m.method === 'turn/start')[1];
    expect(JSON.stringify(second.params.input)).toMatch(/generated asset \S+ \(32x24 PNG\)/);
    await t.endTurn('completed');

    // 8. A Continue that leaves room offers the tool again on the next load.
    await t.assign('One more.');
    await vi.waitFor(() => expect(t.prompts).toHaveLength(2));
    t.prompts[1].answer('continue');
    await t.waitTurn(3);
    expect(t.features()).toEqual([true, false, true]);
    expect(t.member().nativeImagePresence()).toMatchObject({ enabled: true });
    expect(t.observed()).toBe(7);
    await t.endTurn('completed');
  });

  // Codex's audit of 4a114bb6, F1: the person's message sent to steer a narrowed turn is kept and runs as the next turn.
  it('queues a message sent to steer a turn whose native permission was taken away, and runs it next, without the tool', async () => {
    const t = await team();
    t.bus.send('user', 'lead', 'ask.question', { instruction: 'Make a picture.', mode: 'act' });
    await settle();
    t.lead.emit({ kind: 'model_request' });
    await t.assign('Draw.');
    await t.waitTurn(1);
    t.setSelection('off');
    await vi.waitFor(() => expect(t.interrupts()).toHaveLength(1));
    t.bus.send('user', 'native-member', 'ask.question', { instruction: 'Use a red border.', mode: 'act', metadata: { steer: true } });
    await settle();
    expect(t.steers()).toEqual([]);
    // The stopped turn ends; the queued message starts the member's next turn at once.
    t.transport.notify('turn/completed', { threadId: 'thread-native', turn: { id: t.transport.turnId(), status: 'interrupted' } });
    await t.waitTurn(2);
    const second = t.transport.messages.filter(m => m.method === 'turn/start')[1];
    expect(JSON.stringify(second.params.input)).toContain('Use a red border.');
    expect(t.features()).toEqual([true, false]);
    await t.endTurn('completed');
  });

  it('offers the tool again on a new request, whose limits start from nothing', async () => {
    const t = await team();
    t.bus.send('user', 'lead', 'ask.question', { instruction: 'Make a picture.', mode: 'act' });
    await settle();
    t.lead.emit({ kind: 'model_request' });
    await t.assign('Draw.');
    await t.waitTurn(1);
    t.transport.notify('item/started', t.image('img-a', false));
    t.transport.notify('item/started', t.image('img-b', false));
    await vi.waitFor(() => expect(t.interrupts()).toHaveLength(1));
    await t.endTurn('interrupted');
    const first = t.manager.currentRequestId('lead')!;
    t.lead.emit({ kind: 'turn_complete', result: { text: 'done', isError: false, responseOutcome: { kind: 'reply' } } });
    await settle();

    t.bus.send('user', 'lead', 'ask.question', { instruction: 'Another picture.', mode: 'act' });
    await settle();
    expect(t.manager.currentRequestId('lead')).not.toBe(first);
    t.lead.emit({ kind: 'model_request' });
    await t.assign('Draw again.');
    await t.waitTurn(2);
    expect(t.prompts).toEqual([]);
    expect(t.features()).toEqual([true, true]);
    expect(t.observed()).toBe(2);
    await t.endTurn('completed');
  });
});

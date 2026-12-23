import { ClaudeHeadlessBackend, type ClaudeHeadlessBackendDeps } from '../ClaudeHeadlessBackend';
import { createLocalMcpServer, type LocalJsonEndpoint } from '../../mcp/LocalMcpServer';

/**
 * Legacy transcript fixtures simulate a cooperating Claude transport, not a real command runner.
 * Deliver its SessionStart through the registered gate and represent successful hook arrivals for
 * synthetic tool-use transcript blocks. ClaudeLaunchGate.test.ts separately tests the real runner,
 * the missing-hook case and launch isolation without this fixture.
 */
export class TranscriptClaudeBackend extends ClaudeHeadlessBackend {
  constructor(...args: ConstructorParameters<typeof ClaudeHeadlessBackend>) {
    const deps = args[3] ?? {};
    let endpoint: LocalJsonEndpoint | undefined;
    const wrapped: ClaudeHeadlessBackendDeps = {
      ...deps,
      ...(deps.spawn ? {
        toolGateServerFactory: () => {
          const server = deps.toolGateServerFactory?.() ?? createLocalMcpServer();
          const add = server.addJsonEndpoint.bind(server);
          server.addJsonEndpoint = route => { endpoint = route; add(route); };
          return server;
        },
        spawn: (...spawnArgs: Parameters<NonNullable<ClaudeHeadlessBackendDeps['spawn']>>) => {
          const proc = deps.spawn!(...spawnArgs);
          proc.once('spawn', () => { void endpoint?.handler({ hook_event_name: 'SessionStart' }); });
          return proc;
        },
      } : {}),
    };
    super(args[0], args[1], args[2], wrapped);
    const backend = this as any;
    const consume = backend.consumeStdout.bind(this);
    backend.consumeStdout = (chunk: string, parser: unknown, launch: any) => {
      for (const line of chunk.split('\n')) {
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'assistant') for (const block of evt.message?.content ?? []) {
            if (block.type === 'tool_use' && !launch.decisions.has(block.id)) {
              launch.decisions.set(block.id, { name: block.name, session: evt.session_id, turn: backend.turnRun, allow: true });
            }
          }
        } catch { /* partial chunks are handled by the production parser */ }
      }
      consume(chunk, parser, launch);
    };
  }
}

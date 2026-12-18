import { describe, expect, it, vi } from 'vitest';
import { guardMcpTestTransport, raceMcpTestCancellation } from '../McpTestTransport';

describe('private MCP test connection guard', () => {
  it('does not start a transport after cancellation', async () => {
    const controller = new AbortController();
    const start = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const transport = { start, close };
    const finish = guardMcpTestTransport(transport, controller.signal);
    controller.abort();
    await expect(transport.start()).rejects.toMatchObject({ name: 'AbortError' });
    await finish();
    expect(start).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('joins abort, SDK close and finally during pending startup', async () => {
    const controller = new AbortController();
    let spawned!: () => void;
    let stopped!: () => void;
    const close = vi.fn(() => new Promise<void>(resolve => { stopped = resolve; }));
    const transport = { start: () => new Promise<void>(resolve => { spawned = resolve; }), close };
    const finish = guardMcpTestTransport(transport, controller.signal);
    const start = transport.start();
    const failed = expect(start).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    expect(transport.close()).toBe(finish());
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    spawned();
    stopped();
    await failed;
    await finish();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps a hung request inside the supplied cancellation deadline', async () => {
    const controller = new AbortController();
    const operation = raceMcpTestCancellation(new Promise<never>(() => {}), controller.signal);
    controller.abort(new Error('fixture deadline'));
    await expect(operation).rejects.toThrow('fixture deadline');
  });
});

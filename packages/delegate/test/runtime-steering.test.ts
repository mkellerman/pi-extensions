import { describe, expect, it, vi, afterEach } from 'vitest';

const mockState = vi.hoisted(() => ({
  prompts: [] as string[],
  aborts: 0,
  disposes: 0,
  holdInitial: false,
  releaseInitial: undefined as (() => void) | undefined,
}));

vi.mock('@earendil-works/pi-coding-agent', () => {
  class DefaultResourceLoader {
    constructor(public options: unknown) {}
    async reload() {}
  }
  class SessionManager {
    static inMemory(cwd?: string) { return new SessionManager(cwd); }
    static create(cwd?: string) { return new SessionManager(cwd); }
    constructor(public cwd?: string) {}
    getSessionId() { return 'session-id'; }
    getSessionFile() { return undefined; }
    appendMessage() {}
  }
  return {
    DefaultResourceLoader,
    SessionManager,
    SettingsManager: { inMemory: () => ({}) },
    ModelRuntime: { create: async () => ({}) },
    resolveCliModel: () => ({ model: {} }),
    getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? '/tmp',
    defineTool: (tool: unknown) => tool,
    createAgentSession: async () => {
      const messages: any[] = [];
      const subscribers = new Set<(event: any) => void>();
      let aborted = false;
      const finishPrompt = (prompt: string) => {
        if (aborted) return;
        const message = { role: 'assistant', content: [{ type: 'text', text: `ok: ${prompt}` }] };
        messages.push(message);
        subscribers.forEach((cb) => cb({ type: 'message_end', message }));
      };
      const session = {
        messages,
        agent: { state: { errorMessage: undefined } },
        subscribe: (cb: (event: any) => void) => {
          subscribers.add(cb);
          return () => subscribers.delete(cb);
        },
        abort: () => {
          mockState.aborts++;
          aborted = true;
          mockState.releaseInitial?.();
          return Promise.resolve();
        },
        dispose: () => { mockState.disposes++; },
        prompt: async (prompt: string) => {
          mockState.prompts.push(prompt);
          subscribers.forEach((cb) => cb({ type: 'turn_start' }));
          if (prompt === 'hold' && mockState.holdInitial) {
            await new Promise<void>((resolve) => { mockState.releaseInitial = resolve; });
          }
          finishPrompt(prompt);
        },
      };
      return { session };
    },
  };
});

async function importRuntime() {
  return await import('../src/runtime/subagents.ts');
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  mockState.prompts.length = 0;
  mockState.aborts = 0;
  mockState.disposes = 0;
  mockState.holdInitial = false;
  mockState.releaseInitial = undefined;
});

describe('runtime steering delivery', () => {
  it('acknowledges a steering message delivered to a live running child without respawning', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.holdInitial = true;
    const runtime = createSubagentRuntime({ namespace: 'steer-running', maxConcurrent: 1 });
    const child = runtime.spawnDetached({ prompt: 'hold', timeoutMs: 1_000, maxTokens: 100 });
    await tick();

    const ackPromise = runtime.steer(child.runId, 'focus on race tests\u001b[31m');
    await tick();
    expect(mockState.prompts).toEqual(['hold']);

    mockState.releaseInitial?.();
    const ack = await ackPromise;
    const result = await child.done;

    expect(ack).toMatchObject({ ok: true, runId: child.runId, cause: 'running' });
    expect(result.ok).toBe(true);
    expect(mockState.prompts).toEqual(['hold', 'focus on race tests']);
    expect(runtime.listRuns()[0]).toMatchObject({ runId: child.runId, status: 'completed' });
  });

  it('reports queued, terminal, and not-found causes without queuing hidden work', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.holdInitial = true;
    const runtime = createSubagentRuntime({ namespace: 'steer-causes', maxConcurrent: 1 });
    const first = runtime.spawnDetached({ prompt: 'hold', timeoutMs: 1_000 });
    await tick();
    const queued = runtime.spawnDetached({ prompt: 'second', timeoutMs: 1_000 });
    await tick();

    await expect(runtime.steer(queued.runId, 'queued message')).resolves.toMatchObject({ ok: false, cause: 'queued' });
    await expect(runtime.steer('missing-child', 'hello')).resolves.toMatchObject({ ok: false, cause: 'not-found' });
    expect(mockState.prompts).toEqual(['hold']);

    mockState.releaseInitial?.();
    await first.done;
    await queued.done;
    await expect(runtime.steer(first.runId, 'too late')).resolves.toMatchObject({ ok: false, cause: 'terminal' });
    expect(mockState.prompts).toEqual(['hold', 'second']);
  });

  it('settles pending steering safely when cancellation races with delivery', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.holdInitial = true;
    const runtime = createSubagentRuntime({ namespace: 'steer-cancel', maxConcurrent: 1 });
    const controller = new AbortController();
    const child = runtime.spawnDetached({ prompt: 'hold', timeoutMs: 1_000, signal: controller.signal });
    await tick();

    const ackPromise = runtime.steer(child.runId, 'should not be delivered after abort');
    controller.abort();
    const ack = await ackPromise;
    const result = await child.done;

    expect(ack).toMatchObject({ ok: false, runId: child.runId, cause: 'settling' });
    expect(result).toMatchObject({ ok: false, kind: 'aborted' });
    expect(mockState.aborts).toBe(1);
    expect(mockState.disposes).toBe(1);
    expect(mockState.prompts).toEqual(['hold']);
  });
});

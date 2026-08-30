import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  spawns: [] as Array<{
    runId: string;
    prompt: string;
    signal?: AbortSignal;
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
    record: { runId: string; status: string; startedAt: number; queuedAt: number; runningAt: number; endedAt?: number; usage?: unknown; turnCount?: number; toolCallCount?: number; lastActivityAt?: number; transcript: unknown[] };
  }>,
  shortcuts: new Map<string, { description: string; handler: (ctx: TestContext) => Promise<void> | void }>(),
  tool: undefined as undefined | { execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((value: unknown) => void) | undefined, ctx: TestContext) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: unknown }> },
  commands: new Map<string, unknown>(),
  events: [] as Array<{ name: string; value: unknown }>,
}));

type TestContext = {
  cwd: string;
  mode: 'headless';
  ui: { notifications: Array<{ message: string; level: string }>; notify: (message: string, level: string) => void };
  sessionManager: { getSessionFile: () => string | undefined };
};

vi.mock('@earendil-works/pi-coding-agent', () => ({
  DynamicBorder: class DynamicBorder { constructor(public renderBorder: (value: string) => string) {} },
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? '/tmp',
  getSettingsListTheme: () => ({}),
  keyHint: (_id: string, fallback: string) => fallback,
}));

vi.mock('@earendil-works/pi-tui', () => ({
  Container: class Container {
    children: unknown[] = [];
    addChild(child: unknown) { this.children.push(child); }
    render(_width: number) { return []; }
    invalidate() {}
  },
  Key: { escape: 'escape', down: 'down', up: 'up', enter: 'enter', left: 'left' },
  SelectList: class SelectList {},
  SettingsList: class SettingsList {},
  Text: class Text {
    constructor(public text: string, public x?: number, public y?: number) {}
    setText(text: string) { this.text = text; }
  },
  matchesKey: (data: string, key: string) => data === key,
  truncateToWidth: (value: string, width: number) => value.slice(0, width),
}));

vi.mock('../src/runtime/subagents.ts', () => ({
  createSubagentRuntime: () => ({
    setMaxConcurrent: vi.fn(),
    listRuns: () => mockState.spawns.map((spawn) => spawn.record),
    spawnDetached: (options: { prompt: string; signal?: AbortSignal }) => {
      const runId = `runtime-${mockState.spawns.length + 1}`;
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const done = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
      const now = Date.now();
      const record = { runId, status: 'running', startedAt: now, queuedAt: now, runningAt: now, transcript: [] as unknown[] };
      mockState.spawns.push({ runId, prompt: options.prompt, signal: options.signal, resolve, reject, record });
      return { runId, done };
    },
  }),
  readRunArtifacts: () => [],
  sweepRunArtifactsOnce: () => undefined,
}));

const roots: string[] = [];

function makeCtx(sessionFile = '/session/a'): TestContext {
  const cwd = mkdtempSync(join(tmpdir(), 'delegate-detach-cwd-'));
  roots.push(cwd);
  const notifications: Array<{ message: string; level: string }> = [];
  return {
    cwd,
    mode: 'headless',
    ui: { notifications, notify: (message, level) => { notifications.push({ message, level }); } },
    sessionManager: { getSessionFile: () => sessionFile },
  };
}

async function setup() {
  vi.resetModules();
  mockState.spawns.length = 0;
  mockState.shortcuts.clear();
  mockState.commands.clear();
  mockState.events.length = 0;
  mockState.tool = undefined;
  const agentDir = mkdtempSync(join(tmpdir(), 'delegate-detach-agent-'));
  roots.push(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { default: delegateExtension } = await import('../src/index.ts');
  delegateExtension({
    events: { emit: (name: string, value: unknown) => { mockState.events.push({ name, value }); }, on: vi.fn() },
    on: vi.fn(),
    registerShortcut: (key: string, shortcut: { description: string; handler: (ctx: TestContext) => Promise<void> | void }) => { mockState.shortcuts.set(key, shortcut); },
    registerCommand: (name: string, command: unknown) => { mockState.commands.set(name, command); },
    registerTool: (tool: typeof mockState.tool) => { mockState.tool = tool; },
  } as never);
  return { agentDir, shortcut: mockState.shortcuts.get('ctrl+shift+b')!, tool: mockState.tool! };
}

async function startForeground(tool: NonNullable<typeof mockState.tool>, ctx: TestContext, signal?: AbortSignal) {
  let settled = false;
  const promise = tool.execute('call', {
    action: 'start',
    intent: 'foreground detach test',
    execution: 'foreground',
    tasks: [{ id: 'slow', label: 'slow', task: 'slow child' }],
  }, signal, undefined, ctx).then((value) => { settled = true; return value; });
  expect(mockState.spawns.length).toBeGreaterThan(0);
  await Promise.resolve();
  return { promise, isSettled: () => settled };
}

function completeSpawn(index: number) {
  const spawn = mockState.spawns[index]!;
  spawn.record.status = 'completed';
  spawn.record.endedAt = Date.now();
  spawn.resolve({
    ok: true,
    runId: spawn.runId,
    text: 'done',
    data: { schemaVersion: 'delegate.evidence.v1', status: 'complete', summary: 'done', claims: [], artifacts: [], commands: [], unresolved: [] },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    durationMs: 1,
  });
}

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('foreground detachment', () => {
  it('waits while foreground, detaches to orchestration, persists background execution, and later settles', async () => {
    const { agentDir, shortcut, tool } = await setup();
    const ctx = makeCtx('/session/a');
    const started = await startForeground(tool, ctx);

    expect(started.isSettled()).toBe(false);
    await shortcut.handler(ctx);
    const detached = await started.promise;

    expect(detached.content[0]?.text).toMatch(/Delegation admitted:/);
    expect(detached.details).toMatchObject({ execution: 'background', status: 'running' });
    const runId = (detached.details as { runId: string }).runId;
    const persistedDetached = JSON.parse(readFileSync(join(agentDir, 'delegate-runs', 'registry', `${runId}.json`), 'utf8')) as { execution: string; status: string };
    expect(persistedDetached).toMatchObject({ execution: 'background', status: 'running' });

    completeSpawn(0);
    await vi.waitFor(async () => {
      const result = await tool.execute('call', { action: 'result', runId }, undefined, undefined, ctx);
      expect(result.details).toMatchObject({ execution: 'background', status: 'completed' });
    });
  });

  it('disconnects the original foreground signal and repeated detach is idempotent', async () => {
    const { shortcut, tool } = await setup();
    const ctx = makeCtx('/session/a');
    const parent = new AbortController();
    const started = await startForeground(tool, ctx, parent.signal);

    await shortcut.handler(ctx);
    await shortcut.handler(ctx);
    parent.abort();

    expect(mockState.spawns[0]?.signal?.aborted).toBe(false);
    const detached = await started.promise;
    expect(detached.details).toMatchObject({ execution: 'background', status: 'running' });
    completeSpawn(0);
  });

  it('notifies when there is no active foreground run', async () => {
    const { shortcut } = await setup();
    const ctx = makeCtx('/session/a');

    await shortcut.handler(ctx);

    expect(ctx.ui.notifications.at(-1)).toEqual({ message: 'No active delegation to move to the background.', level: 'info' });
  });

  it('detaches the newest active foreground run owned by the current session', async () => {
    const { shortcut, tool } = await setup();
    const olderCtx = makeCtx('/session/a');
    const newerCtx = makeCtx('/session/a');
    const otherCtx = makeCtx('/session/b');
    const older = await startForeground(tool, olderCtx);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const newer = await startForeground(tool, newerCtx);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const other = await startForeground(tool, otherCtx);

    await shortcut.handler(newerCtx);
    await vi.waitFor(() => expect(newer.isSettled()).toBe(true));

    expect(older.isSettled()).toBe(false);
    expect(other.isSettled()).toBe(false);
    await shortcut.handler(olderCtx);
    await vi.waitFor(() => expect(older.isSettled()).toBe(true));
    await shortcut.handler(otherCtx);
    await vi.waitFor(() => expect(other.isSettled()).toBe(true));
  });
});

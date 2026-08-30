import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelegateRunSnapshot } from '../src/types.ts';

const mockState = vi.hoisted(() => ({
  roots: [] as string[],
  spawns: [] as any[],
  records: [] as any[],
  nextRuntimeRun: 0,
  readArtifacts: [] as any[],
  commands: new Map<string, any>(),
  emitted: [] as any[],
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  DynamicBorder: class {},
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? mkdtempSync(join(tmpdir(), 'delegate-agent-fallback-')),
  getSettingsListTheme: () => ({}),
  keyHint: (_id: string, fallback: string) => fallback,
}));

vi.mock('@earendil-works/pi-tui', () => ({
  Container: class {},
  DynamicBorder: class {},
  Key: { enter: 'enter', down: 'down', up: 'up', left: 'left' },
  SelectList: class {},
  SettingsList: class {},
  Text: class {
    text = '';
    constructor(text = '') { this.text = text; }
    setText(text: string) { this.text = text; }
  },
  matchesKey: () => false,
  truncateToWidth: (value: string) => value,
}));

vi.mock('../src/runtime/subagents.js', () => ({
  sweepRunArtifactsOnce: vi.fn(),
  readRunArtifacts: () => mockState.readArtifacts,
  createSubagentRuntime: () => ({
    namespace: 'delegate',
    setMaxConcurrent: vi.fn(),
    activeCount: () => mockState.records.filter((record) => record.status === 'running').length,
    listRuns: () => mockState.records.map((record) => ({ ...record, worktree: record.worktree ? { ...record.worktree } : undefined })),
    spawn: vi.fn(),
    spawnDetached: (options: any) => {
      const runId = `runtime-${++mockState.nextRuntimeRun}`;
      const record = { runId, status: 'queued', promptPreview: options.prompt, startedAt: Date.now(), queuedAt: Date.now() };
      mockState.records.push(record);
      let resolve!: (value: any) => void;
      const done = new Promise<any>((res) => { resolve = res; });
      const entry = { runId, options, resolve, aborts: 0, record };
      options.signal?.addEventListener('abort', () => { entry.aborts++; }, { once: false });
      mockState.spawns.push(entry);
      return { runId, done };
    },
  }),
}));

function usage(totalTokens: number, cost?: number) {
  return { inputTokens: totalTokens, outputTokens: 0, totalTokens, ...(cost === undefined ? {} : { cost }) };
}

function evidence(status: 'complete' | 'partial' = 'complete', summary: string = status) {
  return JSON.stringify({
    schemaVersion: 'delegate.evidence.v1',
    status,
    summary,
    claims: [],
    artifacts: [],
    commands: [],
    unresolved: status === 'partial' ? ['partial evidence'] : [],
  });
}

async function harness() {
  vi.resetModules();
  mockState.spawns.length = 0;
  mockState.records.length = 0;
  mockState.readArtifacts.length = 0;
  mockState.nextRuntimeRun = 0;
  mockState.commands.clear();
  mockState.emitted.length = 0;
  const agentDir = mkdtempSync(join(tmpdir(), 'delegate-coordinator-agent-'));
  const cwd = mkdtempSync(join(tmpdir(), 'delegate-coordinator-cwd-'));
  mockState.roots.push(agentDir, cwd);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const extension = (await import('../src/index.ts')).default;
  const pi = {
    events: { on: vi.fn(), emit: vi.fn((name: string, value: unknown) => mockState.emitted.push({ name, value })) },
    on: vi.fn(),
    registerCommand: vi.fn((name: string, command: any) => mockState.commands.set(`command:${name}`, command)),
    registerTool: vi.fn((tool: any) => mockState.commands.set(`tool:${tool.name}`, tool)),
    registerShortcut: vi.fn(),
  };
  extension(pi as any);
  const ctx = { cwd, sessionManager: { getSessionFile: () => join(cwd, 'parent.jsonl') }, ui: { notify: vi.fn() } };
  const tool = mockState.commands.get('tool:delegate');
  return { tool, ctx, pi, agentDir, cwd };
}

function markRuntimeRunning(index: number, runStatus = 'running') {
  const spawn = mockState.spawns[index];
  spawn.record.status = runStatus;
  spawn.record.runningAt = Date.now();
  return spawn;
}

function emitUsage(index: number, nextUsage: ReturnType<typeof usage>) {
  const spawn = mockState.spawns[index];
  spawn.record.usage = nextUsage;
  spawn.record.turnCount = 1;
  spawn.record.toolCallCount = 0;
  spawn.record.lastActivityAt = Date.now();
  spawn.options.onTelemetry?.({ usage: nextUsage, turns: 1, toolCalls: 0, lastActivity: Date.now() });
  spawn.options.onUsage?.(nextUsage);
}

function settle(index: number, result: any) {
  const spawn = mockState.spawns[index];
  spawn.record.status = result.ok ? 'completed' : result.kind === 'aborted' ? 'aborted' : 'failed';
  spawn.record.usage = result.usage;
  spawn.record.endedAt = Date.now();
  spawn.resolve(result);
}

const okResult = (runId: string, totalTokens = 1, cost?: number) => ({ ok: true, runId, text: evidence('complete', runId), data: JSON.parse(evidence('complete', runId)), usage: usage(totalTokens, cost), durationMs: 1 });
const failResult = (runId: string, kind: string, error: string, text = '', totalTokens = 1, cost?: number) => ({ ok: false, runId, kind, error, text, usage: usage(totalTokens, cost), durationMs: 1 });

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  for (const root of mockState.roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('delegate coordinator races', () => {
  it('exhausts a concurrent shared token budget once and converts active and queued children to partial evidence', async () => {
    const { tool, ctx } = await harness();
    const updates: DelegateRunSnapshot[] = [];
    const started = tool.execute('id', {
      action: 'start',
      intent: 'budget fanout',
      execution: 'foreground',
      maxTotalTokens: 100,
      tasks: [
        { id: 'a', task: 'a', capabilities: { mutation: 'none' } },
        { id: 'b', task: 'b', capabilities: { mutation: 'none' } },
        { id: 'c', task: 'c', capabilities: { mutation: 'none' } },
      ],
    }, undefined, (update: any) => updates.push(update.details), ctx);
    await vi.waitFor(() => expect(mockState.spawns).toHaveLength(3));
    markRuntimeRunning(0);
    markRuntimeRunning(1);
    emitUsage(0, usage(60));
    emitUsage(1, usage(40));

    expect(mockState.spawns.map((spawn) => spawn.aborts)).toEqual([1, 1, 1]);
    const reason = updates.at(-1)?.budget?.reason;
    expect(reason).toMatch(/Shared token budget exhausted/);

    for (let i = 0; i < 3; i++) settle(i, failResult(mockState.spawns[i].runId, 'aborted', reason!, '', i === 0 ? 60 : i === 1 ? 40 : 0));
    const result = await started;
    const snapshot = result.details as DelegateRunSnapshot;

    expect(snapshot.status).toBe('partial');
    expect(snapshot.budget).toMatchObject({ exhausted: true, reason, tokenPercent: 100 });
    expect(snapshot.children.map((child) => child.status)).toEqual(['partial', 'partial', 'partial']);
    expect(snapshot.children.every((child) => child.evidence?.status === 'partial')).toBe(true);
    expect(new Set(snapshot.children.map((child) => child.error))).toEqual(new Set([reason]));
  });

  it('settles completion versus cost exhaustion deterministically with one final status per child', async () => {
    const { tool, ctx } = await harness();
    const started = tool.execute('id', {
      action: 'start',
      intent: 'cost race',
      execution: 'foreground',
      maxTotalCostUsd: 1,
      tasks: [
        { id: 'a', task: 'a', capabilities: { mutation: 'none' } },
        { id: 'b', task: 'b', capabilities: { mutation: 'none' } },
      ],
    }, undefined, undefined, ctx);
    await vi.waitFor(() => expect(mockState.spawns).toHaveLength(2));
    markRuntimeRunning(0);
    markRuntimeRunning(1);
    settle(0, okResult(mockState.spawns[0].runId, 10, 0.6));
    emitUsage(1, usage(10, 0.4));
    const reason = /Shared cost budget exhausted/.source;
    settle(1, failResult(mockState.spawns[1].runId, 'aborted', 'Shared cost budget exhausted: aggregate cost $1.000000 reached maxTotalCostUsd $1.', '', 10, 0.4));

    const snapshot = (await started).details as DelegateRunSnapshot;
    expect(snapshot.budget?.reason).toMatch(new RegExp(reason));
    expect(snapshot.children).toHaveLength(2);
    expect(snapshot.children.map((child) => child.status).sort()).toEqual(['completed', 'partial']);
    expect(snapshot.completedAt).toBeTypeOf('number');
    expect(snapshot.children.every((child) => ['completed', 'partial'].includes(child.status))).toBe(true);
  });

  it('handles cancellation immediately before completion and explicit cancellation cleanup', async () => {
    const { tool, ctx } = await harness();
    const controller = new AbortController();
    const started = tool.execute('id', {
      action: 'start',
      intent: 'cancel race',
      execution: 'foreground',
      tasks: [{ id: 'a', task: 'a', capabilities: { mutation: 'none' } }],
    }, controller.signal, undefined, ctx);
    await vi.waitFor(() => expect(mockState.spawns).toHaveLength(1));
    markRuntimeRunning(0);
    controller.abort();
    settle(0, failResult(mockState.spawns[0].runId, 'aborted', 'Aborted by caller', evidence('partial', 'cancelled')));

    const snapshot = (await started).details as DelegateRunSnapshot;
    expect(mockState.spawns[0].aborts).toBe(1);
    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.children[0]).toMatchObject({ status: 'cancelled', error: 'Aborted by caller' });
    const cancelAgain = await tool.execute('id', { action: 'cancel', runId: snapshot.runId }, undefined, undefined, ctx);
    expect(cancelAgain.content[0].text).toBe('No selected children are still cancellable.');
  });

  it('retains salvageable timeout/handoff patches and does not advertise nonexistent patches', async () => {
    const { tool, ctx, agentDir } = await harness();
    const patch = join(agentDir, 'subagent-runs', 'delegate', 'runtime-1.patch');
    const missingPatch = join(agentDir, 'missing.patch');
    const first = tool.execute('id', {
      action: 'start',
      intent: 'salvage',
      execution: 'foreground',
      tasks: [
        { id: 'a', task: 'a', capabilities: { mutation: 'worktree' } },
        { id: 'b', task: 'b', capabilities: { mutation: 'worktree' } },
      ],
    }, undefined, undefined, ctx);
    await vi.waitFor(() => expect(mockState.spawns).toHaveLength(2));
    mockState.records[0].worktree = { path: join(agentDir, 'wt-a'), patchPath: patch, changedFiles: 1 };
    mockState.records[1].worktree = { path: join(agentDir, 'wt-b'), patchPath: missingPatch, changedFiles: 1 };
    const patchDir = join(agentDir, 'subagent-runs', 'delegate');
    mkdirSync(patchDir, { recursive: true });
    writeFileSync(patch, 'diff --git a/file b/file\n');
    expect(existsSync(missingPatch)).toBe(false);
    settle(0, failResult(mockState.spawns[0].runId, 'handoff_failed', 'Timed out after 10ms; handoff capture crashed', evidence('partial', 'salvageable timeout')));
    settle(1, failResult(mockState.spawns[1].runId, 'handoff_failed', 'Timed out after 10ms; handoff capture crashed', evidence('partial', 'missing patch')));

    const snapshot = (await first).details as DelegateRunSnapshot;
    expect(snapshot.children[0].evidence?.artifacts).toContainEqual({ kind: 'patch', path: patch, description: 'Isolated worktree handoff patch' });
    expect(snapshot.children[1].evidence?.artifacts.some((artifact) => artifact.path === missingPatch)).toBe(false);
    expect(snapshot.children.every((child) => child.status === 'partial')).toBe(true);
  });

  it('classifies handoff infrastructure failure after cancellation as failed without advertising a removed patch', async () => {
    const { tool, ctx, agentDir } = await harness();
    const start = await tool.execute('id', {
      action: 'start',
      intent: 'background cancel',
      execution: 'background',
      tasks: [{ id: 'a', task: 'a', capabilities: { mutation: 'worktree' } }],
    }, undefined, undefined, ctx);
    await vi.waitFor(() => expect(mockState.spawns).toHaveLength(1));
    mockState.records[0].worktree = { path: join(agentDir, 'wt'), patchPath: join(agentDir, 'gone.patch'), changedFiles: 1 };
    const snapshot = start.details as DelegateRunSnapshot;
    const cancel = await tool.execute('id', { action: 'cancel', runId: snapshot.runId }, undefined, undefined, ctx);
    expect(cancel.content[0].text).toContain('Cancellation requested for 1 child');
    settle(0, failResult(mockState.spawns[0].runId, 'handoff_failed', 'Aborted by caller; handoff capture crashed', evidence('partial', 'cancel handoff')));
    await vi.waitFor(async () => {
      const status = await tool.execute('id', { action: 'status', runId: snapshot.runId }, undefined, undefined, ctx);
      expect((status.details as DelegateRunSnapshot).status).toBe('failed');
      expect((status.details as DelegateRunSnapshot).children[0].evidence?.artifacts).toEqual([]);
    });
  });
});

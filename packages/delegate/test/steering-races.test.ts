import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DelegateCoordinator } from '../src/coordinator.ts';
import { normalizeEvidence } from '../src/evidence.ts';
import { applySharedBudgetExhaustion, RunRegistry } from '../src/lifecycle.ts';
import { steeringEvent, validateSteeringRequest } from '../src/steering.ts';
import {
  STEERING_REQUEST_SCHEMA_VERSION,
  type CapabilityGrant,
  type ChildSnapshot,
  type DelegateRunSnapshot,
  type SteeringRequest,
} from '../src/types.ts';

const mockState = vi.hoisted(() => ({
  spawns: [] as Array<{
    runId: string;
    signal?: AbortSignal;
    resolve: (value: unknown) => void;
    record: { runId: string; status: string; startedAt: number; queuedAt: number; runningAt: number; endedAt?: number; usage?: unknown; transcript: unknown[] };
  }>,
  shortcuts: new Map<string, { description: string; handler: (ctx: TestContext) => Promise<void> | void }>(),
  tool: undefined as undefined | { execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((value: unknown) => void) | undefined, ctx: TestContext) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: unknown }> },
  events: [] as Array<{ name: string; value: unknown }>,
}));

type TestContext = {
  cwd: string;
  mode?: 'headless';
  ui: { notifications?: Array<{ message: string; level: string }>; notify: (message: string, level?: string) => void };
  sessionManager: { getSessionFile: () => string | undefined };
};

vi.mock('@earendil-works/pi-coding-agent', () => ({
  DynamicBorder: class DynamicBorder { constructor(public renderBorder: (value: string) => string) {} },
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? '/tmp',
  getSettingsListTheme: () => ({}),
  keyHint: (_id: string, fallback: string) => fallback,
}));

vi.mock('@earendil-works/pi-tui', () => ({
  Container: class Container { addChild(_child: unknown) {} render(_width: number) { return []; } invalidate() {} },
  Key: { escape: 'escape', down: 'down', up: 'up', enter: 'enter', left: 'left' },
  SelectList: class SelectList {},
  SettingsList: class SettingsList {},
  Text: class Text { constructor(public text: string) {} setText(text: string) { this.text = text; } },
  matchesKey: (data: string, key: string) => data === key,
  truncateToWidth: (value: string, width: number) => value.slice(0, width),
}));

vi.mock('../src/runtime/subagents.ts', () => ({
  createSubagentRuntime: () => ({
    setMaxConcurrent: vi.fn(),
    listRuns: () => mockState.spawns.map((spawn) => spawn.record),
    spawnDetached: (options: { signal?: AbortSignal }) => {
      const runId = `runtime-${mockState.spawns.length + 1}`;
      let resolve!: (value: unknown) => void;
      const done = new Promise<unknown>((res) => { resolve = res; });
      const now = Date.now();
      const record = { runId, status: 'running', startedAt: now, queuedAt: now, runningAt: now, transcript: [] as unknown[] };
      mockState.spawns.push({ runId, signal: options.signal, resolve, record });
      return { runId, done };
    },
  }),
  readRunArtifacts: () => [],
  sweepRunArtifactsOnce: () => undefined,
}));

const roots: string[] = [];

const grant: CapabilityGrant = {
  mutation: 'worktree',
  tools: ['read', 'bash'],
  worktree: true,
  timeoutMs: 10_000,
  maxTokens: 20_000,
  maxCostUsd: 1,
  refusedTools: [],
  allowedPaths: ['src'],
};

function child(status: ChildSnapshot['status'] = 'running', childId = 'child-1'): ChildSnapshot {
  return { childId, taskId: childId, label: childId, status, grant: { ...grant } };
}

function request(overrides: Partial<SteeringRequest> = {}): SteeringRequest {
  return {
    schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
    requestId: 'steer-1',
    childId: 'child-1',
    message: 'focus on the contract race',
    ...overrides,
  };
}

function testCtx(sessionFile = '/session/a'): TestContext {
  const cwd = mkdtempSync(join(tmpdir(), 'delegate-steering-races-cwd-'));
  roots.push(cwd);
  return { cwd, mode: 'headless', ui: { notify: vi.fn() }, sessionManager: { getSessionFile: () => sessionFile } };
}

function registryRun(children: ChildSnapshot[], budget?: DelegateRunSnapshot['budget']) {
  const dir = mkdtempSync(join(tmpdir(), 'delegate-steering-races-registry-'));
  roots.push(dir);
  const registry = new RunRegistry(dir);
  return { registry, run: registry.create('steering races', 'foreground', children, '/session/a', budget) };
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

async function setupExtension() {
  vi.resetModules();
  mockState.spawns.length = 0;
  mockState.shortcuts.clear();
  mockState.events.length = 0;
  mockState.tool = undefined;
  const agentDir = mkdtempSync(join(tmpdir(), 'delegate-steering-races-agent-'));
  roots.push(agentDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { default: delegateExtension } = await import('../src/index.ts');
  delegateExtension({
    events: { emit: (name: string, value: unknown) => { mockState.events.push({ name, value }); }, on: vi.fn() },
    on: vi.fn(),
    registerShortcut: (key: string, shortcut: { description: string; handler: (ctx: TestContext) => Promise<void> | void }) => { mockState.shortcuts.set(key, shortcut); },
    registerCommand: vi.fn(),
    registerTool: (tool: NonNullable<typeof mockState.tool>) => { mockState.tool = tool; },
  } as never);
  return { agentDir, shortcut: mockState.shortcuts.get('ctrl+shift+b')!, tool: mockState.tool! };
}

class SteeringRequestLedger {
  readonly events: ReturnType<typeof steeringEvent>[] = [];
  #seen = new Map<string, ReturnType<typeof steeringEvent>>();

  deliver(input: unknown, run: DelegateRunSnapshot) {
    const validation = validateSteeringRequest(input, { children: run.children, now: 1_000 });
    if (!validation.ok) return validation;
    const previous = this.#seen.get(validation.request.requestId);
    if (previous) return { ok: true as const, duplicate: true as const, event: previous, validation };
    const event = steeringEvent({
      eventId: `event-${validation.request.requestId}`,
      requestId: validation.request.requestId,
      childId: validation.request.childId,
      at: 1_000,
      type: validation.request.narrow ? 'narrowed' : 'delivered',
      messagePreview: validation.request.message,
      receipt: validation.receipt,
    });
    this.#seen.set(validation.request.requestId, event);
    this.events.push(event);
    return { ok: true as const, duplicate: false as const, event, validation };
  }
}

afterEach(() => {
  delete process.env.PI_CODING_AGENT_DIR;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('steering coordinator race contracts', () => {
  it('settles steer versus cancel by accepting active children before cancellation and refusing the same request after cancellation wins', async () => {
    const { registry, run } = registryRun([child('running')]);
    const controller = new AbortController();
    const aborts: string[] = [];
    controller.signal.addEventListener('abort', () => aborts.push('aborted'));
    const coordinator = new DelegateCoordinator({
      registry,
      controllers: new Map([[run.children[0]!.childId, { controller, ownerSession: '/session/a' }]]),
      startRun: vi.fn(),
      publicSnapshot: (snapshot) => snapshot,
      publishDelegateState: vi.fn(),
    });

    expect(validateSteeringRequest(request(), { children: run.children })).toMatchObject({ ok: true });
    const cancel = await coordinator.execute({ action: 'cancel', runId: run.runId, childId: 'child-1' }, undefined, undefined, testCtx('/session/a') as never);
    expect(cancel.content[0]?.text).toBe('Cancellation requested for 1 child.');
    expect(aborts).toHaveLength(1);
    const cancelled = cancel.details as DelegateRunSnapshot;
    expect(cancelled.children[0]).toMatchObject({ status: 'cancelled', error: 'Cancellation requested.' });
    expect(validateSteeringRequest(request(), { children: cancelled.children })).toMatchObject({ ok: false, reason: 'child_not_active' });

    const retryCancel = await coordinator.execute({ action: 'cancel', runId: run.runId, childId: 'child-1' }, undefined, undefined, testCtx('/session/a') as never);
    expect(retryCancel.content[0]?.text).toBe('No selected children are still cancellable.');
    expect(aborts).toHaveLength(1);
  });

  it('keeps a foreground-detached child steerable without aborting or resetting the runtime controller', async () => {
    const { agentDir, shortcut, tool } = await setupExtension();
    const ctx = testCtx('/session/a');
    const foreground = tool.execute('call', {
      action: 'start',
      intent: 'detach while steering is possible',
      execution: 'foreground',
      tasks: [{ id: 'child-1', label: 'child-1', task: 'slow child', capabilities: { mutation: 'none' } }],
    }, undefined, undefined, ctx);
    expect(mockState.spawns).toHaveLength(1);

    await shortcut.handler(ctx);
    const detached = await foreground;
    const snapshot = detached.details as DelegateRunSnapshot;
    expect(snapshot).toMatchObject({ execution: 'background', status: 'running' });
    expect(mockState.spawns[0]!.signal?.aborted).toBe(false);
    expect(validateSteeringRequest(request({ childId: snapshot.children[0]!.childId }), { children: snapshot.children })).toMatchObject({ ok: true });

    const persisted = JSON.parse(readFileSync(join(agentDir, 'delegate-runs', 'registry', `${snapshot.runId}.json`), 'utf8')) as DelegateRunSnapshot;
    expect(persisted).toMatchObject({ execution: 'background', status: 'running' });
    completeSpawn(0);
  });

  it('makes shared-budget exhaustion win over in-flight steering and refuse retries against children converted to partial evidence', () => {
    const { run } = registryRun([child('running', 'child-1'), child('queued', 'child-2')], { maxTotalTokens: 100 });
    expect(validateSteeringRequest(request(), { children: run.children })).toMatchObject({ ok: true });

    const changed = applySharedBudgetExhaustion(run, 'Shared token budget exhausted: aggregate totalTokens 100 reached maxTotalTokens 100.');

    expect(changed).toBe(2);
    expect(run.budget).toMatchObject({ exhausted: true, reason: expect.stringContaining('Shared token budget exhausted') });
    expect(run.children.map((entry) => entry.status)).toEqual(['partial', 'partial']);
    expect(run.children.every((entry) => entry.evidence?.status === 'partial')).toBe(true);
    expect(validateSteeringRequest(request(), { children: run.children })).toMatchObject({ ok: false, reason: 'child_not_active' });
  });

  it('refuses steering retries after child budget exhaustion has already terminally settled a child', () => {
    const exhausted = child('partial');
    exhausted.error = 'Child token budget exhausted.';
    exhausted.settlementCause = { scope: 'child', kind: 'tokens', reasonCode: 'delegate.budget.child_exhausted', disposition: 'partial', message: exhausted.error };
    exhausted.evidence = normalizeEvidence({ status: 'partial', summary: exhausted.error, claims: [], artifacts: [], commands: [], unresolved: [exhausted.error] });

    const result = validateSteeringRequest(request(), { children: [exhausted] });

    expect(result).toMatchObject({ ok: false, reason: 'child_not_active', reasonCode: 'delegate.handoff.failed' });
    if (result.ok) throw new Error('expected refusal');
    expect(exhausted.settlementCause).toMatchObject({ scope: 'child', kind: 'tokens', reasonCode: 'delegate.budget.child_exhausted' });
  });

  it('preserves completed evidence parsing when completion wins a steer race and refuses duplicate steering against the terminal child', () => {
    const completed = child('running');
    expect(validateSteeringRequest(request({ message: 'finish and cite evidence' }), { children: [completed] })).toMatchObject({ ok: true });
    completed.status = 'completed';
    completed.evidence = normalizeEvidence({
      schemaVersion: 'delegate.evidence.v1',
      status: 'complete',
      summary: 'done\u001b[31m',
      claims: [{ claim: 'race completed', confidence: 0.9, citations: ['test:1'] }],
      artifacts: [],
      commands: ['npm test'],
      unresolved: [],
    });

    expect(completed.evidence).toMatchObject({ status: 'complete', summary: 'done', commands: ['npm test'] });
    expect(validateSteeringRequest(request({ message: 'late retry' }), { children: [completed] })).toMatchObject({ ok: false, reason: 'child_not_active' });
  });

  it('deduplicates retried steering request ids at the coordinator seam without revalidating into multiple delivery events', () => {
    const { run } = registryRun([child('running')]);
    const ledger = new SteeringRequestLedger();

    const first = ledger.deliver(request({ message: 'same request' }), run);
    const retry = ledger.deliver(request({ message: 'same request, transport retry body ignored for idempotency' }), run);

    expect(first).toMatchObject({ ok: true, duplicate: false });
    expect(retry).toMatchObject({ ok: true, duplicate: true });
    expect(ledger.events).toHaveLength(1);
    expect(ledger.events[0]).toMatchObject({ requestId: 'steer-1', childId: 'child-1', type: 'delivered', messagePreview: 'same request' });
    if (first.ok && retry.ok) expect(retry.event).toBe(first.event);
  });
});

describe('pending steering integration race contracts', () => {
  it.todo('B2/B6: model-facing delegate action=steer races with action=cancel using one persisted steering revision and a not-delivered cause when cancel wins');
  it.todo('B2/B3/B6: runtime delivery acknowledgement races with foreground detach without respawn, takeover, or budget reset');
  it.todo('B3/B6: accepted narrowing is persisted as receipt/event before acknowledgement and final evidence records the last steering revision');
});

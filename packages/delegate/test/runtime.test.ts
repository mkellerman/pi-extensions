import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  promptDelayMs: 0,
  loaderReloadDelayMs: 0,
  modelRuntimeDelayMs: 0,
  createSessionDelayMs: 0,
  usageByPrompt: new Map<string, any>(),
  prompts: [] as string[],
  emitToolEvent: false,
  aborts: 0,
  disposes: 0,
}));

vi.mock('@earendil-works/pi-coding-agent', () => {
  class DefaultResourceLoader {
    constructor(public options: unknown) {}
    async reload() {
      if (mockState.loaderReloadDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mockState.loaderReloadDelayMs));
    }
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
    ModelRuntime: { create: async () => {
      if (mockState.modelRuntimeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mockState.modelRuntimeDelayMs));
      return {};
    } },
    resolveCliModel: () => ({ model: {} }),
    getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? '/tmp',
    defineTool: (tool: unknown) => tool,
    createAgentSession: async (args: any) => {
      if (mockState.createSessionDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mockState.createSessionDelayMs));
      const messages: any[] = [];
      const subscribers = new Set<(event: any) => void>();
      let aborted = false;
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
          return Promise.resolve();
        },
        dispose: () => { mockState.disposes++; },
        prompt: async (prompt: string) => {
          mockState.prompts.push(prompt);
          subscribers.forEach((cb) => cb({ type: 'turn_start' }));
          if (mockState.emitToolEvent) subscribers.forEach((cb) => cb({ type: 'tool_execution_start', toolName: 'read' }));
          if (mockState.promptDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mockState.promptDelayMs));
          if (aborted) return;
          let text = `ok: ${prompt}`;
          if (prompt === 'write-and-lock' || prompt === 'write-lock-delay') {
            writeFileSync(join(args.cwd, 'child.txt'), 'child change\n');
            const lock = execFileSync('git', ['-C', args.cwd, 'rev-parse', '--git-path', 'index.lock'], { encoding: 'utf8' }).trim();
            writeFileSync(lock, 'locked');
            if (prompt === 'write-lock-delay') await new Promise((resolve) => setTimeout(resolve, 80));
            text = 'finished with child edits';
          }
          if (prompt === 'search-symlink') {
            const tool = args.customTools.find((candidate: any) => String(candidate.name).endsWith('_search'));
            const result = await tool.execute('id', { query: 'needle', path: 'escape', maxResults: 5 });
            text = result.content[0].text;
          }
          if (prompt === 'search-outside-default') {
            const tool = args.customTools.find((candidate: any) => String(candidate.name).endsWith('_search'));
            const result = await tool.execute('id', { query: 'needle', path: process.env.DELEGATE_TEST_OUTSIDE, maxResults: 5 });
            text = result.content[0].text;
          }
          if (prompt === 'read-symlink') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const result = await tool.execute('id', { path: 'escape/secret.txt' });
            text = result.content[0].text;
          }
          if (prompt === 'cache-search') {
            const tool = args.customTools.find((candidate: any) => String(candidate.name).endsWith('_search'));
            subscribers.forEach((cb) => cb({ type: 'tool_execution_start', toolName: tool.name, input: { query: 'needle', path: '.', maxResults: 5 } }));
            const first = await tool.execute('a', { query: 'needle', path: '.', maxResults: 5 });
            subscribers.forEach((cb) => cb({ type: 'tool_execution_start', toolName: tool.name, input: { query: 'needle', path: '.', maxResults: 5 } }));
            const second = await tool.execute('b', { query: 'needle', path: '.', maxResults: 5 });
            text = JSON.stringify({ same: first.content[0].text === second.content[0].text, firstHit: first.details.cacheHit, secondHit: second.details.cacheHit });
          }
          if (prompt === 'cache-read-exact') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const first = await tool.execute('a', { path: 'file.txt', offset: 1, limit: 1 });
            writeFileSync(join(args.cwd, 'file.txt'), 'changed\\n');
            const second = await tool.execute('b', { path: 'file.txt', offset: 1, limit: 1 });
            text = JSON.stringify({ first: first.content[0].text, second: second.content[0].text, firstHit: first.details.cacheHit, secondHit: second.details.cacheHit });
          }
          if (prompt === 'cache-read-args') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const first = await tool.execute('a', { path: 'file.txt', offset: 1, limit: 1 });
            const second = await tool.execute('b', { path: 'file.txt', offset: 2, limit: 1 });
            text = JSON.stringify({ first: first.content[0].text, second: second.content[0].text, firstHit: first.details.cacheHit, secondHit: second.details.cacheHit });
          }
          if (prompt === 'cache-read-denied-failed') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const denied1 = await tool.execute('a', { path: 'escape/secret.txt' });
            const denied2 = await tool.execute('b', { path: 'escape/secret.txt' });
            text = JSON.stringify({ deniedText: denied2.content[0].text, deniedHits: [denied1.details.cacheHit, denied2.details.cacheHit] });
          }
          if (prompt === 'cache-read-failed') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const failed1 = await tool.execute('c', { path: 'missing.txt' });
            const failed2 = await tool.execute('d', { path: 'missing.txt' });
            text = JSON.stringify({ failedText: failed2.content[0].text, failedHits: [failed1.details.cacheHit, failed2.details.cacheHit] });
          }
          if (prompt === 'cache-read-mutability') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            const first = await tool.execute('a', { path: 'file.txt' });
            first.content[0].text = 'mutated';
            first.details.path = 'mutated';
            const second = await tool.execute('b', { path: 'file.txt' });
            text = JSON.stringify({ secondText: second.content[0].text, secondPathMutated: second.details.path === 'mutated', secondHit: second.details.cacheHit });
          }
          if (prompt === 'cache-read-diagnostics') {
            const tool = args.customTools.find((candidate: any) => candidate.name === 'read');
            subscribers.forEach((cb) => cb({ type: 'tool_execution_start', toolName: 'read', input: { path: 'file.txt' } }));
            await tool.execute('a', { path: 'file.txt' });
            subscribers.forEach((cb) => cb({ type: 'tool_execution_start', toolName: 'read', input: { path: 'file.txt' } }));
            await tool.execute('b', { path: 'file.txt' });
            text = 'diagnostics done';
          }
          if (prompt === 'write-delay') {
            writeFileSync(join(args.cwd, 'child.txt'), 'partial child change\\n');
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
          const usage = mockState.usageByPrompt.get(prompt);
          const message = usage
            ? { role: 'assistant', content: [{ type: 'text', text }], usage }
            : { role: 'assistant', content: [{ type: 'text', text }] };
          messages.push(message);
          subscribers.forEach((cb) => cb({ type: 'message_end', message }));
        },
      };
      return { session };
    },
  };
});

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

async function importRuntime() {
  return await import('../src/runtime/subagents.ts');
}

function makeRepo(): { root: string; agentDir: string; artifactsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'delegate-runtime-repo-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'delegate-runtime-agent-'));
  const artifactsDir = mkdtempSync(join(tmpdir(), 'delegate-runtime-artifacts-'));
  roots.push(root, agentDir, artifactsDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  git(root, 'init');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  return { root, agentDir, artifactsDir };
}

afterEach(() => {
  mockState.promptDelayMs = 0;
  mockState.loaderReloadDelayMs = 0;
  mockState.modelRuntimeDelayMs = 0;
  mockState.createSessionDelayMs = 0;
  mockState.usageByPrompt.clear();
  mockState.prompts.length = 0;
  mockState.emitToolEvent = false;
  mockState.aborts = 0;
  mockState.disposes = 0;
  delete process.env.DELEGATE_TEST_OUTSIDE;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('subagent runtime usage telemetry', () => {
  it('reports detailed provider usage categories and live activity telemetry', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.emitToolEvent = true;
    mockState.usageByPrompt.set('usage-categories', {
      input: 100,
      output: 25,
      cacheRead: 40,
      cacheWrite: 10,
      totalTokens: 175,
      cost: { total: 0.12 },
    });
    const telemetry: any[] = [];
    const usageUpdates: any[] = [];
    const runtime = createSubagentRuntime({ namespace: 'usage-test', maxConcurrent: 1 });

    const result = await runtime.spawn({
      prompt: 'usage-categories',
      timeoutMs: 1_000,
      onTelemetry: (snapshot) => telemetry.push(snapshot),
      onUsage: (usage) => usageUpdates.push(usage),
    });

    expect(result.ok).toBe(true);
    expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 10, totalTokens: 175, cost: 0.12 });
    expect(usageUpdates.at(-1)).toMatchObject(result.usage);
    expect(telemetry.at(-1)).toMatchObject({ turns: 1, toolCalls: 1, usage: result.usage });
    expect(typeof telemetry.at(-1).lastActivity).toBe('number');
    expect(runtime.listRuns()[0]?.telemetry).toMatchObject({ turns: 1, toolCalls: 1, usage: result.usage });
  });

  it('defaults to input-output while preserving explicit provider-total enforcement', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('accounting', { input: 100, output: 20, cacheRead: 80, cacheWrite: 5, totalTokens: 205 });
    const runtime = createSubagentRuntime({ namespace: 'accounting-test', maxConcurrent: 1 });

    const defaultResult = await runtime.spawn({ prompt: 'accounting', maxTokens: 150, timeoutMs: 1_000 });
    expect(defaultResult.ok).toBe(true);

    const providerTotal = await runtime.spawn({ prompt: 'accounting', maxTokens: 150, tokenAccounting: 'provider-total', timeoutMs: 1_000 });
    expect(providerTotal.ok).toBe(false);
    if (!providerTotal.ok) expect(providerTotal.error).toMatch(/Token budget exceeded/);

    const uncached = await runtime.spawn({ prompt: 'accounting', maxTokens: 130, tokenAccounting: 'uncached', timeoutMs: 1_000 });
    expect(uncached.ok).toBe(true);
  });

  it('does not stop a child at 500k solely because multi-turn cache reads inflate provider total', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('production-cache-telemetry', { input: 64_209, output: 3_807, cacheRead: 485_888, totalTokens: 553_904 });
    const runtime = createSubagentRuntime({ namespace: 'production-accounting-test', maxConcurrent: 1 });

    expect((await runtime.spawn({ prompt: 'production-cache-telemetry', maxTokens: 500_000, timeoutMs: 1_000 })).ok).toBe(true);
    const billed = await runtime.spawn({ prompt: 'production-cache-telemetry', maxTokens: 500_000, tokenAccounting: 'provider-total', timeoutMs: 1_000 });
    expect(billed.ok).toBe(false);
  });

  it('injects configurable soft threshold notices without aborting', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('thresholds', { input: 60, output: 0, totalTokens: 60, cost: { total: 0.6 } });
    const runtime = createSubagentRuntime({ namespace: 'threshold-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'thresholds', maxTokens: 100, maxCostUsd: 1, budgetThresholds: [0.5], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    expect(mockState.prompts).toHaveLength(3);
    expect(mockState.prompts[1]).toContain('Soft budget notice');
    expect(mockState.prompts[1]).toContain('Assess whether your current evidence is sufficient');
    expect(mockState.prompts[1]).toContain('Do not assume any task shape');
    expect(mockState.prompts[2]).toContain('Soft budget notice');
  });

  it('fires each normalized soft token threshold once in deterministic crossing order', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('multi-crossing', { input: 80, output: 0, totalTokens: 80 });
    const runtime = createSubagentRuntime({ namespace: 'threshold-order-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'multi-crossing', maxTokens: 100, budgetThresholds: [75, 0.25, 50, 0.5, 1, 0], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    const notices = mockState.prompts.slice(1);
    expect(notices).toHaveLength(3);
    expect(notices.map((notice) => /at least (\d+)%/.exec(notice)?.[1])).toEqual(['25', '50', '75']);
  });

  it('tracks token and cost soft thresholds independently', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('token-cost-independent', { input: 60, output: 0, totalTokens: 60, cost: { total: 0.8 } });
    const runtime = createSubagentRuntime({ namespace: 'threshold-independent-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'token-cost-independent', maxTokens: 100, maxCostUsd: 1, budgetThresholds: [0.5, 0.75], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    const notices = mockState.prompts.slice(1);
    expect(notices).toHaveLength(3);
    expect(notices[0]).toContain('50% of its token budget');
    expect(notices[1]).toContain('50% of its cost budget');
    expect(notices[2]).toContain('75% of its cost budget');
  });

  it('uses the selected token accounting policy for soft thresholds', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('accounted-threshold', { input: 100, output: 10, cacheRead: 80, cacheWrite: 0, totalTokens: 190 });
    const runtime = createSubagentRuntime({ namespace: 'threshold-accounting-test', maxConcurrent: 1 });

    const provider = await runtime.spawn({ prompt: 'accounted-threshold', maxTokens: 100, budgetThresholds: [0.5], timeoutMs: 1_000 });
    const providerPrompts = [...mockState.prompts];
    mockState.prompts.length = 0;
    const uncached = await runtime.spawn({ prompt: 'accounted-threshold', maxTokens: 120, tokenAccounting: 'uncached', budgetThresholds: [0.5], timeoutMs: 1_000 });

    expect(provider.ok).toBe(false);
    expect(providerPrompts).toHaveLength(1);
    expect(uncached.ok).toBe(true);
    expect(mockState.prompts).toHaveLength(2);
    expect(mockState.prompts[1]).toContain('uncached accounting');
  });

  it('does not inject a queued soft notice after the same message settles over a hard budget', async () => {
    const { createSubagentRuntime } = await importRuntime();
    mockState.usageByPrompt.set('hard-settlement', { input: 120, output: 0, totalTokens: 120 });
    const runtime = createSubagentRuntime({ namespace: 'threshold-settlement-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'hard-settlement', maxTokens: 100, budgetThresholds: [0.5], timeoutMs: 1_000 });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Token budget exceeded (100)');
    expect(mockState.prompts).toEqual(['hard-settlement']);
    expect(mockState.aborts).toBe(1);
  });
});

describe('subagent runtime deadlines', () => {
  it('times out during setup before loader/session creation and removes worktree state', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    mockState.modelRuntimeDelayMs = 80;
    const runtime = createSubagentRuntime({ namespace: 'deadline-setup-test', artifactsDir, maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'never-prompted', cwd: root, worktree: true, timeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Timed out after 20ms');
    expect(mockState.prompts).toEqual([]);
    expect(mockState.aborts).toBe(0);
    expect(mockState.disposes).toBe(0);
    expect(runtime.activeCount()).toBe(0);
    expect(runtime.listRuns()[0]?.worktree).toBeUndefined();
  });

  it('times out during loader reload and removes worktree state before session exists', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    mockState.loaderReloadDelayMs = 80;
    const runtime = createSubagentRuntime({ namespace: 'deadline-loader-test', artifactsDir, maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'never-prompted', cwd: root, worktree: true, timeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Timed out after 20ms');
    expect(mockState.prompts).toEqual([]);
    expect(mockState.aborts).toBe(0);
    expect(mockState.disposes).toBe(0);
    expect(runtime.listRuns()[0]?.worktree).toBeUndefined();
  });

  it('times out during session creation, aborts and disposes the late session without prompting', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    mockState.createSessionDelayMs = 80;
    const runtime = createSubagentRuntime({ namespace: 'deadline-session-test', artifactsDir, maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'never-prompted', cwd: root, worktree: true, timeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Timed out after 20ms');
    expect(mockState.prompts).toEqual([]);
    expect(mockState.aborts).toBe(1);
    expect(mockState.disposes).toBe(1);
    expect(runtime.listRuns()[0]?.worktree).toBeUndefined();
  });

  it('times out during prompt execution, aborts/disposes, and salvages worktree handoff', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'deadline-prompt-test', artifactsDir, maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'write-delay', cwd: root, worktree: true, timeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('Timed out after 20ms');
    expect(mockState.aborts).toBe(1);
    expect(mockState.disposes).toBe(1);
    const record = runtime.listRuns()[0];
    expect(record?.worktree?.path).toBeTruthy();
    expect(record?.worktree?.patchPath).toBeTruthy();
    expect(record?.worktree?.changedFiles).toBe(1);
    expect(existsSync(record!.worktree!.patchPath!)).toBe(true);
    expect(readFileSync(record!.worktree!.patchPath!, 'utf8')).toContain('partial child change');
  });

  it('preserves salvage diagnostics when a timed-out prompt also hits handoff capture failure', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'deadline-handoff-test', artifactsDir, maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'write-lock-delay', cwd: root, worktree: true, timeoutMs: 20 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('handoff_failed');
      expect(result.error).toContain('Timed out after 20ms');
      expect(result.error).toMatch(/stage handoff/i);
    }
    expect(mockState.aborts).toBe(1);
    expect(mockState.disposes).toBe(1);
    const record = runtime.listRuns()[0];
    expect(record?.worktree?.path).toBeTruthy();
    expect(record?.worktree?.patchPath).toBeUndefined();
  });

  it('times out queued runs from admission rather than after slot acquisition', async () => {
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'deadline-test', maxConcurrent: 1 });
    mockState.promptDelayMs = 80;
    const first = runtime.spawnDetached({ prompt: 'hold-slot', timeoutMs: 1_000 });
    const second = runtime.spawn({ prompt: 'queued', timeoutMs: 20 });

    const result = await second;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('aborted');
      expect(result.error).toMatch(/Timed out after 20ms/);
    }
    await first.done;
  });
});

describe('run artifacts', () => {
  it('selects the newest 500 artifacts globally after reading all namespaces', async () => {
    const { readRunArtifacts } = await importRuntime();
    const root = mkdtempSync(join(tmpdir(), 'delegate-artifacts-'));
    roots.push(root);
    mkdirSync(join(root, 'old'), { recursive: true });
    mkdirSync(join(root, 'new'), { recursive: true });
    for (let i = 0; i < 520; i++) {
      writeFileSync(join(root, 'old', `old-${i}.json`), JSON.stringify({ runId: `old-${i}`, status: 'completed', promptPreview: 'old', startedAt: i }));
    }
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(root, 'new', `new-${i}.json`), JSON.stringify({ runId: `new-${i}`, status: 'completed', promptPreview: 'new', startedAt: 10_000 + i }));
    }

    const artifacts = readRunArtifacts(root);
    expect(artifacts).toHaveLength(500);
    expect(artifacts.slice(0, 10).map((artifact) => artifact.runId)).toEqual([
      'new-9', 'new-8', 'new-7', 'new-6', 'new-5', 'new-4', 'new-3', 'new-2', 'new-1', 'new-0',
    ]);
  });
});

describe('worktree handoff classification', () => {
  it('reports handoff capture infrastructure failures without dropping worktree diagnostics', async () => {
    const { root, artifactsDir } = makeRepo();
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'handoff-test', artifactsDir, maxConcurrent: 1 });
    const result = await runtime.spawn({ prompt: 'write-and-lock', cwd: root, worktree: true, timeoutMs: 1_000 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('handoff_failed');
      expect(result.error).toMatch(/stage handoff/i);
    }
    const record = runtime.listRuns()[0];
    expect(record?.worktree?.path).toBeTruthy();
    expect(record?.worktree?.patchPath).toBeUndefined();
  });
});

describe('delegate path boundaries and cache', () => {
  it('does not restrict delegate_search by default', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-search-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'delegate-search-outside-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-search-agent-'));
    roots.push(root, outside, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.DELEGATE_TEST_OUTSIDE = outside;
    writeFileSync(join(outside, 'secret.txt'), 'needle\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'search-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'search-outside-default', cwd: root, safeSearch: true, timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toContain('secret.txt');
  });

  it('rejects delegate_search symlink paths that realpath outside granted roots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-search-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'delegate-search-outside-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-search-agent-'));
    roots.push(root, outside, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(outside, 'secret.txt'), 'needle\n');
    symlinkSync(outside, join(root, 'escape'), 'dir');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'search-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'search-symlink', cwd: root, safeSearch: true, searchRoots: ['.'], timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toBe('Search path escapes the granted roots.');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('needle\n');
  });

  it('rejects runtime read symlink paths that realpath outside granted roots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'delegate-read-outside-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-agent-'));
    roots.push(root, outside, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(outside, 'secret.txt'), 'needle\n');
    symlinkSync(outside, join(root, 'escape'), 'dir');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'read-symlink', cwd: root, tools: ['read'], readRoots: ['.'], timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toBe('Path is outside the granted roots.');
  });

  it('caches exact unrestricted read tool calls without changing content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'original\nsecond\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-exact', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({ first: 'original', second: 'original', firstHit: false, secondHit: true });
  });

  it('misses the read cache when arguments change', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'first\nsecond\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-args-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-args', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({ first: 'first', second: 'second', firstHit: false, secondHit: false });
  });

  it('caches denied read results as exact deterministic tool outcomes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'delegate-read-cache-outside-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, outside, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(outside, 'secret.txt'), 'needle\n');
    symlinkSync(outside, join(root, 'escape'), 'dir');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-denied-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-denied-failed', cwd: root, tools: ['read'], readRoots: ['.'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({
      deniedText: 'Path is outside the granted roots.',
      deniedHits: [false, true],
    });
  });

  it('caches failed unrestricted read results as exact deterministic tool outcomes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-failed-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-failed', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const parsed = JSON.parse(result.text);
      expect(parsed.failedText).toMatch(/^Read failed:/);
      expect(parsed.failedHits).toEqual([false, true]);
    }
  });

  it('isolates read caches per child run', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'original\nsecond\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-isolation-test', maxConcurrent: 1 });

    const first = await runtime.spawn({ prompt: 'cache-read-exact', cwd: root, tools: ['read'], timeoutMs: 1_000 });
    const second = await runtime.spawn({ prompt: 'cache-read-exact', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(JSON.parse(first.text)).toMatchObject({ firstHit: false, secondHit: true });
      expect(JSON.parse(second.text)).toMatchObject({ firstHit: false, secondHit: true });
    }
  });

  it('returns cached read clones so caller mutations cannot corrupt stored results', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'immutable\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-clone-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-mutability', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({ secondText: 'immutable\n', secondPathMutated: false, secondHit: true });
  });

  it('records accurate cache-hit diagnostics on read tool transcript entries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-read-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-read-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'needle\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'read-cache-diagnostics-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-read-diagnostics', cwd: root, tools: ['read'], timeoutMs: 1_000 });

    expect(result.ok).toBe(true);
    const tools = runtime.listRuns()[0]?.transcript?.filter((entry) => entry.kind === 'tool');
    expect(tools?.map((entry) => entry.toolCall?.cacheHit)).toEqual([false, true]);
    expect(tools?.map((entry) => entry.toolCall?.inspectedPaths)).toEqual([['file.txt'], ['file.txt']]);
  });

  it('caches exact identical delegate_search tool calls without changing content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-cache-root-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-cache-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    writeFileSync(join(root, 'file.txt'), 'needle\n');
    const { createSubagentRuntime } = await importRuntime();
    const runtime = createSubagentRuntime({ namespace: 'cache-test', maxConcurrent: 1 });

    const result = await runtime.spawn({ prompt: 'cache-search', cwd: root, safeSearch: true, timeoutMs: 1_000 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(JSON.parse(result.text)).toEqual({ same: true, firstHit: false, secondHit: true });
  });
});

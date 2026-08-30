import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { admit } from '../src/admission.ts';
import { grantCapabilities, isMonotonicGrant, narrowCapabilities } from '../src/capabilities.ts';
import { normalizeEvidence } from '../src/evidence.ts';
import { applySharedBudgetExhaustion, reconcileSnapshotMetrics, RunRegistry, sharedBudgetExhaustionReason } from '../src/lifecycle.ts';

const child = (status: 'queued' | 'running' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled') => ({
  childId: Math.random().toString(), taskId: 't', label: 't', status,
  grant: grantCapabilities(undefined),
});

describe('admission', () => {
  it('applies safe defaults', () => {
    const value = admit({ intent: 'review independently', tasks: [{ task: 'Review auth' }] });
    expect(value.execution).toBe('foreground');
    expect(value.tasks[0]?.grant).toMatchObject({ mutation: 'none', tools: ['read'], worktree: false });
  });


  it('sanitizes unusable ids and narrows against a parent grant', () => {
    const parent = grantCapabilities({ mutation: 'worktree', tools: ['read', 'write'], maxTokens: 120_000 });
    const value = admit({ intent: 'bounded', tasks: [{ id: '!!!', task: 'x', capabilities: { mutation: 'shared', maxTokens: 640_000 } }] }, parent);
    expect(value.tasks[0]?.id).toBe('task-1');
    expect(value.tasks[0]?.grant).toMatchObject({ mutation: 'worktree', maxTokens: 120_000 });
  });

  it('requires isolation for parallel mutation', () => {
    expect(() => admit({ intent: 'edit', tasks: [
      { task: 'a', capabilities: { mutation: 'shared' } },
      { task: 'b' },
    ] })).toThrow(/shared mutation/);
  });

  it('allows parallel worktree writers', () => {
    const value = admit({ intent: 'implement', execution: 'background', tasks: [
      { task: 'a', capabilities: { mutation: 'worktree' } },
      { task: 'b', capabilities: { mutation: 'worktree' } },
    ] });
    expect(value.tasks.every((task) => task.grant.worktree)).toBe(true);
  });
});

describe('capabilities', () => {
  it('drops mutation-capable tools from read-only children', () => {
    const grant = grantCapabilities({ mutation: 'none', tools: ['read', 'write', 'bash'] });
    expect(grant.tools).toEqual(['read']);
    expect(grant.refusedTools).toEqual(['write', 'bash']);
  });


  it('supports implementation-sized budgets while enforcing a parent ceiling', () => {
    const requested = grantCapabilities({ mutation: 'worktree', maxTokens: 640_000, maxCostUsd: 10, timeoutMs: 3_600_000 });
    const parent = grantCapabilities({ mutation: 'worktree', maxTokens: 320_000, maxCostUsd: 4, timeoutMs: 1_800_000 });
    expect(requested).toMatchObject({ maxTokens: 640_000, maxCostUsd: 10 });
    expect(narrowCapabilities(parent, requested)).toMatchObject({ maxTokens: 320_000, maxCostUsd: 4, timeoutMs: 1_800_000 });
  });

  it('does not allow descendants to widen authority', () => {
    const parent = grantCapabilities({ mutation: 'worktree', tools: ['read', 'write'], maxTokens: 80_000 });
    const narrow = grantCapabilities({ mutation: 'none', tools: ['read'], maxTokens: 40_000 });
    const wide = grantCapabilities({ mutation: 'shared', tools: ['read', 'write'], maxTokens: 90_000 });
    expect(isMonotonicGrant(parent, narrow)).toBe(true);
    expect(isMonotonicGrant(parent, wide)).toBe(false);
  });

  it('narrows path roots monotonically without adding default restrictions', () => {
    const unrestricted = grantCapabilities({ mutation: 'none', tools: ['read'] });
    expect(unrestricted.readRoots).toBeUndefined();
    expect(unrestricted.searchRoots).toBeUndefined();
    expect(unrestricted.allowedPaths).toBeUndefined();

    const parent = grantCapabilities({ mutation: 'none', tools: ['read'], allowedPaths: ['src'] });
    const requested = grantCapabilities({ mutation: 'none', tools: ['read'], readRoots: ['src/lib', 'test'], searchRoots: ['src'] });
    const grant = narrowCapabilities(parent, requested);
    expect(grant.allowedPaths).toEqual(['src']);
    expect(grant.readRoots).toEqual(['src/lib']);
    expect(grant.searchRoots).toEqual(['src']);
    expect(isMonotonicGrant(parent, grant)).toBe(true);
    expect(isMonotonicGrant(parent, grantCapabilities({ mutation: 'none', tools: ['read'], readRoots: ['test'] }))).toBe(false);
  });
});

describe('evidence', () => {
  it('normalizes untrusted child output', () => {
    const packet = normalizeEvidence({
      status: 'complete', summary: 'done',
      claims: [{ claim: 'x', confidence: 3, citations: ['a', 1] }],
      artifacts: [{ kind: 'file', path: 'src/a.ts' }, { kind: 'unknown', path: 'x' }],
    });
    expect(packet.claims[0]).toEqual({ claim: 'x', confidence: 1, citations: ['a'] });
    expect(packet.artifacts).toHaveLength(1);
  });
});

describe('lifecycle', () => {

  it('persists each run separately and marks interrupted runs failed after restart', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'delegate-registry-')), 'registry.json');
    const first = new RunRegistry(file);
    const settled = first.create('done', 'foreground', [child('completed')], '/session/a');
    first.settle(settled);
    const interrupted = first.create('interrupted', 'background', [child('running')], '/session/a');
    interrupted.hostPid = 999_999_999;
    first.touch(interrupted);

    const registryDir = join(file, '..', 'registry');
    expect(readdirSync(registryDir).filter((entry) => entry.endsWith('.json'))).toHaveLength(2);

    const loaded = new RunRegistry(file);
    expect(loaded.resolve(settled.runId).status).toBe('completed');
    expect(loaded.list().find((run) => run.intent === 'interrupted')?.status).toBe('failed');
  });

  it('migrates valid runs from the old aggregate registry file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'delegate-registry-')), 'registry.json');
    const old = new RunRegistry();
    const run = old.create('legacy', 'foreground', [child('completed')]);
    old.settle(run);
    writeFileSync(file, JSON.stringify([run]));

    const loaded = new RunRegistry(file);
    expect(loaded.resolve(run.runId).status).toBe('completed');
    expect(readdirSync(join(file, '..', 'registry')).filter((entry) => entry.endsWith('.json'))).toContain(`${run.runId}.json`);
  });

  it('tolerates corrupt per-run files and still resolves unambiguous prefixes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-registry-'));
    const registry = new RunRegistry(dir);
    const run = registry.create('prefix', 'foreground', [child('completed')]);
    registry.settle(run);
    writeFileSync(join(dir, 'corrupt.json'), '{not json');

    const loaded = new RunRegistry(dir);
    expect(loaded.resolve(run.runId.slice(0, 8)).runId).toBe(run.runId);
    expect(loaded.list()).toHaveLength(1);
  });

  it('keeps runs from stale registry instances without lost updates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-registry-'));
    const first = new RunRegistry(dir);
    const second = new RunRegistry(dir);

    const a = first.create('a', 'foreground', [child('completed')]);
    const b = second.create('b', 'foreground', [child('completed')]);

    expect(first.list().map((run) => run.runId)).toEqual(expect.arrayContaining([a.runId, b.runId]));
    expect(second.list().map((run) => run.runId)).toEqual(expect.arrayContaining([a.runId, b.runId]));
  });

  it('does not mark a live run failed when another registry instance reads it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-registry-'));
    const first = new RunRegistry(dir);
    const run = first.create('live', 'background', [child('running')]);

    const second = new RunRegistry(dir);
    expect(second.resolve(run.runId).status).toBe('running');
    expect(first.resolve(run.runId).status).toBe('running');
  });

  it('maps blocked child outcomes into aggregate status', () => {
    const registry = new RunRegistry();
    const partial = registry.create('partial', 'foreground', [child('completed'), child('partial')]);
    registry.settle(partial);
    expect(partial.status).toBe('partial');
    const blocked = registry.create('blocked', 'foreground', [child('blocked')]);
    registry.settle(blocked);
    expect(blocked.status).toBe('blocked');
    const mixed = registry.create('mixed', 'foreground', [child('completed'), child('blocked')]);
    registry.settle(mixed);
    expect(mixed.status).toBe('partial');
  });

  it('reconciles aggregate budget exhaustion deterministically', () => {
    const registry = new RunRegistry();
    const run = registry.create('budget', 'foreground', [child('completed'), child('running'), child('queued')], undefined, { maxTotalTokens: 100 });
    run.children[0]!.usage = { inputTokens: 70, outputTokens: 35, totalTokens: 105 };
    reconcileSnapshotMetrics(run, run.createdAt + 50);

    const reason = sharedBudgetExhaustionReason(run);
    expect(reason).toMatch(/Shared token budget exhausted/);
    expect(applySharedBudgetExhaustion(run, reason!)).toBe(2);
    registry.settle(run);

    expect(run.budget).toMatchObject({ exhausted: true, tokenPercent: 105, reason });
    expect(run.children.map((row) => row.status)).toEqual(['completed', 'partial', 'partial']);
    expect(run.children[1]!.evidence?.unresolved[0]).toBe(reason);
    expect(run.status).toBe('partial');
  });

  it('excludes repeated cache reads from the default shared budget', () => {
    const registry = new RunRegistry();
    const run = registry.create('cached fanout', 'foreground', [child('running')], undefined, { maxTotalTokens: 500_000, tokenAccounting: 'input-output' });
    run.children[0]!.tokenAccounting = 'input-output';
    run.children[0]!.usage = { inputTokens: 64_209, outputTokens: 3_807, cacheReadTokens: 485_888, totalTokens: 553_904 };
    reconcileSnapshotMetrics(run);
    expect(run.budget).toMatchObject({ accountedTokens: 68_016, tokenPercent: 13.6032 });
    expect(sharedBudgetExhaustionReason(run)).toBeUndefined();

    run.children[0]!.tokenAccounting = 'provider-total';
    reconcileSnapshotMetrics(run);
    expect(run.budget?.accountedTokens).toBe(553_904);
    expect(sharedBudgetExhaustionReason(run)).toContain('553904 budget-accounted');
    expect(sharedBudgetExhaustionReason(run)).toContain('553904 provider-total');
  });

  it('reconciles aggregate cost exhaustion and live snapshot metrics', () => {
    const registry = new RunRegistry();
    const run = registry.create('snapshot', 'foreground', [child('running'), child('running')], undefined, { maxTotalCostUsd: 0.5 });
    run.createdAt = 1_000;
    run.children[0]!.usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3, cost: 0.2 };
    run.children[0]!.turns = 2;
    run.children[0]!.toolCalls = 1;
    run.children[0]!.lastActivityAt = 1_100;
    run.children[1]!.usage = { inputTokens: 4, outputTokens: 5, totalTokens: 9, cost: 0.31 };
    run.children[1]!.turns = 1;
    run.children[1]!.toolCalls = 3;
    run.children[1]!.lastActivityAt = 1_250;

    reconcileSnapshotMetrics(run, 1_500);

    expect(run.usage).toEqual({ inputTokens: 5, outputTokens: 7, totalTokens: 12, cost: 0.51 });
    expect(run.budget?.costPercent).toBeCloseTo(102);
    expect(sharedBudgetExhaustionReason(run)).toMatch(/Shared cost budget exhausted/);
    expect(run.elapsedMs).toBe(500);
    expect(run.turns).toBe(3);
    expect(run.toolCalls).toBe(4);
    expect(run.lastActivityAt).toBe(1_250);
  });

  it('settles partial runs deterministically', () => {
    const registry = new RunRegistry();
    const run = registry.create('review', 'foreground', [child('completed'), child('failed')]);
    registry.settle(run);
    expect(run.status).toBe('partial');
    expect(run.completedAt).toBeTypeOf('number');
  });
});

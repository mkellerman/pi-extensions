import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grantCapabilities } from '../src/capabilities.ts';
import { applySharedBudgetExhaustion, compactRunEvents, RunRegistry } from '../src/lifecycle.ts';
import { RUN_EVENT_LIMITS, runEvent, type RunEvent } from '../src/run-events.ts';

const child = (status: 'queued' | 'running' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled', id: string = status) => ({
  childId: id,
  taskId: `task-${id}`,
  label: id,
  status,
  grant: grantCapabilities(undefined),
});

describe('provenance lifecycle persistence', () => {
  it('persists bounded append-only run events atomically with old-snapshot compatibility', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-provenance-'));
    const registry = new RunRegistry(dir);
    const run = registry.create('timeline', 'foreground', [child('completed', 'c1')]);

    for (let i = 0; i < RUN_EVENT_LIMITS.events + 20; i++) {
      registry.appendEvent(run, { at: run.createdAt + i + 1, type: `runtime.tick.${i}`, actor: 'runtime', message: `tick ${i}` });
    }

    const file = join(dir, `${run.runId}.json`);
    expect(readdirSync(dir).filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
    const persisted = JSON.parse(readFileSync(file, 'utf8')) as { runEvents?: RunEvent[] };
    expect(persisted.runEvents).toHaveLength(RUN_EVENT_LIMITS.events);
    expect(persisted.runEvents?.[0]?.sequence).toBe(0);
    expect(persisted.runEvents?.at(-1)?.sequence).toBe(RUN_EVENT_LIMITS.events - 1);

    delete persisted.runEvents;
    writeFileSync(file, JSON.stringify(persisted));
    expect(new RunRegistry(dir).resolve(run.runId).runEvents).toBeUndefined();
  });

  it('recovers abandoned running snapshots with one meaningful runtime recovery event', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-recovery-'));
    const registry = new RunRegistry(dir);
    const abandoned = registry.create('abandoned', 'background', [child('running', 'active'), child('completed', 'done')]);
    abandoned.hostPid = 999_999_999;
    registry.touch(abandoned);

    const loaded = new RunRegistry(dir).resolve(abandoned.runId);
    expect(loaded.status).toBe('failed');
    expect(loaded.children.find((row) => row.childId === 'active')?.status).toBe('failed');
    const recoveryEvents = loaded.runEvents?.filter((event) => event.type === 'run.recovered') ?? [];
    expect(recoveryEvents).toHaveLength(1);
    expect(recoveryEvents[0]).toMatchObject({ actor: 'runtime', reasonCode: 'delegate.handoff.failed', reasonKnown: true });
    expect(recoveryEvents[0]?.data).toMatchObject({ affectedChildren: ['active'] });

    const reloaded = new RunRegistry(dir).resolve(abandoned.runId);
    expect(reloaded.runEvents?.filter((event) => event.type === 'run.recovered')).toHaveLength(1);
  });

  it('does not append recovery events when restart reconciliation has no active child to change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-no-recovery-'));
    const registry = new RunRegistry(dir);
    const inconsistent = registry.create('already-terminal', 'background', [child('completed', 'done')]);
    inconsistent.status = 'running';
    inconsistent.hostPid = 999_999_999;
    registry.touch(inconsistent);

    const loaded = new RunRegistry(dir).resolve(inconsistent.runId);
    expect(loaded.status).toBe('running');
    expect(loaded.runEvents?.some((event) => event.type === 'run.recovered')).toBe(false);
  });

  it('compacts routine events before terminal and policy-significant events', () => {
    const events: RunEvent[] = [];
    events.push(runEvent({ sequence: 0, at: 0, type: 'admission.accepted', actor: 'parent', reasonCode: 'delegate.capability.tokens_narrowed' }));
    events.push(runEvent({ sequence: 1, at: 1, type: 'runtime.noise', actor: 'runtime' }));
    for (let i = 2; i < RUN_EVENT_LIMITS.events + 12; i++) {
      events.push(runEvent({ sequence: i, at: i, type: `runtime.noise.${i}`, actor: 'runtime' }));
    }
    events.push(runEvent({ sequence: RUN_EVENT_LIMITS.events + 12, at: RUN_EVENT_LIMITS.events + 12, type: 'child.settled', actor: 'child', childId: 'terminal' }));

    const compacted = compactRunEvents(events);
    expect(compacted).toHaveLength(RUN_EVENT_LIMITS.events);
    expect(compacted.some((event) => event.type === 'admission.accepted')).toBe(true);
    expect(compacted.some((event) => event.type === 'child.settled' && event.childId === 'terminal')).toBe(true);
    expect(compacted.some((event) => event.type === 'runtime.noise')).toBe(false);
    expect(compacted.map((event) => event.sequence)).toEqual(compacted.map((_, index) => index));
  });

  it('records policy-significant shared-budget exhaustion events', () => {
    const registry = new RunRegistry();
    const run = registry.create('budget', 'foreground', [child('running', 'active'), child('queued', 'queued')], undefined, { maxTotalTokens: 1 });
    const changed = applySharedBudgetExhaustion(run, 'Shared token budget exhausted.');

    expect(changed).toBe(2);
    expect(run.runEvents?.at(-1)).toMatchObject({ type: 'budget.exhausted', reasonCode: 'delegate.budget.shared_exhausted' });
    expect(run.runEvents?.at(-1)?.data).toMatchObject({ affectedChildren: ['active', 'queued'] });
  });
});

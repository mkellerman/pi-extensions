import { describe, expect, it } from 'vitest';
import { buildDelegateStateSnapshot, createDelegateFooterCoordinator, DELEGATE_STATE_EVENT, DELEGATE_STATE_REQUEST_EVENT, DELEGATE_STATE_SCHEMA_VERSION, type DelegateStateSnapshot } from '../src/footer.ts';
import { filterRunsForOwner, isRunVisibleToOwner } from '../src/ownership.ts';
import type { DelegateRunSnapshot } from '../src/types.ts';

class MockFooterEventBus {
  readonly emitted: Array<{ event: string; snapshot: DelegateStateSnapshot }> = [];
  private readonly handlers = new Map<string, Array<(value: unknown) => void>>();

  emit(event: typeof DELEGATE_STATE_EVENT, snapshot: DelegateStateSnapshot): void {
    this.emitted.push({ event, snapshot });
  }

  on(event: typeof DELEGATE_STATE_REQUEST_EVENT, handler: (value: unknown) => void): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  request(value: unknown): void {
    for (const handler of this.handlers.get(DELEGATE_STATE_REQUEST_EVENT) ?? []) handler(value);
  }
}

function run(overrides: Partial<DelegateRunSnapshot> = {}): DelegateRunSnapshot {
  return {
    runId: 'run-1', intent: 'PROMPT_SECRET private prompt', execution: 'background', status: 'running', createdAt: 1,
    ownerSession: '/session/a',
    children: [{
      childId: 'c', taskId: 't', label: 'LABEL_SECRET private label', status: 'running',
      grant: { mutation: 'none', tools: ['read'], worktree: false, timeoutMs: 1, maxTokens: 1, maxCostUsd: 1, refusedTools: [] },
      evidence: {
        schemaVersion: 'delegate.evidence.v1', status: 'complete', summary: 'EVIDENCE_SECRET summary',
        claims: [{ claim: 'CLAIM_SECRET', confidence: 0.9, citations: ['CITATION_SECRET'] }],
        artifacts: [{ kind: 'file', path: 'ARTIFACT_SECRET', description: 'DESCRIPTION_SECRET' }],
        commands: ['COMMAND_SECRET'], unresolved: ['UNRESOLVED_SECRET'],
      },
      error: 'OUTPUT_SECRET child output',
      diagnostics: { turns: 1, toolCalls: 1, inspectedPathsOutsideExplicitPaths: ['PATH_SECRET'], duplicateExactToolCalls: [{ tool: 'TOOL_SECRET', count: 2, cacheHits: 1 }], cacheHits: 1 },
    }],
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 1, totalTokens: 17, cost: 0.2 },
    budget: { tokenPercent: 12, costPercent: 4 }, lastActivityAt: 99,
    ...overrides,
  };
}

describe('footer integration snapshot', () => {
  it('is session-scoped, aggregated, versioned, and prompt-free', () => {
    const snapshot = buildDelegateStateSnapshot('/session/a', [run(), run({ runId: 'other', ownerSession: '/session/b' })]);
    expect(snapshot.schemaVersion).toBe(DELEGATE_STATE_SCHEMA_VERSION);
    expect(snapshot.activeRuns).toBe(1);
    expect(snapshot.runningChildren).toBe(1);
    expect(snapshot.usage).toMatchObject({ totalTokens: 17, cacheReadTokens: 4, costUsd: 0.2 });
    expect(snapshot.runs).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain('PROMPT_SECRET');
    expect(JSON.stringify(snapshot)).not.toContain('LABEL_SECRET');
  });

  it('replies to state requests for the active owner session', () => {
    const runs = [run()];
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => runs);
    coordinator.setActiveOwnerSession('/session/a');
    let reply: DelegateStateSnapshot | undefined;

    bus.request({ ownerSession: '/session/a', reply: (snapshot: DelegateStateSnapshot) => { reply = snapshot; } });

    expect(reply?.ownerSession).toBe('/session/a');
    expect(reply?.runs.map((item) => item.runId)).toEqual(['run-1']);
  });

  it('fails closed for wrong-session requests and missing owner publishes', () => {
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => [run()]);
    coordinator.setActiveOwnerSession('/session/a');
    let replies = 0;

    bus.request({ ownerSession: '/session/b', reply: () => { replies += 1; } });
    coordinator.publish(undefined, true);

    expect(replies).toBe(0);
    expect(bus.emitted).toHaveLength(0);
  });

  it('emits updates when the public footer state changes', () => {
    const runs = [run()];
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => runs);

    coordinator.publish('/session/a');
    runs[0]!.usage = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
    coordinator.publish('/session/a');

    expect(bus.emitted).toHaveLength(2);
    expect(bus.emitted[0]!.event).toBe(DELEGATE_STATE_EVENT);
    expect(bus.emitted[1]!.snapshot.usage.totalTokens).toBe(20);
  });

  it('deduplicates identical fingerprints unless forced', () => {
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => [run()]);

    coordinator.publish('/session/a');
    coordinator.publish('/session/a');
    coordinator.publish('/session/a', true);

    expect(bus.emitted).toHaveLength(2);
  });

  it('emits the final settlement update', () => {
    const runs = [run()];
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => runs);

    coordinator.publish('/session/a');
    runs[0]!.status = 'completed';
    runs[0]!.completedAt = 200;
    runs[0]!.children[0]!.status = 'completed';
    coordinator.publish('/session/a');

    expect(bus.emitted).toHaveLength(2);
    expect(bus.emitted[1]!.snapshot.activeRuns).toBe(0);
    expect(bus.emitted[1]!.snapshot.settledChildren).toBe(1);
    expect(bus.emitted[1]!.snapshot.runs[0]).toMatchObject({ status: 'completed', settledChildren: 1 });
  });

  it('does not leak prompt, evidence, command, label, output, or diagnostics content', () => {
    const snapshot = buildDelegateStateSnapshot('/session/a', [run()]);
    const serialized = JSON.stringify(snapshot);

    for (const secret of ['PROMPT_SECRET', 'LABEL_SECRET', 'EVIDENCE_SECRET', 'CLAIM_SECRET', 'CITATION_SECRET', 'ARTIFACT_SECRET', 'DESCRIPTION_SECRET', 'COMMAND_SECRET', 'UNRESOLVED_SECRET', 'OUTPUT_SECRET', 'PATH_SECRET', 'TOOL_SECRET']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('isolates multiple owners for publish, request, and dedupe state', () => {
    const runs = [
      run({ runId: 'run-a', ownerSession: '/session/a', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }),
      run({ runId: 'run-b', ownerSession: '/session/b', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }),
    ];
    const bus = new MockFooterEventBus();
    const coordinator = createDelegateFooterCoordinator(bus, () => runs);

    coordinator.publish('/session/a');
    coordinator.publish('/session/b');
    coordinator.publish('/session/a');
    coordinator.setActiveOwnerSession('/session/b');
    let reply: DelegateStateSnapshot | undefined;
    bus.request({ ownerSession: '/session/b', reply: (snapshot: DelegateStateSnapshot) => { reply = snapshot; } });

    expect(bus.emitted).toHaveLength(2);
    expect(bus.emitted[0]!.snapshot.runs.map((item) => item.runId)).toEqual(['run-a']);
    expect(bus.emitted[1]!.snapshot.runs.map((item) => item.runId)).toEqual(['run-b']);
    expect(reply?.usage.totalTokens).toBe(7);
    expect(reply?.runs.map((item) => item.runId)).toEqual(['run-b']);
  });
});

describe('browser owner filtering', () => {
  it('fails closed when the current session is missing', () => {
    expect(isRunVisibleToOwner(run(), undefined)).toBe(false);
  });

  it('keeps legacy ownerless runs visible while hiding other sessions', () => {
    const legacy = run({ runId: 'legacy', ownerSession: undefined });
    const own = run({ runId: 'own', ownerSession: '/session/a' });
    const other = run({ runId: 'other', ownerSession: '/session/b' });
    expect(filterRunsForOwner([legacy, own, other], '/session/a').map((item) => item.runId)).toEqual(['legacy', 'own']);
    expect(filterRunsForOwner([legacy, own], '/session/a', { includeLegacy: false }).map((item) => item.runId)).toEqual(['own']);
  });
});

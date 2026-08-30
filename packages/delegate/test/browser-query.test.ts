import { describe, expect, it } from 'vitest';
import { admissionReceipt } from '../src/admission-receipt.ts';
import { filterRunsForBrowser, queryRunsForBrowser, classifyRunBudgetCause, classifyRunFailure } from '../src/browser-query.ts';
import { grantCapabilities } from '../src/capabilities.ts';
import { runEvent } from '../src/run-events.ts';
import type { ChildSnapshot, DelegateRunSnapshot } from '../src/types.ts';

const child = (overrides: Partial<ChildSnapshot> = {}): ChildSnapshot => ({
  childId: overrides.childId ?? 'child-1',
  taskId: overrides.taskId ?? 'task-1',
  label: overrides.label ?? 'task',
  status: overrides.status ?? 'completed',
  grant: overrides.grant ?? grantCapabilities(undefined),
  ...overrides,
});

const run = (overrides: Partial<DelegateRunSnapshot> = {}): DelegateRunSnapshot => ({
  runId: overrides.runId ?? Math.random().toString(36).slice(2),
  intent: overrides.intent ?? 'intent',
  execution: overrides.execution ?? 'background',
  status: overrides.status ?? 'completed',
  createdAt: overrides.createdAt ?? 1,
  children: overrides.children ?? [child()],
  ...overrides,
});

describe('browser query filters', () => {
  it('filters by status, failure class, and budget cause without side effects', () => {
    const completed = run({ runId: 'ok' });
    const timeout = run({
      runId: 'timeout',
      status: 'failed',
      runEvents: [runEvent({ type: 'child.settled', reasonCode: 'delegate.timeout.exceeded', at: 2 })],
    });
    const budget = run({
      runId: 'budget',
      status: 'partial',
      budget: { exhausted: true, reason: 'Shared token budget exhausted: aggregate provider-total tokens 10 reached maxTotalTokens 10.' },
      runEvents: [runEvent({ type: 'budget.threshold', reasonCode: 'delegate.budget.shared_exhausted', at: 3, message: 'Shared token budget exhausted' })],
    });

    expect(filterRunsForBrowser([completed, timeout, budget], { status: 'partial' }).map((item) => item.runId)).toEqual(['budget']);
    expect(filterRunsForBrowser([completed, timeout, budget], { failureClass: 'timeout' }).map((item) => item.runId)).toEqual(['timeout']);
    expect(filterRunsForBrowser([completed, timeout, budget], { budgetCause: 'shared-token' }).map((item) => item.runId)).toEqual(['budget']);
    expect(classifyRunFailure(completed)).toBe('none');
    expect(classifyRunBudgetCause(completed)).toBe('none');
  });

  it('applies owner subset filters only after fail-closed upstream ownership filtering', () => {
    const visible = run({ runId: 'visible', ownerSession: 'session-a' });
    const hidden = run({ runId: 'hidden', ownerSession: 'session-b' });
    const legacy = run({ runId: 'legacy' });

    expect(queryRunsForBrowser([visible, hidden, legacy], 'session-a').map((item) => item.runId)).toEqual(['visible', 'legacy']);
    expect(queryRunsForBrowser([visible, hidden, legacy], 'session-a', { owner: 'session-b' })).toEqual([]);
    expect(queryRunsForBrowser([visible, hidden, legacy], undefined, { owner: 'session-b' })).toEqual([]);
    expect(queryRunsForBrowser([visible, hidden, legacy], 'session-a', { owner: '' }).map((item) => item.runId)).toEqual(['legacy']);
  });

  it('classifies known, unknown, and corrupt failure signals explicitly', () => {
    const admission = run({
      status: 'blocked',
      children: [child({ admissionReceipt: admissionReceipt({ receiptId: 'r', decision: 'refused', reasonCode: 'delegate.admission.task_empty' }) })],
    });
    const future = run({ status: 'failed', runEvents: [runEvent({ type: 'child.settled', reasonCode: 'delegate.future.failure', at: 4 })] });
    const corrupt = run({ status: 'failed', runEvents: [{ nope: true } as never] });

    expect(classifyRunFailure(admission)).toBe('admission');
    expect(classifyRunFailure(future)).toBe('unknown');
    expect(classifyRunFailure(corrupt)).toBe('unknown');
  });
});

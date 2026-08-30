import { describe, expect, it } from 'vitest';
import type { CapabilityGrant, ChildSnapshot, EvidencePacket } from '../src/types.ts';
import {
  abortLineage,
  affectedChildren,
  childCostBudgetCause,
  childTimeoutCause,
  childTokenBudgetCause,
  callerCancellationCause,
  infrastructureFailureCause,
  partialEvidenceForSettlement,
  settlementCauseFromFailure,
  sharedBudgetCauseFromUsage,
  sharedCostBudgetCause,
  sharedTokenBudgetCause,
  validPartialEvidence,
} from '../src/settlement.ts';

const grant: CapabilityGrant = {
  mutation: 'none',
  tools: undefined,
  worktree: false,
  timeoutMs: 1_000,
  maxTokens: 100,
  maxCostUsd: 1,
  refusedTools: [],
};

function evidence(status: EvidencePacket['status'], summary: string): EvidencePacket {
  return {
    schemaVersion: 'delegate.evidence.v1',
    status,
    summary,
    claims: [{ claim: `claim ${summary}`, confidence: 0.9, citations: ['test:fixture'] }],
    artifacts: [],
    commands: [],
    unresolved: status === 'complete' ? [] : [`unresolved ${summary}`],
  };
}

function child(status: ChildSnapshot['status'], id: string, packet?: EvidencePacket): ChildSnapshot {
  return {
    childId: id,
    taskId: `task-${id}`,
    label: `label-${id}`,
    status,
    grant,
    ...(packet ? { evidence: packet } : {}),
  };
}

describe('settlement causes', () => {
  it('distinguishes child timeout, token exhaustion, and cost exhaustion', () => {
    expect(childTimeoutCause('Timed out after 10ms')).toMatchObject({ scope: 'child', kind: 'timeout', reasonCode: 'delegate.timeout.exceeded', disposition: 'partial' });
    expect(childTokenBudgetCause('Token budget exhausted')).toMatchObject({ scope: 'child', kind: 'tokens', reasonCode: 'delegate.budget.child_exhausted', disposition: 'partial' });
    expect(childCostBudgetCause('Cost budget exhausted')).toMatchObject({ scope: 'child', kind: 'cost', reasonCode: 'delegate.budget.child_exhausted', disposition: 'partial' });
  });

  it('distinguishes shared token and cost exhaustion from usage', () => {
    expect(sharedBudgetCauseFromUsage({ usage: { inputTokens: 6, outputTokens: 5, totalTokens: 11 }, maxTotalTokens: 10 })).toMatchObject({ scope: 'shared', kind: 'tokens' });
    expect(sharedBudgetCauseFromUsage({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 1.25 }, maxTotalCostUsd: 1 })).toMatchObject({ scope: 'shared', kind: 'cost' });
    expect(sharedTokenBudgetCause()).toMatchObject({ reasonCode: 'delegate.budget.shared_exhausted', disposition: 'partial' });
    expect(sharedCostBudgetCause()).toMatchObject({ reasonCode: 'delegate.budget.shared_exhausted', disposition: 'partial' });
  });

  it('distinguishes caller cancellation and infrastructure, handoff, and evidence failures', () => {
    expect(callerCancellationCause('Aborted by caller')).toMatchObject({ scope: 'caller', kind: 'cancellation', reasonCode: 'delegate.cancellation.requested', disposition: 'cancelled' });
    expect(infrastructureFailureCause('host crashed')).toMatchObject({ scope: 'infrastructure', kind: 'infrastructure', reasonCode: 'delegate.handoff.failed', disposition: 'failed' });
    expect(infrastructureFailureCause('handoff capture crashed', 'handoff')).toMatchObject({ scope: 'infrastructure', kind: 'handoff', reasonCode: 'delegate.handoff.failed', disposition: 'failed' });
    expect(infrastructureFailureCause('schema invalid', 'evidence')).toMatchObject({ scope: 'infrastructure', kind: 'evidence', reasonCode: 'delegate.evidence.validation_failed', disposition: 'failed' });
  });

  it('classifies runtime failure shapes without mutating runtime behavior', () => {
    expect(settlementCauseFromFailure({ kind: 'empty', error: 'Timed out after 20ms' })).toMatchObject({ scope: 'child', kind: 'timeout' });
    expect(settlementCauseFromFailure({ kind: 'empty', error: 'Token budget exhausted: 100' })).toMatchObject({ scope: 'child', kind: 'tokens' });
    expect(settlementCauseFromFailure({ kind: 'empty', error: 'Cost budget exhausted: 1' })).toMatchObject({ scope: 'child', kind: 'cost' });
    expect(settlementCauseFromFailure({ kind: 'aborted', error: 'Aborted by caller' })).toMatchObject({ scope: 'caller', kind: 'cancellation' });
    expect(settlementCauseFromFailure({ kind: 'handoff_failed', error: 'Timed out after 20ms; handoff capture crashed' })).toMatchObject({ scope: 'infrastructure', kind: 'handoff' });
    expect(settlementCauseFromFailure({ kind: 'schema_invalid', error: 'schema invalid' })).toMatchObject({ scope: 'infrastructure', kind: 'evidence' });
  });
});

describe('abort lineage and bounded partial evidence', () => {
  it('identifies active and queued children stopped by an aggregate budget abort', () => {
    const children = [
      child('running', 'running'),
      child('queued', 'queued'),
      child('completed', 'done', evidence('complete', 'done')),
    ];

    expect(affectedChildren(children)).toEqual([
      { childId: 'running', taskId: 'task-running', label: 'label-running', priorStatus: 'running', action: 'aborted' },
      { childId: 'queued', taskId: 'task-queued', label: 'label-queued', priorStatus: 'queued', action: 'not-started' },
    ]);
  });

  it('preserves valid partial evidence descriptions separately from stopped children', () => {
    const children = [
      child('running', 'running', evidence('partial', 'salvaged')),
      child('completed', 'done', evidence('complete', 'done')),
      child('failed', 'no-evidence'),
    ];

    expect(validPartialEvidence(children)).toEqual([
      { childId: 'running', taskId: 'task-running', label: 'label-running', status: 'running', evidenceStatus: 'partial', summary: 'salvaged' },
      { childId: 'done', taskId: 'task-done', label: 'label-done', status: 'completed', evidenceStatus: 'complete', summary: 'done' },
    ]);
  });

  it('produces bounded partial evidence summarizing affected children and valid evidence', () => {
    const children = [
      child('running', 'active', evidence('partial', 'salvaged active evidence')),
      child('queued', 'queued'),
      child('completed', 'complete', evidence('complete', 'settled complete evidence')),
    ];
    const lineage = abortLineage(children, sharedTokenBudgetCause('Shared token budget exhausted: aggregate tokens 101 reached maxTotalTokens 100.'));

    expect(lineage.cause).toMatchObject({ scope: 'shared', kind: 'tokens' });
    expect(lineage.affectedChildren.map((item) => item.childId)).toEqual(['active', 'queued']);
    expect(lineage.validPartialEvidence.map((item) => item.childId)).toEqual(['active', 'complete']);
    expect(lineage.partialEvidence).toMatchObject({
      schemaVersion: 'delegate.evidence.v1',
      status: 'partial',
      summary: 'Shared token budget exhausted: aggregate tokens 101 reached maxTotalTokens 100.',
    });
    expect(lineage.partialEvidence.claims[0]?.claim).toContain('delegate.budget.shared_exhausted: shared/tokens settled as partial');
    expect(lineage.partialEvidence.unresolved[0]).toContain('Stopped 2 child(ren): active (running→aborted), queued (queued→not-started).');
    expect(lineage.partialEvidence.unresolved[1]).toContain('Valid partial evidence remains from 2 child(ren): active (partial), complete (complete).');
  });

  it('normalizes child-controlled lineage text within evidence bounds', () => {
    const manyAffected = Array.from({ length: 80 }, (_, index) => ({
      childId: `child-${index}\u001b[31m`,
      taskId: `task-${index}`,
      label: `label-${index}`,
      priorStatus: 'running' as const,
      action: 'aborted' as const,
    }));
    const packet = partialEvidenceForSettlement(sharedCostBudgetCause('Shared cost budget exhausted'), manyAffected, []);

    expect(packet.status).toBe('partial');
    expect(JSON.stringify(packet)).not.toContain('\u001b');
    expect(packet.unresolved.length).toBeLessThanOrEqual(32);
    expect(packet.unresolved.join('').length).toBeLessThanOrEqual(2_000);
  });
});

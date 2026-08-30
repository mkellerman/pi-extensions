import { normalizeEvidence } from './evidence.js';
import type { ChildSnapshot, EvidencePacket, UsageSnapshot } from './types.js';
import type { RuntimeReasonCode } from './reason-codes.js';

export type SettlementScope = 'child' | 'shared' | 'caller' | 'infrastructure';
export type SettlementDisposition = 'partial' | 'cancelled' | 'failed';
export type ChildBudgetDimension = 'timeout' | 'tokens' | 'cost';
export type SharedBudgetDimension = 'tokens' | 'cost';
export type InfrastructureFailureKind = 'infrastructure' | 'handoff' | 'evidence';

export type SettlementCause =
  | {
      readonly scope: 'child';
      readonly kind: ChildBudgetDimension;
      readonly reasonCode: Extract<RuntimeReasonCode, 'delegate.timeout.exceeded' | 'delegate.budget.child_exhausted'>;
      readonly disposition: 'partial';
      readonly message: string;
    }
  | {
      readonly scope: 'shared';
      readonly kind: SharedBudgetDimension;
      readonly reasonCode: Extract<RuntimeReasonCode, 'delegate.budget.shared_exhausted'>;
      readonly disposition: 'partial';
      readonly message: string;
    }
  | {
      readonly scope: 'caller';
      readonly kind: 'cancellation';
      readonly reasonCode: Extract<RuntimeReasonCode, 'delegate.cancellation.requested'>;
      readonly disposition: 'cancelled';
      readonly message: string;
    }
  | {
      readonly scope: 'infrastructure';
      readonly kind: InfrastructureFailureKind;
      readonly reasonCode: Extract<RuntimeReasonCode, 'delegate.handoff.failed' | 'delegate.evidence.validation_failed'>;
      readonly disposition: 'failed';
      readonly message: string;
    };

export interface SettlementFailureInput {
  readonly ok?: boolean;
  readonly kind?: string;
  readonly error?: string;
  readonly text?: string;
}

export interface SharedBudgetCauseInput {
  readonly usage?: UsageSnapshot;
  readonly maxTotalTokens?: number;
  readonly maxTotalCostUsd?: number;
  readonly reason?: string;
  /** Optional pre-accounted token total when callers do not use UsageSnapshot.totalTokens. */
  readonly accountedTokens?: number;
}

export interface AffectedChildInfo {
  readonly childId: string;
  readonly taskId: string;
  readonly label: string;
  readonly priorStatus: Extract<ChildSnapshot['status'], 'queued' | 'running'>;
  readonly action: 'not-started' | 'aborted';
}

export interface ValidPartialEvidenceInfo {
  readonly childId: string;
  readonly taskId: string;
  readonly label: string;
  readonly status: ChildSnapshot['status'];
  readonly evidenceStatus: EvidencePacket['status'];
  readonly summary: string;
}

export interface AbortLineage {
  readonly cause: SettlementCause;
  readonly affectedChildren: AffectedChildInfo[];
  readonly validPartialEvidence: ValidPartialEvidenceInfo[];
  readonly partialEvidence: EvidencePacket;
}

function cleanMessage(message: string | undefined, fallback: string): string {
  const value = typeof message === 'string' && message.trim() ? message : fallback;
  return normalizeEvidence(undefined, value).summary || fallback;
}

export function childTimeoutCause(message = 'Child timed out before completing all expected evidence.'): SettlementCause {
  return {
    scope: 'child',
    kind: 'timeout',
    reasonCode: 'delegate.timeout.exceeded',
    disposition: 'partial',
    message: cleanMessage(message, 'Child timed out before completing all expected evidence.'),
  };
}

export function childTokenBudgetCause(message = 'Child token budget was exhausted before completing all expected evidence.'): SettlementCause {
  return {
    scope: 'child',
    kind: 'tokens',
    reasonCode: 'delegate.budget.child_exhausted',
    disposition: 'partial',
    message: cleanMessage(message, 'Child token budget was exhausted before completing all expected evidence.'),
  };
}

export function childCostBudgetCause(message = 'Child cost budget was exhausted before completing all expected evidence.'): SettlementCause {
  return {
    scope: 'child',
    kind: 'cost',
    reasonCode: 'delegate.budget.child_exhausted',
    disposition: 'partial',
    message: cleanMessage(message, 'Child cost budget was exhausted before completing all expected evidence.'),
  };
}

export function sharedTokenBudgetCause(message = 'Shared fan-out token budget was exhausted.'): SettlementCause {
  return {
    scope: 'shared',
    kind: 'tokens',
    reasonCode: 'delegate.budget.shared_exhausted',
    disposition: 'partial',
    message: cleanMessage(message, 'Shared fan-out token budget was exhausted.'),
  };
}

export function sharedCostBudgetCause(message = 'Shared fan-out cost budget was exhausted.'): SettlementCause {
  return {
    scope: 'shared',
    kind: 'cost',
    reasonCode: 'delegate.budget.shared_exhausted',
    disposition: 'partial',
    message: cleanMessage(message, 'Shared fan-out cost budget was exhausted.'),
  };
}

export function callerCancellationCause(message = 'Caller cancelled the delegation before all children settled.'): SettlementCause {
  return {
    scope: 'caller',
    kind: 'cancellation',
    reasonCode: 'delegate.cancellation.requested',
    disposition: 'cancelled',
    message: cleanMessage(message, 'Caller cancelled the delegation before all children settled.'),
  };
}

export function infrastructureFailureCause(message = 'Delegation infrastructure failed before the child settled.', kind: InfrastructureFailureKind = 'infrastructure'): SettlementCause {
  return {
    scope: 'infrastructure',
    kind,
    reasonCode: kind === 'evidence' ? 'delegate.evidence.validation_failed' : 'delegate.handoff.failed',
    disposition: 'failed',
    message: cleanMessage(message, 'Delegation infrastructure failed before the child settled.'),
  };
}

export function settlementCauseFromFailure(input: SettlementFailureInput): SettlementCause {
  const message = input.error || input.text;
  if (input.kind === 'handoff_failed' || /handoff/i.test(message ?? '')) return infrastructureFailureCause(message, 'handoff');
  if (input.kind === 'schema_invalid' || /schema|evidence/i.test(message ?? '')) return infrastructureFailureCause(message, 'evidence');
  if (/^Timed out\b/i.test(message ?? '')) return childTimeoutCause(message);
  if (/^Token budget\b/i.test(message ?? '')) return childTokenBudgetCause(message);
  if (/^Cost budget\b/i.test(message ?? '')) return childCostBudgetCause(message);
  if (input.kind === 'aborted' || /aborted by caller|cancelled by caller|caller cancelled|cancellation requested/i.test(message ?? '')) return callerCancellationCause(message);
  return infrastructureFailureCause(message);
}

export function sharedBudgetCauseFromUsage(input: SharedBudgetCauseInput): SettlementCause | undefined {
  const tokens = input.accountedTokens ?? input.usage?.totalTokens;
  if (input.maxTotalTokens !== undefined && tokens !== undefined && tokens >= input.maxTotalTokens) {
    return sharedTokenBudgetCause(input.reason ?? `Shared token budget exhausted: aggregate tokens ${tokens} reached maxTotalTokens ${input.maxTotalTokens}.`);
  }
  if (input.maxTotalCostUsd !== undefined && typeof input.usage?.cost === 'number' && input.usage.cost >= input.maxTotalCostUsd) {
    return sharedCostBudgetCause(input.reason ?? `Shared cost budget exhausted: aggregate cost $${input.usage.cost.toFixed(6)} reached maxTotalCostUsd $${input.maxTotalCostUsd}.`);
  }
  return undefined;
}

export function affectedChildren(children: readonly ChildSnapshot[]): AffectedChildInfo[] {
  return children.flatMap((child) => {
    if (child.status !== 'queued' && child.status !== 'running') return [];
    return [{
      childId: child.childId,
      taskId: child.taskId,
      label: child.label,
      priorStatus: child.status,
      action: child.status === 'queued' ? 'not-started' : 'aborted',
    } satisfies AffectedChildInfo];
  });
}

export function validPartialEvidence(children: readonly ChildSnapshot[]): ValidPartialEvidenceInfo[] {
  return children.flatMap((child) => {
    if (!child.evidence) return [];
    return [{
      childId: child.childId,
      taskId: child.taskId,
      label: child.label,
      status: child.status,
      evidenceStatus: child.evidence.status,
      summary: child.evidence.summary,
    } satisfies ValidPartialEvidenceInfo];
  });
}

export function partialEvidenceForSettlement(cause: SettlementCause, affected: readonly AffectedChildInfo[] = [], validEvidence: readonly ValidPartialEvidenceInfo[] = []): EvidencePacket {
  const affectedLine = affected.length === 0
    ? 'No active or queued children were stopped.'
    : `Stopped ${affected.length} child(ren): ${affected.map((child) => `${child.childId} (${child.priorStatus}→${child.action})`).join(', ')}.`;
  const validLine = validEvidence.length === 0
    ? 'No child evidence had settled before this boundary.'
    : `Valid partial evidence remains from ${validEvidence.length} child(ren): ${validEvidence.map((child) => `${child.childId} (${child.evidenceStatus})`).join(', ')}.`;

  return normalizeEvidence({
    status: 'partial',
    summary: cause.message,
    claims: [{
      claim: `${cause.reasonCode}: ${cause.scope}/${cause.kind} settled as ${cause.disposition}.`,
      confidence: 1,
      citations: ['settlement:bounded-partial-evidence'],
    }],
    artifacts: [],
    commands: [],
    unresolved: [affectedLine, validLine],
  }, cause.message);
}

export function abortLineage(children: readonly ChildSnapshot[], cause: SettlementCause): AbortLineage {
  const affected = affectedChildren(children);
  const valid = validPartialEvidence(children);
  return {
    cause,
    affectedChildren: affected,
    validPartialEvidence: valid,
    partialEvidence: partialEvidenceForSettlement(cause, affected, valid),
  };
}

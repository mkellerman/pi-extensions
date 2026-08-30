export const REASON_CODE_VERSION = 'delegate.reason-code.v1' as const;

export const ADMISSION_REFUSAL_REASON_CODES = [
  'delegate.admission.intent_required',
  'delegate.admission.tasks_required',
  'delegate.admission.too_many_tasks',
  'delegate.admission.task_empty',
  'delegate.admission.duplicate_task_id',
  'delegate.admission.shared_mutation_requires_foreground_singleton',
] as const;

export const CAPABILITY_NARROWING_REASON_CODES = [
  'delegate.capability.mutation_narrowed',
  'delegate.capability.tools_narrowed',
  'delegate.capability.timeout_narrowed',
  'delegate.capability.tokens_narrowed',
  'delegate.capability.cost_narrowed',
  'delegate.capability.paths_narrowed',
] as const;

export const RUNTIME_REASON_CODES = [
  'delegate.ownership.refused',
  'delegate.cancellation.requested',
  'delegate.timeout.exceeded',
  'delegate.budget.child_exhausted',
  'delegate.budget.shared_exhausted',
  'delegate.evidence.validation_failed',
  'delegate.handoff.failed',
] as const;

export const KNOWN_REASON_CODES = [
  ...ADMISSION_REFUSAL_REASON_CODES,
  ...CAPABILITY_NARROWING_REASON_CODES,
  ...RUNTIME_REASON_CODES,
] as const;

export type AdmissionRefusalReasonCode = typeof ADMISSION_REFUSAL_REASON_CODES[number];
export type CapabilityNarrowingReasonCode = typeof CAPABILITY_NARROWING_REASON_CODES[number];
export type RuntimeReasonCode = typeof RUNTIME_REASON_CODES[number];
export type KnownReasonCode = typeof KNOWN_REASON_CODES[number];
export type ReasonCode = KnownReasonCode | (string & {});

const KNOWN_REASON_CODE_SET = new Set<string>(KNOWN_REASON_CODES);
const REASON_CODE_PATTERN = /^delegate\.[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const MAX_REASON_CODE_CHARS = 120;

export interface NormalizedReasonCode {
  readonly value: ReasonCode;
  /** True only for reason codes defined by this package version. */
  readonly known: boolean;
  /** Safe display string for known and unknown future reason codes. */
  readonly display: string;
}

export function isKnownReasonCode(value: unknown): value is KnownReasonCode {
  return typeof value === 'string' && KNOWN_REASON_CODE_SET.has(value);
}

export function normalizeReasonCode(value: unknown, fallback: KnownReasonCode): NormalizedReasonCode {
  const candidate = typeof value === 'string' ? value.trim() : '';
  const safe = candidate.length > 0 && candidate.length <= MAX_REASON_CODE_CHARS && REASON_CODE_PATTERN.test(candidate)
    ? candidate
    : fallback;
  return {
    value: safe as ReasonCode,
    known: isKnownReasonCode(safe),
    display: safe,
  };
}

export function displayReasonCode(value: unknown, fallback: KnownReasonCode = 'delegate.handoff.failed'): string {
  return normalizeReasonCode(value, fallback).display;
}

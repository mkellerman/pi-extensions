import type { CapabilityGrant, ExecutionMode } from './types.js';
import { displayReasonCode, isKnownReasonCode, normalizeReasonCode, type KnownReasonCode, type ReasonCode } from './reason-codes.js';
import { sanitizeTerminalString } from './sanitize.js';

export const ADMISSION_RECEIPT_SCHEMA_VERSION = 'delegate.admission-receipt.v1' as const;
export const ADMISSION_CHANGE_SCHEMA_VERSION = 'delegate.admission-change.v1' as const;

export const ADMISSION_RECEIPT_LIMITS = {
  idChars: 96,
  taskIdChars: 64,
  fieldChars: 80,
  messageChars: 500,
  changes: 64,
} as const;

export type AdmissionDecision = 'accepted' | 'refused';

export interface AdmissionChange {
  readonly schemaVersion: typeof ADMISSION_CHANGE_SCHEMA_VERSION;
  readonly field: string;
  readonly reasonCode: ReasonCode;
  /** True only for reason codes known to this package version. */
  readonly reasonKnown: boolean;
  readonly reasonDisplay: string;
  readonly requested?: unknown;
  readonly admitted?: unknown;
  readonly message?: string;
}

export interface AdmissionReceipt {
  readonly schemaVersion: typeof ADMISSION_RECEIPT_SCHEMA_VERSION;
  readonly receiptId: string;
  readonly at: number;
  readonly decision: AdmissionDecision;
  readonly reasonCode?: ReasonCode;
  /** True only for reason codes known to this package version. */
  readonly reasonKnown?: boolean;
  readonly reasonDisplay?: string;
  readonly message?: string;
  readonly intent?: string;
  readonly execution?: ExecutionMode;
  readonly taskId?: string;
  readonly requested?: {
    readonly execution?: ExecutionMode;
    readonly capabilities?: unknown;
    readonly taskCount?: number;
  };
  readonly admitted?: {
    readonly execution?: ExecutionMode;
    readonly grant?: CapabilityGrant;
    readonly taskCount?: number;
  };
  readonly changes: AdmissionChange[];
}

function safeString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = sanitizeTerminalString(value, { maxChars });
  return safe.length > 0 ? safe : undefined;
}

function safeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeDecision(value: unknown): AdmissionDecision {
  return value === 'refused' ? 'refused' : 'accepted';
}

function safeExecution(value: unknown): ExecutionMode | undefined {
  return value === 'foreground' || value === 'background' ? value : undefined;
}

function cloneJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)) as unknown; } catch { return undefined; }
}

export interface AdmissionChangeInput {
  readonly field: string;
  readonly reasonCode: KnownReasonCode | string;
  readonly requested?: unknown;
  readonly admitted?: unknown;
  readonly message?: string;
}

export function admissionChange(input: AdmissionChangeInput): AdmissionChange {
  const reason = normalizeReasonCode(input.reasonCode, 'delegate.capability.tools_narrowed');
  return {
    schemaVersion: ADMISSION_CHANGE_SCHEMA_VERSION,
    field: safeString(input.field, ADMISSION_RECEIPT_LIMITS.fieldChars) ?? 'unknown',
    reasonCode: reason.value,
    reasonKnown: reason.known,
    reasonDisplay: reason.display,
    ...(cloneJson(input.requested) !== undefined ? { requested: cloneJson(input.requested) } : {}),
    ...(cloneJson(input.admitted) !== undefined ? { admitted: cloneJson(input.admitted) } : {}),
    ...(safeString(input.message, ADMISSION_RECEIPT_LIMITS.messageChars) ? { message: safeString(input.message, ADMISSION_RECEIPT_LIMITS.messageChars) } : {}),
  };
}

export interface AdmissionReceiptInput {
  readonly receiptId: string;
  readonly at?: number;
  readonly decision: AdmissionDecision;
  readonly reasonCode?: KnownReasonCode | string;
  readonly message?: string;
  readonly intent?: string;
  readonly execution?: ExecutionMode;
  readonly taskId?: string;
  readonly requested?: AdmissionReceipt['requested'];
  readonly admitted?: AdmissionReceipt['admitted'];
  readonly changes?: readonly AdmissionChangeInput[];
}

export function admissionReceipt(input: AdmissionReceiptInput): AdmissionReceipt {
  const reason = input.reasonCode ? normalizeReasonCode(input.reasonCode, 'delegate.admission.intent_required') : undefined;
  return {
    schemaVersion: ADMISSION_RECEIPT_SCHEMA_VERSION,
    receiptId: safeString(input.receiptId, ADMISSION_RECEIPT_LIMITS.idChars) ?? 'receipt',
    at: safeNumber(input.at, Date.now()),
    decision: input.decision,
    ...(reason ? { reasonCode: reason.value, reasonKnown: reason.known, reasonDisplay: reason.display } : {}),
    ...(safeString(input.message, ADMISSION_RECEIPT_LIMITS.messageChars) ? { message: safeString(input.message, ADMISSION_RECEIPT_LIMITS.messageChars) } : {}),
    ...(safeString(input.intent, ADMISSION_RECEIPT_LIMITS.messageChars) ? { intent: safeString(input.intent, ADMISSION_RECEIPT_LIMITS.messageChars) } : {}),
    ...(input.execution ? { execution: input.execution } : {}),
    ...(safeString(input.taskId, ADMISSION_RECEIPT_LIMITS.taskIdChars) ? { taskId: safeString(input.taskId, ADMISSION_RECEIPT_LIMITS.taskIdChars) } : {}),
    ...(input.requested ? { requested: cloneJson(input.requested) as AdmissionReceipt['requested'] } : {}),
    ...(input.admitted ? { admitted: cloneJson(input.admitted) as AdmissionReceipt['admitted'] } : {}),
    changes: (input.changes ?? []).slice(0, ADMISSION_RECEIPT_LIMITS.changes).map(admissionChange),
  };
}

export function normalizeAdmissionChange(value: unknown): AdmissionChange | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== ADMISSION_CHANGE_SCHEMA_VERSION) return undefined;
  return admissionChange({
    field: typeof row.field === 'string' ? row.field : 'unknown',
    reasonCode: typeof row.reasonCode === 'string' ? row.reasonCode : 'delegate.capability.tools_narrowed',
    requested: row.requested,
    admitted: row.admitted,
    message: typeof row.message === 'string' ? row.message : undefined,
  });
}

export function normalizeAdmissionReceipt(value: unknown): AdmissionReceipt | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== ADMISSION_RECEIPT_SCHEMA_VERSION) return undefined;
  const changes = Array.isArray(row.changes) ? row.changes.map(normalizeAdmissionChange).filter((change): change is AdmissionChange => Boolean(change)) : [];
  const reasonCode = typeof row.reasonCode === 'string' ? row.reasonCode : undefined;
  const normalized = admissionReceipt({
    receiptId: typeof row.receiptId === 'string' ? row.receiptId : 'receipt',
    at: typeof row.at === 'number' ? row.at : undefined,
    decision: safeDecision(row.decision),
    reasonCode,
    message: typeof row.message === 'string' ? row.message : undefined,
    intent: typeof row.intent === 'string' ? row.intent : undefined,
    execution: safeExecution(row.execution),
    taskId: typeof row.taskId === 'string' ? row.taskId : undefined,
    requested: row.requested as AdmissionReceipt['requested'],
    admitted: row.admitted as AdmissionReceipt['admitted'],
    changes,
  });
  return reasonCode && !isKnownReasonCode(reasonCode) ? { ...normalized, reasonDisplay: displayReasonCode(reasonCode) } : normalized;
}

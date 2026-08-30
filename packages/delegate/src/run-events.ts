import { normalizeReasonCode, type KnownReasonCode, type ReasonCode } from './reason-codes.js';
import { sanitizeTerminalString } from './sanitize.js';

export const RUN_EVENT_SCHEMA_VERSION = 'delegate.run-event.v1' as const;

export const RUN_EVENT_LIMITS = {
  events: 256,
  typeChars: 80,
  actorChars: 64,
  childIdChars: 64,
  messageChars: 500,
  dataKeys: 32,
  dataStringChars: 500,
} as const;

export type RunEventType =
  | 'admission.accepted'
  | 'admission.refused'
  | 'queue.entered'
  | 'child.started'
  | 'budget.threshold'
  | 'run.detached'
  | 'run.cancelled'
  | 'child.settled'
  | 'evidence.validated'
  | (string & {});

export interface RunEvent {
  readonly schemaVersion: typeof RUN_EVENT_SCHEMA_VERSION;
  readonly sequence: number;
  readonly at: number;
  readonly type: RunEventType;
  readonly actor?: 'parent' | 'child' | 'runtime' | string;
  readonly childId?: string;
  readonly reasonCode?: ReasonCode;
  /** True only for reason codes known to this package version. */
  readonly reasonKnown?: boolean;
  readonly reasonDisplay?: string;
  readonly message?: string;
  readonly data?: Record<string, unknown>;
}

function safeString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = sanitizeTerminalString(value, { maxChars });
  return safe.length > 0 ? safe : undefined;
}

function safeSequence(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function safeAt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

function normalizeDataValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeTerminalString(value, { maxChars: RUN_EVENT_LIMITS.dataStringChars });
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, RUN_EVENT_LIMITS.dataKeys).map(normalizeDataValue);
  if (value && typeof value === 'object') return normalizeData(value as Record<string, unknown>);
  return undefined;
}

function normalizeData(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).slice(0, RUN_EVENT_LIMITS.dataKeys)
    .map(([key, raw]) => [safeString(key, RUN_EVENT_LIMITS.typeChars), normalizeDataValue(raw)] as const)
    .filter((entry): entry is readonly [string, unknown] => Boolean(entry[0]) && entry[1] !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export interface RunEventInput {
  readonly sequence?: number;
  readonly at?: number;
  readonly type: RunEventType;
  readonly actor?: RunEvent['actor'];
  readonly childId?: string;
  readonly reasonCode?: KnownReasonCode | string;
  readonly message?: string;
  readonly data?: Record<string, unknown>;
}

export function runEvent(input: RunEventInput): RunEvent {
  const reason = input.reasonCode ? normalizeReasonCode(input.reasonCode, 'delegate.handoff.failed') : undefined;
  const data = normalizeData(input.data);
  return {
    schemaVersion: RUN_EVENT_SCHEMA_VERSION,
    sequence: safeSequence(input.sequence),
    at: safeAt(input.at),
    type: safeString(input.type, RUN_EVENT_LIMITS.typeChars) as RunEventType ?? 'event',
    ...(safeString(input.actor, RUN_EVENT_LIMITS.actorChars) ? { actor: safeString(input.actor, RUN_EVENT_LIMITS.actorChars) } : {}),
    ...(safeString(input.childId, RUN_EVENT_LIMITS.childIdChars) ? { childId: safeString(input.childId, RUN_EVENT_LIMITS.childIdChars) } : {}),
    ...(reason ? { reasonCode: reason.value, reasonKnown: reason.known, reasonDisplay: reason.display } : {}),
    ...(safeString(input.message, RUN_EVENT_LIMITS.messageChars) ? { message: safeString(input.message, RUN_EVENT_LIMITS.messageChars) } : {}),
    ...(data ? { data } : {}),
  };
}

export function normalizeRunEvent(value: unknown): RunEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== RUN_EVENT_SCHEMA_VERSION) return undefined;
  return runEvent({
    sequence: typeof row.sequence === 'number' ? row.sequence : undefined,
    at: typeof row.at === 'number' ? row.at : undefined,
    type: typeof row.type === 'string' ? row.type : 'event',
    actor: typeof row.actor === 'string' ? row.actor : undefined,
    childId: typeof row.childId === 'string' ? row.childId : undefined,
    reasonCode: typeof row.reasonCode === 'string' ? row.reasonCode : undefined,
    message: typeof row.message === 'string' ? row.message : undefined,
    data: row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data as Record<string, unknown> : undefined,
  });
}

export function normalizeRunEvents(value: unknown): RunEvent[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-RUN_EVENT_LIMITS.events)
    .map(normalizeRunEvent)
    .filter((event): event is RunEvent => Boolean(event))
    .map((event, index) => ({ ...event, sequence: index }));
}

export function appendRunEventBounded(events: readonly RunEvent[] | undefined, input: Omit<RunEventInput, 'sequence'>): RunEvent[] {
  const normalized = normalizeRunEvents(events ?? []);
  const next = runEvent({ ...input, sequence: normalized.length === 0 ? 0 : normalized[normalized.length - 1]!.sequence + 1 });
  return [...normalized, next].slice(-RUN_EVENT_LIMITS.events).map((event, index) => ({ ...event, sequence: index }));
}

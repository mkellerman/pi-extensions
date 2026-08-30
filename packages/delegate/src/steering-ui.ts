import { displayReasonCode } from './reason-codes.js';
import { sanitizeTerminalString } from './sanitize.js';
import { STEERING_EVENT_SCHEMA_VERSION, STEERING_LIMITS, type SteeringEvent, type SteeringNarrowingRequest } from './types.js';

export type SteeringComposerIntent = 'send' | 'narrow';
export type SteeringRenderKind = SteeringComposerIntent | 'refuse' | 'delivered' | 'raced-with-completion' | 'requested' | 'not-delivered' | 'unknown';

export interface SteeringComposerInput {
  readonly requestId?: unknown;
  readonly childId?: unknown;
  readonly message?: unknown;
  readonly reason?: unknown;
  readonly narrow?: unknown;
}

export interface SteeringComposerState {
  readonly requestId?: string;
  readonly childId?: string;
  readonly message: string;
  readonly reason?: string;
  readonly narrow?: SteeringNarrowingRequest;
  readonly intent: SteeringComposerIntent;
  readonly canSubmit: boolean;
}

export interface SteeringRenderSummary {
  readonly kind: SteeringRenderKind;
  readonly label: string;
  readonly childId?: string;
  readonly requestId?: string;
  readonly preview?: string;
  readonly reason?: string;
}

const REQUEST_ID_FALLBACK = 'steering';
const CHILD_ID_FALLBACK = 'child';
const NARROW_ARRAY_FIELDS = ['tools', 'allowedPaths', 'readRoots', 'searchRoots'] as const;
const NARROW_NUMBER_FIELDS = ['timeoutMs', 'deadlineAt', 'maxTokens', 'maxCostUsd'] as const;

function sanitizedString(value: unknown, maxChars: number, trim = true): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = sanitizeTerminalString(value, { maxChars, trim });
  return safe.length > 0 ? safe : undefined;
}

function sanitizedArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = [...new Set(value
    .map((entry) => sanitizedString(entry, STEERING_LIMITS.rootChars))
    .filter((entry): entry is string => Boolean(entry)))]
    .slice(0, STEERING_LIMITS.roots);
  return entries.length ? entries : undefined;
}

function finiteNonNegativeNumber(value: unknown, integer = false): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return integer ? Math.floor(value) : value;
}

export function composeSteeringState(input: SteeringComposerInput = {}): SteeringComposerState {
  const narrow = composeSteeringNarrowing(input.narrow);
  const message = sanitizedString(input.message, STEERING_LIMITS.messageChars, false) ?? '';
  const reason = sanitizedString(input.reason, STEERING_LIMITS.reasonChars);
  const childId = sanitizedString(input.childId, STEERING_LIMITS.childIdChars);
  const requestId = sanitizedString(input.requestId, STEERING_LIMITS.requestIdChars);
  const intent: SteeringComposerIntent = narrow ? 'narrow' : 'send';
  return {
    ...(requestId ? { requestId } : {}),
    ...(childId ? { childId } : {}),
    message,
    ...(reason ? { reason } : {}),
    ...(narrow ? { narrow } : {}),
    intent,
    canSubmit: Boolean(childId && (message || narrow)),
  };
}

export function composeSteeringNarrowing(value: unknown): SteeringNarrowingRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const narrow: SteeringNarrowingRequest = {};
  for (const field of NARROW_ARRAY_FIELDS) {
    const entries = sanitizedArray(row[field]);
    if (entries) narrow[field] = entries;
  }
  for (const field of NARROW_NUMBER_FIELDS) {
    const amount = finiteNonNegativeNumber(row[field], field !== 'maxCostUsd');
    if (amount !== undefined) narrow[field] = amount;
  }
  return Object.keys(narrow).length ? narrow : undefined;
}

export function steeringComposerSummary(state: SteeringComposerState): SteeringRenderSummary {
  const preview = state.message ? sanitizeTerminalString(state.message, { maxChars: STEERING_LIMITS.previewChars, trim: false }) : undefined;
  return {
    kind: state.intent,
    label: state.intent === 'narrow' ? 'narrow steering' : 'send steering',
    ...(state.childId ? { childId: state.childId } : {}),
    ...(state.requestId ? { requestId: state.requestId } : {}),
    ...(preview ? { preview } : {}),
    ...(state.reason ? { reason: state.reason } : {}),
  };
}

export function steeringEventSummary(value: unknown): SteeringRenderSummary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'unknown', label: 'steering · corrupt event' };
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== STEERING_EVENT_SCHEMA_VERSION) return { kind: 'unknown', label: 'steering · unsupported event' };
  const type = sanitizedString(row.type, 80) ?? 'unknown';
  const kind = steeringKindForEventType(type, row.reasonCode);
  const requestId = sanitizedString(row.requestId, STEERING_LIMITS.requestIdChars) ?? REQUEST_ID_FALLBACK;
  const childId = sanitizedString(row.childId, STEERING_LIMITS.childIdChars) ?? CHILD_ID_FALLBACK;
  const preview = sanitizedString(row.messagePreview, STEERING_LIMITS.previewChars, false);
  const reason = sanitizedString(row.reasonDisplay, 120) ?? (typeof row.reasonCode === 'string' ? displayReasonCode(row.reasonCode) : undefined);
  return {
    kind,
    label: steeringLabel(kind),
    requestId,
    childId,
    ...(preview ? { preview } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function steeringKindForEventType(type: string, reasonCode?: unknown): SteeringRenderKind {
  if (type === 'refused') return 'refuse';
  if (type === 'delivered') return 'delivered';
  if (type === 'narrowed') return 'narrow';
  if (type === 'requested') return 'requested';
  if (type === 'raced-with-completion') return 'raced-with-completion';
  if (type === 'not-delivered') {
    return reasonCode === 'delegate.steering.raced_with_completion' ? 'raced-with-completion' : 'not-delivered';
  }
  return 'unknown';
}

export function steeringLabel(kind: SteeringRenderKind): string {
  switch (kind) {
    case 'send': return 'send steering';
    case 'narrow': return 'narrow steering';
    case 'refuse': return 'steering refused';
    case 'delivered': return 'steering delivered';
    case 'raced-with-completion': return 'steering raced with completion';
    case 'requested': return 'steering requested';
    case 'not-delivered': return 'steering not delivered';
    default: return 'steering event';
  }
}

export function renderSteeringSummary(summary: SteeringRenderSummary): string {
  const parts = [summary.label];
  if (summary.childId) parts.push(`child ${summary.childId}`);
  if (summary.requestId) parts.push(`request ${summary.requestId}`);
  if (summary.reason) parts.push(`reason ${summary.reason}`);
  if (summary.preview) parts.push(summary.preview);
  return parts.map((part) => sanitizeTerminalString(part, { maxChars: 500, trim: false })).join(' · ');
}

export function renderSteeringEvent(event: SteeringEvent | unknown): string {
  return renderSteeringSummary(steeringEventSummary(event));
}

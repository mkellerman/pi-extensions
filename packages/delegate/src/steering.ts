import { admissionReceipt, type AdmissionChangeInput, type AdmissionReceipt } from './admission-receipt.js';
import { capabilityChanges, isMonotonicGrant, narrowCapabilities } from './capabilities.js';
import { displayReasonCode, normalizeReasonCode, type ReasonCode } from './reason-codes.js';
import { sanitizeTerminalString } from './sanitize.js';
import {
  STEERING_EVENT_SCHEMA_VERSION,
  STEERING_LIMITS,
  STEERING_REQUEST_SCHEMA_VERSION,
  type CapabilityGrant,
  type ChildSnapshot,
  type SteeringEvent,
  type SteeringEventType,
  type SteeringNarrowingRequest,
  type SteeringRequest,
} from './types.js';

export type SteeringRefusalReason =
  | 'child_not_found'
  | 'child_not_active'
  | 'message_required'
  | 'message_too_long'
  | 'narrowing_required'
  | 'narrowing_would_widen'
  | 'mutation_change_refused'
  | 'ownership_change_refused'
  | 'invalid_request';

export interface SteeringValidationContext {
  readonly children: readonly ChildSnapshot[];
  readonly now?: number;
}

export interface AcceptedSteeringValidation {
  readonly ok: true;
  readonly request: SteeringRequest;
  readonly child: ChildSnapshot;
  readonly admittedGrant: CapabilityGrant;
  readonly receipt: AdmissionReceipt;
}

export interface RefusedSteeringValidation {
  readonly ok: false;
  readonly reason: SteeringRefusalReason;
  readonly reasonCode: ReasonCode;
  readonly reasonDisplay: string;
  readonly message: string;
  readonly child?: ChildSnapshot;
  readonly receipt: AdmissionReceipt;
}

export type SteeringValidationResult = AcceptedSteeringValidation | RefusedSteeringValidation;

const TERMINAL_STATUSES = new Set<ChildSnapshot['status']>(['completed', 'partial', 'blocked', 'failed', 'cancelled']);
const OWNERSHIP_KEYS = new Set(['owner', 'ownerSession', 'ownership', 'ownedPaths', 'explicitPaths']);
const MUTATION_KEYS = new Set(['mutation', 'worktree']);

function safeString(value: unknown, maxChars: number, trim = true): string | undefined {
  if (typeof value !== 'string') return undefined;
  const safe = sanitizeTerminalString(value, { maxChars, trim });
  return safe.length > 0 ? safe : undefined;
}

function cloneGrant(grant: CapabilityGrant): CapabilityGrant {
  return {
    mutation: grant.mutation,
    tools: grant.tools === undefined ? undefined : [...grant.tools],
    worktree: grant.worktree,
    timeoutMs: grant.timeoutMs,
    maxTokens: grant.maxTokens,
    maxCostUsd: grant.maxCostUsd,
    refusedTools: [...grant.refusedTools],
    ...(grant.readRoots === undefined ? {} : { readRoots: [...grant.readRoots] }),
    ...(grant.searchRoots === undefined ? {} : { searchRoots: [...grant.searchRoots] }),
    ...(grant.allowedPaths === undefined ? {} : { allowedPaths: [...grant.allowedPaths] }),
  };
}

function hasAnyKey(value: unknown, keys: ReadonlySet<string>): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value as Record<string, unknown>).some((key) => keys.has(key));
}

function sameGrant(left: CapabilityGrant, right: CapabilityGrant): boolean {
  return isMonotonicGrant(left, right) && isMonotonicGrant(right, left);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = [...new Set(value
    .map((entry) => safeString(entry, STEERING_LIMITS.rootChars))
    .filter((entry): entry is string => Boolean(entry)))]
    .slice(0, STEERING_LIMITS.roots);
  return entries;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseNarrowing(raw: unknown, current: CapabilityGrant, now: number): { grant: CapabilityGrant; requested?: SteeringNarrowingRequest } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  const grant = cloneGrant(current);
  const requested: SteeringNarrowingRequest = {};

  if ('tools' in row) {
    const tools = stringArray(row.tools);
    if (tools !== undefined) {
      grant.tools = tools;
      requested.tools = tools;
    }
  }
  for (const field of ['allowedPaths', 'readRoots', 'searchRoots'] as const) {
    if (field in row) {
      const roots = stringArray(row[field]);
      if (roots !== undefined) {
        grant[field] = roots;
        requested[field] = roots;
      }
    }
  }
  if ('timeoutMs' in row) {
    const timeoutMs = finiteNumber(row.timeoutMs);
    if (timeoutMs !== undefined) {
      grant.timeoutMs = Math.max(0, Math.floor(timeoutMs));
      requested.timeoutMs = grant.timeoutMs;
    }
  }
  if ('deadlineAt' in row) {
    const deadlineAt = finiteNumber(row.deadlineAt);
    if (deadlineAt !== undefined) {
      const timeoutMs = Math.max(0, Math.floor(deadlineAt - now));
      grant.timeoutMs = Math.min(grant.timeoutMs, timeoutMs);
      requested.deadlineAt = deadlineAt;
    }
  }
  if ('maxTokens' in row) {
    const maxTokens = finiteNumber(row.maxTokens);
    if (maxTokens !== undefined) {
      grant.maxTokens = Math.max(0, Math.floor(maxTokens));
      requested.maxTokens = grant.maxTokens;
    }
  }
  if ('maxCostUsd' in row) {
    const maxCostUsd = finiteNumber(row.maxCostUsd);
    if (maxCostUsd !== undefined) {
      grant.maxCostUsd = Math.max(0, maxCostUsd);
      requested.maxCostUsd = grant.maxCostUsd;
    }
  }

  return Object.keys(requested).length === 0 ? undefined : { grant, requested };
}

function receipt(decision: 'accepted' | 'refused', input: {
  readonly requestId?: string;
  readonly childId?: string;
  readonly reasonCode?: string;
  readonly message?: string;
  readonly requestedGrant?: CapabilityGrant;
  readonly admittedGrant?: CapabilityGrant;
  readonly changes?: readonly AdmissionChangeInput[];
}): AdmissionReceipt {
  return admissionReceipt({
    receiptId: input.requestId ?? 'steering',
    decision,
    reasonCode: input.reasonCode,
    message: input.message,
    taskId: input.childId,
    requested: input.requestedGrant ? { capabilities: input.requestedGrant } : undefined,
    admitted: input.admittedGrant ? { grant: input.admittedGrant } : undefined,
    changes: input.changes,
  });
}

function refuse(reason: SteeringRefusalReason, message: string, requestId: string | undefined, child: ChildSnapshot | undefined, reasonCode = 'delegate.handoff.failed', requestedGrant?: CapabilityGrant, admittedGrant?: CapabilityGrant, changes?: AdmissionChangeInput[]): RefusedSteeringValidation {
  const normalized = normalizeReasonCode(reasonCode, 'delegate.handoff.failed');
  return {
    ok: false,
    reason,
    reasonCode: normalized.value,
    reasonDisplay: displayReasonCode(normalized.value),
    message,
    ...(child ? { child } : {}),
    receipt: receipt('refused', { requestId, childId: child?.childId, reasonCode: normalized.value, message, requestedGrant, admittedGrant, changes }),
  };
}

export function validateSteeringRequest(input: unknown, context: SteeringValidationContext): SteeringValidationResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return refuse('invalid_request', 'steering request must be an object', undefined, undefined);
  const row = input as Record<string, unknown>;
  const requestId = safeString(row.requestId, STEERING_LIMITS.requestIdChars) ?? 'steering';

  if (row.schemaVersion !== STEERING_REQUEST_SCHEMA_VERSION) return refuse('invalid_request', 'unsupported steering request schema version', requestId, undefined);
  if (hasAnyKey(row, OWNERSHIP_KEYS) || hasAnyKey(row.narrow, OWNERSHIP_KEYS)) return refuse('ownership_change_refused', 'steering cannot change ownership', requestId, undefined, 'delegate.ownership.refused');
  if (hasAnyKey(row, MUTATION_KEYS) || hasAnyKey(row.narrow, MUTATION_KEYS)) return refuse('mutation_change_refused', 'steering cannot change mutation mode', requestId, undefined, 'delegate.capability.mutation_narrowed');

  const childId = safeString(row.childId, STEERING_LIMITS.childIdChars);
  const matches = childId ? context.children.filter((child) => child.childId === childId) : [];
  if (!childId || matches.length !== 1) return refuse('child_not_found', 'steering must select exactly one child', requestId, undefined, 'delegate.handoff.failed');
  const child = matches[0]!;
  if (TERMINAL_STATUSES.has(child.status)) return refuse('child_not_active', 'cannot steer a terminal child', requestId, child, 'delegate.handoff.failed');

  const rawMessage = typeof row.message === 'string' ? row.message : undefined;
  if (rawMessage !== undefined && rawMessage.length > STEERING_LIMITS.messageChars) return refuse('message_too_long', 'steering message is too long', requestId, child, 'delegate.handoff.failed');
  const message = safeString(rawMessage, STEERING_LIMITS.messageChars, false);
  const parsedNarrow = parseNarrowing(row.narrow, child.grant, context.now ?? Date.now());
  if (!message && !parsedNarrow) return refuse('message_required', 'steering requires a message or narrowing request', requestId, child, 'delegate.handoff.failed');

  const admittedGrant = parsedNarrow ? narrowCapabilities(child.grant, parsedNarrow.grant) : cloneGrant(child.grant);
  const changes = parsedNarrow ? capabilityChanges(parsedNarrow.grant, admittedGrant) : [];
  if (parsedNarrow && (!isMonotonicGrant(child.grant, parsedNarrow.grant) || !sameGrant(parsedNarrow.grant, admittedGrant))) {
    return refuse('narrowing_would_widen', 'steering capabilities may only narrow the existing grant', requestId, child, changes[0]?.reasonCode ?? 'delegate.capability.tools_narrowed', parsedNarrow.grant, admittedGrant, changes);
  }

  const request: SteeringRequest = {
    schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
    requestId,
    childId,
    ...(message ? { message } : {}),
    ...(parsedNarrow?.requested ? { narrow: parsedNarrow.requested } : {}),
    ...(safeString(row.reason, STEERING_LIMITS.reasonChars) ? { reason: safeString(row.reason, STEERING_LIMITS.reasonChars) } : {}),
  };
  return {
    ok: true,
    request,
    child,
    admittedGrant,
    receipt: receipt('accepted', { requestId, childId, requestedGrant: parsedNarrow?.grant, admittedGrant, changes }),
  };
}

export interface SteeringEventInput {
  readonly eventId?: string;
  readonly requestId: string;
  readonly childId: string;
  readonly at?: number;
  readonly type: SteeringEventType;
  readonly messagePreview?: string;
  readonly reasonCode?: string;
  readonly receipt?: AdmissionReceipt;
}

export function steeringEvent(input: SteeringEventInput): SteeringEvent {
  const reason = input.reasonCode ? normalizeReasonCode(input.reasonCode, 'delegate.handoff.failed') : undefined;
  return {
    schemaVersion: STEERING_EVENT_SCHEMA_VERSION,
    eventId: safeString(input.eventId, STEERING_LIMITS.requestIdChars) ?? input.requestId,
    requestId: safeString(input.requestId, STEERING_LIMITS.requestIdChars) ?? 'steering',
    childId: safeString(input.childId, STEERING_LIMITS.childIdChars) ?? 'child',
    at: typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now(),
    type: input.type,
    ...(safeString(input.messagePreview, STEERING_LIMITS.previewChars) ? { messagePreview: safeString(input.messagePreview, STEERING_LIMITS.previewChars) } : {}),
    ...(reason ? { reasonCode: reason.value, reasonKnown: reason.known, reasonDisplay: reason.display } : {}),
    ...(input.receipt ? { receipt: input.receipt } : {}),
  };
}

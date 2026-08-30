import { describe, expect, it } from 'vitest';
import { validateSteeringRequest, steeringEvent } from '../src/steering.ts';
import { STEERING_EVENT_SCHEMA_VERSION, STEERING_LIMITS, STEERING_REQUEST_SCHEMA_VERSION, type CapabilityGrant, type ChildSnapshot } from '../src/types.ts';

const grant: CapabilityGrant = {
  mutation: 'worktree',
  tools: ['read', 'bash'],
  worktree: true,
  timeoutMs: 10_000,
  maxTokens: 20_000,
  maxCostUsd: 1,
  refusedTools: [],
  allowedPaths: ['src'],
  readRoots: ['src/a'],
  searchRoots: ['src/b'],
};

function child(status: ChildSnapshot['status'] = 'running', overrides: Partial<CapabilityGrant> = {}): ChildSnapshot {
  return {
    childId: 'child-1',
    taskId: 'task-1',
    label: 'child',
    status,
    grant: { ...grant, ...overrides },
  };
}

describe('steering request policy', () => {
  it('accepts a versioned bounded message for exactly one active child', () => {
    const result = validateSteeringRequest({
      schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
      requestId: ' steer-1 ',
      childId: 'child-1',
      message: 'continue, but focus on tests\u001b[31m',
    }, { children: [child()] });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.request).toMatchObject({ requestId: 'steer-1', childId: 'child-1', message: 'continue, but focus on tests' });
    expect(result.request.schemaVersion).toBe(STEERING_REQUEST_SCHEMA_VERSION);
    expect(result.admittedGrant).toEqual(grant);
    expect(result.receipt).toMatchObject({ decision: 'accepted', taskId: 'child-1' });
  });

  it('refuses missing child selection, duplicate child selection, terminal children, and oversized messages', () => {
    const base = { schemaVersion: STEERING_REQUEST_SCHEMA_VERSION, requestId: 'x', message: 'hi' };
    expect(validateSteeringRequest(base, { children: [child()] })).toMatchObject({ ok: false, reason: 'child_not_found' });
    expect(validateSteeringRequest({ ...base, childId: 'child-1' }, { children: [child(), child()] })).toMatchObject({ ok: false, reason: 'child_not_found' });
    expect(validateSteeringRequest({ ...base, childId: 'child-1' }, { children: [child('completed')] })).toMatchObject({ ok: false, reason: 'child_not_active' });
    expect(validateSteeringRequest({ ...base, childId: 'child-1', message: 'x'.repeat(STEERING_LIMITS.messageChars + 1) }, { children: [child()] })).toMatchObject({ ok: false, reason: 'message_too_long' });
  });

  it('allows tools, roots, deadline, tokens, and cost to narrow monotonically', () => {
    const result = validateSteeringRequest({
      schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
      requestId: 'narrow',
      childId: 'child-1',
      narrow: {
        tools: ['read'],
        allowedPaths: ['src'],
        readRoots: ['src/a/deeper'],
        searchRoots: ['src/b/deeper'],
        deadlineAt: 6_000,
        maxTokens: 10_000,
        maxCostUsd: 0.5,
      },
    }, { children: [child()], now: 1_000 });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.request.narrow).toMatchObject({ tools: ['read'], maxTokens: 10_000, maxCostUsd: 0.5, deadlineAt: 6_000 });
    expect(result.admittedGrant).toMatchObject({ tools: ['read'], timeoutMs: 5_000, maxTokens: 10_000, maxCostUsd: 0.5, readRoots: ['src/a/deeper'], searchRoots: ['src/b/deeper'] });
  });

  it('refuses widening requests with capability receipt changes', () => {
    const result = validateSteeringRequest({
      schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
      requestId: 'widen',
      childId: 'child-1',
      narrow: {
        tools: ['read', 'bash', 'write'],
        readRoots: ['outside'],
        timeoutMs: 20_000,
        maxTokens: 30_000,
        maxCostUsd: 2,
      },
    }, { children: [child()] });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.reason).toBe('narrowing_would_widen');
    expect(result.receipt.decision).toBe('refused');
    expect(result.receipt.changes.map((change) => change.reasonCode)).toEqual(expect.arrayContaining([
      'delegate.capability.tools_narrowed',
      'delegate.capability.timeout_narrowed',
      'delegate.capability.tokens_narrowed',
      'delegate.capability.cost_narrowed',
      'delegate.capability.paths_narrowed',
    ]));
  });

  it('makes mutation and ownership steering unrepresentable in types and refused for unknown raw input', () => {
    expect(validateSteeringRequest({
      schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
      requestId: 'mutate',
      childId: 'child-1',
      message: 'take over',
      narrow: { mutation: 'shared' },
    }, { children: [child()] })).toMatchObject({ ok: false, reason: 'mutation_change_refused', reasonCode: 'delegate.capability.mutation_narrowed' });

    expect(validateSteeringRequest({
      schemaVersion: STEERING_REQUEST_SCHEMA_VERSION,
      requestId: 'own',
      childId: 'child-1',
      message: 'take over',
      ownerSession: 'other',
    }, { children: [child()] })).toMatchObject({ ok: false, reason: 'ownership_change_refused', reasonCode: 'delegate.ownership.refused' });
  });

  it('builds versioned steering events using existing reason display contracts', () => {
    const event = steeringEvent({
      eventId: 'event-1',
      requestId: 'request-1',
      childId: 'child-1',
      at: 123,
      type: 'refused',
      messagePreview: 'bad\u001b[31m',
      reasonCode: 'delegate.future.steering',
    });

    expect(event).toMatchObject({
      schemaVersion: STEERING_EVENT_SCHEMA_VERSION,
      eventId: 'event-1',
      reasonKnown: false,
      reasonDisplay: 'delegate.future.steering',
      messagePreview: 'bad',
    });
  });
});

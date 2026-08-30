import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { admissionReceipt, normalizeAdmissionReceipt, ADMISSION_RECEIPT_SCHEMA_VERSION, ADMISSION_CHANGE_SCHEMA_VERSION } from '../src/admission-receipt.ts';
import { displayReasonCode, isKnownReasonCode, normalizeReasonCode } from '../src/reason-codes.ts';
import { appendRunEventBounded, normalizeRunEvents, RUN_EVENT_LIMITS, RUN_EVENT_SCHEMA_VERSION, type RunEvent } from '../src/run-events.ts';
import { grantCapabilities } from '../src/capabilities.ts';
import { RunRegistry } from '../src/lifecycle.ts';

const child = () => ({
  childId: 'child-1',
  taskId: 'task-1',
  label: 'task',
  status: 'completed' as const,
  grant: grantCapabilities(undefined),
});

describe('reason code contracts', () => {
  it('distinguishes trusted known codes from displayable unknown future codes', () => {
    expect(isKnownReasonCode('delegate.timeout.exceeded')).toBe(true);

    const unknown = normalizeReasonCode('delegate.future.new_code', 'delegate.handoff.failed');
    expect(unknown).toEqual({ value: 'delegate.future.new_code', known: false, display: 'delegate.future.new_code' });
    expect(displayReasonCode('delegate.future.new_code')).toBe('delegate.future.new_code');

    const unsafe = normalizeReasonCode('\u001b]2;bad\u0007', 'delegate.handoff.failed');
    expect(unsafe).toEqual({ value: 'delegate.handoff.failed', known: true, display: 'delegate.handoff.failed' });
  });
});

describe('admission receipt contracts', () => {
  it('constructs and normalizes strict versioned receipts and changes', () => {
    const receipt = admissionReceipt({
      receiptId: ' receipt-1 ',
      at: 123,
      decision: 'accepted',
      reasonCode: 'delegate.future.narrowed',
      message: 'accepted with narrowing',
      intent: ' fan out ',
      execution: 'foreground',
      taskId: ' task-1 ',
      requested: { execution: 'foreground', capabilities: { mutation: 'shared' }, taskCount: 1 },
      admitted: { execution: 'foreground', grant: grantCapabilities({ mutation: 'worktree' }), taskCount: 1 },
      changes: [{ field: 'capabilities.mutation', reasonCode: 'delegate.capability.mutation_narrowed', requested: 'shared', admitted: 'worktree' }],
    });

    expect(receipt.schemaVersion).toBe(ADMISSION_RECEIPT_SCHEMA_VERSION);
    expect(receipt.reasonKnown).toBe(false);
    expect(receipt.reasonDisplay).toBe('delegate.future.narrowed');
    expect(receipt.changes[0]).toMatchObject({ schemaVersion: ADMISSION_CHANGE_SCHEMA_VERSION, reasonKnown: true });

    const normalized = normalizeAdmissionReceipt({ ...receipt, extra: 'ignored' });
    expect(normalized).toEqual(receipt);
    expect(normalizeAdmissionReceipt({ schemaVersion: 'delegate.admission-receipt.v2' })).toBeUndefined();
  });
});

describe('run event contracts', () => {
  it('normalizes child-controlled strings and caps append-only events', () => {
    let events: RunEvent[] = [];
    for (let i = 0; i < RUN_EVENT_LIMITS.events + 5; i++) {
      events = appendRunEventBounded(events, {
        at: i,
        type: `child.settled-${i}`,
        actor: 'child',
        childId: 'child-1',
        reasonCode: i === 0 ? 'delegate.future.event' : 'delegate.cancellation.requested',
        message: `done\u001b[31m-${i}`,
        data: { text: 'x'.repeat(RUN_EVENT_LIMITS.dataStringChars + 20) },
      });
    }

    expect(events).toHaveLength(RUN_EVENT_LIMITS.events);
    expect(events[0]?.sequence).toBe(0);
    expect(events.at(-1)?.sequence).toBe(RUN_EVENT_LIMITS.events - 1);
    expect(events.at(-1)?.schemaVersion).toBe(RUN_EVENT_SCHEMA_VERSION);
    expect(events.at(-1)?.message).not.toContain('\u001b');
    expect(String(events.at(-1)?.data?.text)).toHaveLength(RUN_EVENT_LIMITS.dataStringChars);

    expect(normalizeRunEvents([{ schemaVersion: 'delegate.run-event.v2' }, events[0]])).toHaveLength(1);
  });
});

describe('snapshot compatibility', () => {
  it('loads old snapshots without admission receipts or run events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-contracts-'));
    const registry = new RunRegistry(dir);
    const run = registry.create('legacy compatible', 'foreground', [child()]);
    delete run.runEvents;
    delete run.children[0]!.admissionReceipt;
    run.status = 'completed';
    run.completedAt = run.createdAt + 1;
    writeFileSync(join(dir, `${run.runId}.json`), JSON.stringify(run));

    const loaded = new RunRegistry(dir).resolve(run.runId);
    expect(loaded.runEvents).toBeUndefined();
    expect(loaded.children[0]?.admissionReceipt).toBeUndefined();
    expect(readdirSync(dir)).toContain(`${run.runId}.json`);
  });
});

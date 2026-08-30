import { describe, expect, it } from 'vitest';
import { admissionReceipt } from '../src/admission-receipt.ts';
import { renderAdmissionReceipt, renderProvenanceTimeline } from '../src/render.ts';
import { runEvent } from '../src/run-events.ts';

describe('provenance and admission rendering', () => {
  it('renders empty, corrupt, and unknown event streams explicitly', () => {
    expect(renderProvenanceTimeline(undefined).join('\n')).toContain('no events recorded');
    expect(renderProvenanceTimeline({}).join('\n')).toContain('corrupt event stream');
    expect(renderProvenanceTimeline([{ schemaVersion: 'delegate.run-event.v2' }]).join('\n')).toContain('no readable events');

    const rendered = renderProvenanceTimeline([
      runEvent({ type: 'child.settled', at: 123, actor: 'child', childId: 'c1', reasonCode: 'delegate.future.reason', message: 'done\u001b[31m' }),
      { schemaVersion: 'delegate.run-event.v2' },
    ]).join('\n');
    expect(rendered).toContain('delegate.future.reason (unknown)');
    expect(rendered).toContain('corrupt or unsupported events omitted');
    expect(rendered).not.toContain('\u001b');
  });

  it('renders admission receipt metadata while redacting raw requested and admitted values', () => {
    expect(renderAdmissionReceipt(undefined).join('\n')).toContain('no receipt recorded');
    expect(renderAdmissionReceipt({ schemaVersion: 'wrong' }).join('\n')).toContain('corrupt or unsupported receipt');

    const receipt = admissionReceipt({
      receiptId: 'receipt-1',
      at: 123,
      decision: 'accepted',
      message: 'accepted\u001b[31m with narrowing',
      intent: 'secret parent prompt /Users/me/private',
      execution: 'foreground',
      taskId: 'task-1',
      requested: { taskCount: 2, capabilities: { allowedPaths: ['/Users/me/private'], modelPolicy: 'secret-policy' } },
      admitted: { taskCount: 1, grant: { mutation: 'none', tools: ['read'], worktree: false, timeoutMs: 1, maxTokens: 2, maxCostUsd: 3, refusedTools: [] } },
      changes: [{
        field: 'capabilities.allowedPaths',
        reasonCode: 'delegate.capability.paths_narrowed',
        requested: ['/Users/me/private'],
        admitted: ['src'],
        message: 'policy narrowed',
      }],
    });

    const rendered = renderAdmissionReceipt(receipt).join('\n');
    expect(rendered).toContain('admission · accepted');
    expect(rendered).toContain('taskCount 2 → 1');
    expect(rendered).toContain('[redacted array:1] → [redacted array:1]');
    expect(rendered).not.toContain('/Users/me/private');
    expect(rendered).not.toContain('secret parent prompt');
    expect(rendered).not.toContain('\u001b');
  });
});

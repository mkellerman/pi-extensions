import { describe, expect, it } from 'vitest';
import { ADMISSION_RECEIPT_SCHEMA_VERSION } from '../src/admission-receipt.ts';
import { admit, AdmissionRefusalError, type AdmissionRequest } from '../src/admission.ts';
import type { CapabilityGrant } from '../src/types.ts';

const parentGrant: CapabilityGrant = {
  mutation: 'worktree',
  tools: ['read', 'bash'],
  worktree: true,
  timeoutMs: 10_000,
  maxTokens: 20_000,
  maxCostUsd: 1,
  refusedTools: [],
  allowedPaths: ['src'],
  readRoots: ['fixtures'],
  searchRoots: ['src'],
};

function refusalOf(request: AdmissionRequest): AdmissionRefusalError {
  try {
    admit(request);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AdmissionRefusalError);
    return error as AdmissionRefusalError;
  }
  throw new Error('expected admission refusal');
}

describe('admission receipts', () => {
  it('adds accepted admission and task receipt data without changing admitted task behavior', () => {
    const admission = admit({
      intent: ' ship it ',
      execution: 'foreground',
      tasks: [{ id: ' one ', label: ' First ', task: ' do work ', capabilities: { mutation: 'none' } }],
    });

    expect(admission).toMatchObject({ intent: 'ship it', execution: 'foreground' });
    expect(admission.admissionReceipt).toMatchObject({
      schemaVersion: ADMISSION_RECEIPT_SCHEMA_VERSION,
      receiptId: 'admission',
      decision: 'accepted',
      intent: 'ship it',
      execution: 'foreground',
      admitted: { taskCount: 1 },
    });
    expect(admission.tasks[0]).toMatchObject({ id: 'one', label: 'First', task: 'do work', grant: { mutation: 'none' } });
    expect(admission.tasks[0]?.admissionReceipt).toMatchObject({ decision: 'accepted', taskId: 'one', admitted: { taskCount: 1 } });
  });

  it('records deterministic narrowing changes for tools, mutation, roots, and budgets', () => {
    const admission = admit({
      intent: 'narrow',
      tasks: [{
        id: 'narrowed',
        task: 'work',
        capabilities: {
          mutation: 'shared',
          tools: ['read', 'bash', 'edit', 'write', 'unknown'],
          timeoutMs: 60_000,
          maxTokens: 100_000,
          maxCostUsd: 5,
          allowedPaths: ['src', 'outside'],
          readRoots: ['src/a', 'outside/file'],
          searchRoots: ['src/b', 'elsewhere'],
        },
      }],
    }, parentGrant);

    expect(admission.tasks[0]?.grant).toMatchObject({
      mutation: 'worktree',
      tools: ['read', 'bash'],
      timeoutMs: 10_000,
      maxTokens: 20_000,
      maxCostUsd: 1,
      allowedPaths: ['src'],
      readRoots: ['src/a'],
      searchRoots: ['src/b'],
    });
    expect(admission.tasks[0]?.grant.refusedTools).toEqual(['unknown', 'edit', 'write']);
    expect(admission.tasks[0]?.admissionReceipt.changes.map((change) => [change.field, change.reasonCode])).toEqual([
      ['capabilities.mutation', 'delegate.capability.mutation_narrowed'],
      ['capabilities.tools', 'delegate.capability.tools_narrowed'],
      ['capabilities.timeoutMs', 'delegate.capability.timeout_narrowed'],
      ['capabilities.maxTokens', 'delegate.capability.tokens_narrowed'],
      ['capabilities.maxCostUsd', 'delegate.capability.cost_narrowed'],
      ['capabilities.allowedPaths', 'delegate.capability.paths_narrowed'],
      ['capabilities.readRoots', 'delegate.capability.paths_narrowed'],
      ['capabilities.searchRoots', 'delegate.capability.paths_narrowed'],
    ]);
    expect(admission.admissionReceipt.changes).toEqual(admission.tasks[0]?.admissionReceipt.changes);
  });

  it('refuses invalid shared mutation start mode with structured receipt data', () => {
    const error = refusalOf({
      intent: 'shared background',
      execution: 'background',
      tasks: [{ id: 'writer', task: 'write', capabilities: { mutation: 'shared', tools: ['write'] } }],
    });

    expect(error.message).toMatch(/shared mutation requires/);
    expect(error.receipt).toMatchObject({
      decision: 'refused',
      reasonCode: 'delegate.admission.shared_mutation_requires_foreground_singleton',
      reasonKnown: true,
      taskId: 'writer',
      requested: { execution: 'background', taskCount: 1 },
      admitted: { taskCount: 0 },
    });
  });

  it('refuses too many tasks with a receipt', () => {
    const error = refusalOf({
      intent: 'too many',
      tasks: Array.from({ length: 9 }, (_, index) => ({ id: `t${index}`, task: 'work' })),
    });

    expect(error.message).toBe('at most 8 tasks are allowed');
    expect(error.receipt).toMatchObject({ decision: 'refused', reasonCode: 'delegate.admission.too_many_tasks', requested: { taskCount: 9 } });
  });

  it('refuses invalid start conditions with structured reason codes', () => {
    expect(refusalOf({ intent: ' ', tasks: [{ task: 'work' }] }).receipt.reasonCode).toBe('delegate.admission.intent_required');
    expect(refusalOf({ intent: 'x', tasks: [] }).receipt.reasonCode).toBe('delegate.admission.tasks_required');
    expect(refusalOf({ intent: 'x', tasks: [{ id: 'empty', task: ' ' }] }).receipt).toMatchObject({ reasonCode: 'delegate.admission.task_empty', taskId: 'empty' });
    expect(refusalOf({ intent: 'x', tasks: [{ id: 'dup', task: 'a' }, { id: 'dup', task: 'b' }] }).receipt).toMatchObject({ reasonCode: 'delegate.admission.duplicate_task_id', taskId: 'dup' });
  });
});

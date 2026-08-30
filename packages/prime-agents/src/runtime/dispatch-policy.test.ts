import { describe, expect, it } from 'vitest';
import { admissionCounts, partitionDispatchTasks, wantsSharedTreeMutation } from './dispatch-policy.js';

describe('dispatch mutation policy', () => {
  it('treats omitted inherited tools as potentially mutating', () => {
    expect(wantsSharedTreeMutation({})).toBe(true);
    expect(partitionDispatchTasks([{}]).refused[0]?.reason).toBe('mutation_declaration_required');
  });

  it('keeps explicit read-only and worktree tasks parallel eligible', () => {
    const readOnly = { tools: ['read'] };
    const isolated = { worktree: true };
    expect(partitionDispatchTasks([readOnly, isolated])).toMatchObject({ runnable: [readOnly, isolated], mutating: [], refused: [] });
  });

  it('serializes declared foreground shared mutation', () => {
    const task = { tools: ['write'], allowTreeMutation: true };
    expect(partitionDispatchTasks([task]).mutating).toEqual([task]);
  });

  it('refuses background shared mutation instead of silently blocking', () => {
    const task = { tools: ['write'], allowTreeMutation: true, background: true };
    expect(partitionDispatchTasks([task]).refused[0]?.reason).toBe('background_shared_mutation');
  });

  it('reports only accepted tasks and queues serialized mutation', () => {
    expect(admissionCounts(2, 1, 1, 4)).toEqual({ accepted: 3, canStartNow: 2, queued: 1 });
    expect(admissionCounts(2, 0, 4, 4)).toEqual({ accepted: 2, canStartNow: 0, queued: 2 });
  });
});

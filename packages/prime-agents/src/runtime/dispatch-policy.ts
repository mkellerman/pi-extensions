export interface DispatchPolicyTask {
  tools?: string[] | undefined;
  worktree?: boolean | undefined;
  allowTreeMutation?: boolean | undefined;
  background?: boolean | undefined;
}

export type DispatchRefusalReason = 'mutation_declaration_required' | 'background_shared_mutation';

export interface DispatchRefusal<T> {
  task: T;
  reason: DispatchRefusalReason;
}

const TREE_MUTATING_TOOLS = new Set(['edit', 'write', 'bash']);

/** Omitted tools inherit pi defaults, which include bash/edit/write. */
export function wantsSharedTreeMutation(task: DispatchPolicyTask): boolean {
  if (task.worktree) return false;
  if (task.tools === undefined) return true;
  return task.tools.some((tool) => TREE_MUTATING_TOOLS.has(tool));
}

export function partitionDispatchTasks<T extends DispatchPolicyTask>(tasks: T[]): {
  runnable: T[];
  mutating: T[];
  refused: Array<DispatchRefusal<T>>;
} {
  const runnable: T[] = [];
  const mutating: T[] = [];
  const refused: Array<DispatchRefusal<T>> = [];
  for (const task of tasks) {
    if (!wantsSharedTreeMutation(task)) {
      runnable.push(task);
      continue;
    }
    if (task.background) {
      refused.push({ task, reason: 'background_shared_mutation' });
      continue;
    }
    if (task.allowTreeMutation === true) mutating.push(task);
    else refused.push({ task, reason: 'mutation_declaration_required' });
  }
  return { runnable, mutating, refused };
}

export function admissionCounts(
  runnableCount: number,
  mutatingCount: number,
  activeCount: number,
  maxParallel: number,
): { accepted: number; canStartNow: number; queued: number } {
  const accepted = runnableCount + mutatingCount;
  const available = Math.max(0, maxParallel - activeCount);
  // Shared-tree mutation is serialized after the parallel batch and is therefore queued.
  const canStartNow = Math.min(runnableCount, available);
  return { accepted, canStartNow, queued: accepted - canStartNow };
}

import { DEFAULT_PARENT_GRANT, grantCapabilities, narrowCapabilities } from './capabilities.js';
import type { CapabilityGrant } from './types.js';
import { MAX_DELEGATE_TASKS, type DelegateTask, type ExecutionMode } from './types.js';

export interface AdmissionRequest {
  intent: string;
  execution?: ExecutionMode;
  tasks: DelegateTask[];
}

export interface AdmittedTask extends DelegateTask {
  id: string;
  label: string;
  grant: ReturnType<typeof grantCapabilities>;
}

export interface Admission {
  intent: string;
  execution: ExecutionMode;
  tasks: AdmittedTask[];
}

export function admit(request: AdmissionRequest, parentGrant: CapabilityGrant = DEFAULT_PARENT_GRANT): Admission {
  const intent = request.intent?.trim();
  if (!intent) throw new Error('intent is required');
  if (!Array.isArray(request.tasks) || request.tasks.length === 0) throw new Error('at least one task is required');
  if (request.tasks.length > MAX_DELEGATE_TASKS) throw new Error(`at most ${MAX_DELEGATE_TASKS} tasks are allowed`);

  const seen = new Set<string>();
  const tasks = request.tasks.map((task, index): AdmittedTask => {
    if (!task.task?.trim()) throw new Error(`task ${index + 1} is empty`);
    const rawId = (task.id?.trim() || `task-${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 64);
    const id = /[a-zA-Z0-9]/.test(rawId) ? rawId : `task-${index + 1}`;
    if (seen.has(id)) throw new Error(`duplicate task id: ${id}`);
    seen.add(id);
    return {
      ...task,
      id,
      label: task.label?.trim() || id,
      task: task.task.trim(),
      grant: narrowCapabilities(parentGrant, grantCapabilities(task.capabilities)),
    };
  });

  const shared = tasks.filter((task) => task.grant.mutation === 'shared');
  const execution = request.execution ?? 'foreground';
  if (shared.length > 0 && (tasks.length !== 1 || execution !== 'foreground')) {
    throw new Error('shared mutation requires exactly one foreground task; use worktree for parallel writers');
  }
  return { intent, execution, tasks };
}

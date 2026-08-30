import { DEFAULT_PARENT_GRANT, capabilityChanges, grantCapabilities, narrowCapabilities } from './capabilities.js';
import { admissionReceipt, type AdmissionReceipt } from './admission-receipt.js';
import type { AdmissionRefusalReasonCode } from './reason-codes.js';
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
  admissionReceipt: AdmissionReceipt;
}

export interface Admission {
  intent: string;
  execution: ExecutionMode;
  tasks: AdmittedTask[];
  admissionReceipt: AdmissionReceipt;
}

export class AdmissionRefusalError extends Error {
  readonly receipt: AdmissionReceipt;

  constructor(message: string, receipt: AdmissionReceipt) {
    super(message);
    this.name = 'AdmissionRefusalError';
    this.receipt = receipt;
  }
}

function receiptId(taskId?: string): string {
  return taskId ? `admission-${taskId}` : 'admission';
}

function refusal(message: string, reasonCode: AdmissionRefusalReasonCode, request: AdmissionRequest, extra: { taskId?: string; taskCount?: number; capabilities?: unknown } = {}): never {
  throw new AdmissionRefusalError(message, admissionReceipt({
    receiptId: receiptId(extra.taskId),
    decision: 'refused',
    reasonCode,
    message,
    intent: request.intent,
    execution: request.execution,
    taskId: extra.taskId,
    requested: {
      execution: request.execution,
      taskCount: extra.taskCount ?? (Array.isArray(request.tasks) ? request.tasks.length : undefined),
      capabilities: extra.capabilities,
    },
    admitted: { taskCount: 0 },
  }));
}

export function admit(request: AdmissionRequest, parentGrant: CapabilityGrant = DEFAULT_PARENT_GRANT): Admission {
  const intent = request.intent?.trim();
  if (!intent) refusal('intent is required', 'delegate.admission.intent_required', request);
  if (!Array.isArray(request.tasks) || request.tasks.length === 0) refusal('at least one task is required', 'delegate.admission.tasks_required', request, { taskCount: 0 });
  if (request.tasks.length > MAX_DELEGATE_TASKS) refusal(`at most ${MAX_DELEGATE_TASKS} tasks are allowed`, 'delegate.admission.too_many_tasks', request);

  const execution = request.execution ?? 'foreground';

  const seen = new Set<string>();
  const tasks = request.tasks.map((task, index): AdmittedTask => {
    if (!task.task?.trim()) refusal(`task ${index + 1} is empty`, 'delegate.admission.task_empty', request, { taskId: task.id, capabilities: task.capabilities });
    const rawId = (task.id?.trim() || `task-${index + 1}`).replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 64);
    const id = /[a-zA-Z0-9]/.test(rawId) ? rawId : `task-${index + 1}`;
    if (seen.has(id)) refusal(`duplicate task id: ${id}`, 'delegate.admission.duplicate_task_id', request, { taskId: id, capabilities: task.capabilities });
    seen.add(id);
    const requestedGrant = grantCapabilities(task.capabilities);
    const grant = narrowCapabilities(parentGrant, requestedGrant);
    const changes = capabilityChanges(requestedGrant, grant);
    return {
      ...task,
      id,
      label: task.label?.trim() || id,
      task: task.task.trim(),
      grant,
      admissionReceipt: admissionReceipt({
        receiptId: receiptId(id),
        decision: 'accepted',
        intent,
        execution,
        taskId: id,
        requested: { execution: request.execution, capabilities: task.capabilities, taskCount: 1 },
        admitted: { execution, grant, taskCount: 1 },
        changes,
      }),
    };
  });

  const shared = tasks.filter((task) => task.grant.mutation === 'shared');
  if (shared.length > 0 && (tasks.length !== 1 || execution !== 'foreground')) {
    refusal('shared mutation requires exactly one foreground task; use worktree for parallel writers', 'delegate.admission.shared_mutation_requires_foreground_singleton', request, { taskId: shared[0]?.id, capabilities: shared[0]?.capabilities });
  }
  return {
    intent,
    execution,
    tasks,
    admissionReceipt: admissionReceipt({
      receiptId: 'admission',
      decision: 'accepted',
      intent,
      execution,
      requested: { execution: request.execution, taskCount: request.tasks.length },
      admitted: { execution, taskCount: tasks.length },
      changes: tasks.flatMap((task) => task.admissionReceipt.changes),
    }),
  };
}

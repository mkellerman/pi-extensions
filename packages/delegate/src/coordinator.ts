import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { RunRegistry } from './lifecycle.js';
import type { DelegateRunSnapshot, DelegateTask, SharedBudgetRequest } from './types.js';

export type DelegateToolContent = { type: 'text'; text: string };
export interface DelegateToolResult {
  content: DelegateToolContent[];
  details: unknown;
}

export type DelegateToolParams = {
  action?: unknown;
  intent?: unknown;
  execution?: unknown;
  tasks?: unknown;
  sharedBudget?: unknown;
  maxTotalTokens?: unknown;
  maxTotalCostUsd?: unknown;
  runId?: unknown;
  childId?: unknown;
};

export type DelegateToolUpdate = (value: DelegateToolResult) => void;

export interface DelegateChildControllerEntry {
  controller: AbortController;
  ownerSession?: string;
}

export interface DelegateCoordinatorDependencies {
  registry: RunRegistry;
  controllers: Map<string, DelegateChildControllerEntry>;
  startRun(intent: string, execution: 'foreground' | 'background' | undefined, tasks: DelegateTask[], sharedBudget: SharedBudgetRequest | undefined, signal: AbortSignal | undefined, ctx: ExtensionContext, update?: (snapshot: DelegateRunSnapshot) => void): Promise<DelegateRunSnapshot>;
  publicSnapshot(run: DelegateRunSnapshot): DelegateRunSnapshot;
  publishDelegateState(ownerSession?: string, force?: boolean): void;
}

export function delegateToolResult(text: string, details: unknown = {}): DelegateToolResult {
  return { content: [{ type: 'text', text }], details };
}

export class DelegateCoordinator {
  constructor(private readonly deps: DelegateCoordinatorDependencies) {}

  async execute(params: DelegateToolParams, signal: AbortSignal | undefined, update: DelegateToolUpdate | undefined, ctx: ExtensionContext): Promise<DelegateToolResult> {
    try {
      if (params.action === 'start') {
        const run = await this.deps.startRun(
          typeof params.intent === 'string' ? params.intent : '',
          params.execution === 'foreground' || params.execution === 'background' ? params.execution : undefined,
          (Array.isArray(params.tasks) ? params.tasks : []) as DelegateTask[],
          {
            ...((params.sharedBudget ?? {}) as SharedBudgetRequest),
            ...(typeof params.maxTotalTokens === 'number' ? { maxTotalTokens: params.maxTotalTokens } : {}),
            ...(typeof params.maxTotalCostUsd === 'number' ? { maxTotalCostUsd: params.maxTotalCostUsd } : {}),
          },
          signal,
          ctx,
          (snapshot) => update?.({
            content: [{ type: 'text', text: `Delegating ${snapshot.children.filter((child) => child.status !== 'running' && child.status !== 'queued').length}/${snapshot.children.length}` }],
            details: { ...snapshot, action: 'start' },
          }),
        );
        const message = run.execution === 'background'
          ? `Delegation admitted: ${run.runId} (${run.children.length} children). Use delegate action=status or result.`
          : JSON.stringify(this.deps.publicSnapshot(run), null, 2);
        return delegateToolResult(message, this.deps.publicSnapshot(run));
      }
      if (!params.runId) return delegateToolResult('runId is required');
      const run = this.deps.registry.resolve(String(params.runId));
      const currentSession = ctx.sessionManager.getSessionFile();
      if (run.ownerSession && (!currentSession || run.ownerSession !== currentSession)) {
        return delegateToolResult('Delegation run belongs to another session.');
      }
      if (params.action === 'cancel') {
        const childId = typeof params.childId === 'string' ? params.childId : undefined;
        const selected = childId ? run.children.filter((child) => child.childId === childId) : run.children;
        if (selected.length === 0) return delegateToolResult(`child not found: ${childId}`);
        const targets = selected.filter((child) => (child.status === 'running' || child.status === 'queued') && this.deps.controllers.has(child.childId));
        if (targets.length === 0) return delegateToolResult('No selected children are still cancellable.', this.deps.publicSnapshot(run));
        for (const child of targets) {
          child.status = 'cancelled';
          child.error = 'Cancellation requested.';
          this.deps.controllers.get(child.childId)!.controller.abort();
        }
        this.deps.registry.settle(run);
        this.deps.publishDelegateState(run.ownerSession);
        return delegateToolResult(`Cancellation requested for ${targets.length} child${targets.length === 1 ? '' : 'ren'}.`, this.deps.publicSnapshot(run));
      }
      const snapshot = this.deps.publicSnapshot(run);
      if (params.action === 'result' && run.status === 'running') {
        return delegateToolResult(`Delegation ${run.runId} is still running.`, snapshot);
      }
      return delegateToolResult(JSON.stringify(snapshot, null, 2), snapshot);
    } catch (error) {
      return delegateToolResult(`Delegate error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

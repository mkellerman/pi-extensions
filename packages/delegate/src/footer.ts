import type { DelegateRunSnapshot, DelegateRunStatus, ExecutionMode, UsageSnapshot } from './types.js';

export const DELEGATE_STATE_EVENT = 'delegate:state' as const;
export const DELEGATE_STATE_REQUEST_EVENT = 'delegate:state:request' as const;
export const DELEGATE_STATE_SCHEMA_VERSION = 'delegate.state.v1' as const;

export interface DelegateFooterRunSnapshot {
  runId: string;
  status: DelegateRunStatus;
  execution: ExecutionMode;
  queuedChildren: number;
  runningChildren: number;
  settledChildren: number;
  totalChildren: number;
  usage?: {
    totalTokens: number;
    costUsd?: number;
  };
  budget?: {
    tokenPercent?: number;
    costPercent?: number;
  };
  lastActivityAt?: number;
}

export interface DelegateStateSnapshot {
  schemaVersion: typeof DELEGATE_STATE_SCHEMA_VERSION;
  ownerSession: string;
  activeRuns: number;
  queuedChildren: number;
  runningChildren: number;
  settledChildren: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    costUsd?: number;
  };
  budget: {
    tokenPercent?: number;
    costPercent?: number;
  };
  lastActivityAt?: number;
  runs: DelegateFooterRunSnapshot[];
}

export interface DelegateStateRequest {
  ownerSession: string;
  reply(snapshot: DelegateStateSnapshot): void;
}

export interface DelegateFooterEventBus {
  emit(event: typeof DELEGATE_STATE_EVENT, snapshot: DelegateStateSnapshot): void;
  on(event: typeof DELEGATE_STATE_REQUEST_EVENT, handler: (value: unknown) => void): void;
}

export interface DelegateFooterCoordinator {
  publish(ownerSession: string | undefined, force?: boolean): void;
  setActiveOwnerSession(ownerSession: string | undefined): void;
  handleStateRequest(value: unknown): void;
}

function childCounts(run: DelegateRunSnapshot) {
  const queuedChildren = run.children.filter((child) => child.status === 'queued').length;
  const runningChildren = run.children.filter((child) => child.status === 'running').length;
  return { queuedChildren, runningChildren, settledChildren: run.children.length - queuedChildren - runningChildren };
}

function addUsage(target: Required<Omit<UsageSnapshot, 'cost'>> & { cost?: number }, usage: UsageSnapshot | undefined): void {
  if (!usage) return;
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  target.cacheReadTokens += usage.cacheReadTokens ?? 0;
  target.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
  target.totalTokens += usage.totalTokens;
  if (typeof usage.cost === 'number') target.cost = (target.cost ?? 0) + usage.cost;
}

/** Build a bounded, prompt-free snapshot suitable for status bars and footers. */
export function buildDelegateStateSnapshot(ownerSession: string, allRuns: DelegateRunSnapshot[]): DelegateStateSnapshot {
  const owned = allRuns.filter((run) => run.ownerSession === ownerSession).sort((left, right) => right.createdAt - left.createdAt);
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, cost: undefined as number | undefined };
  let queuedChildren = 0;
  let runningChildren = 0;
  let settledChildren = 0;
  let lastActivityAt: number | undefined;
  let tokenPercent: number | undefined;
  let costPercent: number | undefined;
  const runs = owned.map((run): DelegateFooterRunSnapshot => {
    const counts = childCounts(run);
    queuedChildren += counts.queuedChildren;
    runningChildren += counts.runningChildren;
    settledChildren += counts.settledChildren;
    addUsage(usage, run.usage);
    if (run.lastActivityAt !== undefined) lastActivityAt = Math.max(lastActivityAt ?? 0, run.lastActivityAt);
    if (run.budget?.tokenPercent !== undefined) tokenPercent = Math.max(tokenPercent ?? 0, run.budget.tokenPercent);
    if (run.budget?.costPercent !== undefined) costPercent = Math.max(costPercent ?? 0, run.budget.costPercent);
    return {
      runId: run.runId,
      status: run.status,
      execution: run.execution,
      ...counts,
      totalChildren: run.children.length,
      ...(run.usage ? { usage: { totalTokens: run.usage.totalTokens, ...(typeof run.usage.cost === 'number' ? { costUsd: run.usage.cost } : {}) } } : {}),
      ...(run.budget ? { budget: { ...(run.budget.tokenPercent !== undefined ? { tokenPercent: run.budget.tokenPercent } : {}), ...(run.budget.costPercent !== undefined ? { costPercent: run.budget.costPercent } : {}) } } : {}),
      ...(run.lastActivityAt !== undefined ? { lastActivityAt: run.lastActivityAt } : {}),
    };
  });
  return {
    schemaVersion: DELEGATE_STATE_SCHEMA_VERSION,
    ownerSession,
    activeRuns: owned.filter((run) => run.status === 'running').length,
    queuedChildren,
    runningChildren,
    settledChildren,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      totalTokens: usage.totalTokens,
      ...(usage.cost !== undefined ? { costUsd: usage.cost } : {}),
    },
    budget: {
      ...(tokenPercent !== undefined ? { tokenPercent } : {}),
      ...(costPercent !== undefined ? { costPercent } : {}),
    },
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    runs,
  };
}

export function createDelegateFooterCoordinator(events: DelegateFooterEventBus, listRuns: () => DelegateRunSnapshot[]): DelegateFooterCoordinator {
  const published = new Map<string, string>();
  let activeOwnerSession: string | undefined;

  const publish = (ownerSession: string | undefined, force = false) => {
    if (!ownerSession) return; // fail closed: footer integration is session-scoped
    const snapshot = buildDelegateStateSnapshot(ownerSession, listRuns());
    const fingerprint = JSON.stringify(snapshot);
    if (!force && published.get(ownerSession) === fingerprint) return;
    published.set(ownerSession, fingerprint);
    events.emit(DELEGATE_STATE_EVENT, snapshot);
  };

  const handleStateRequest = (value: unknown) => {
    const request = value as Partial<DelegateStateRequest>;
    if (typeof request.ownerSession !== 'string' || request.ownerSession !== activeOwnerSession || typeof request.reply !== 'function') return;
    request.reply(buildDelegateStateSnapshot(request.ownerSession, listRuns()));
  };

  events.on(DELEGATE_STATE_REQUEST_EVENT, handleStateRequest);

  return {
    publish,
    setActiveOwnerSession: (ownerSession) => { activeOwnerSession = ownerSession; },
    handleStateRequest,
  };
}

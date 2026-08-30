import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeAdmissionReceipt } from './admission-receipt.js';
import { normalizeRunEvent, normalizeRunEvents, RUN_EVENT_LIMITS, runEvent, type RunEvent, type RunEventInput } from './run-events.js';
import { steeringEvent, type SteeringEventInput } from './steering.js';
import { aggregateAccountedTokens } from './token-accounting.js';
import type { BudgetSnapshot, ChildSnapshot, DelegateRunSnapshot, ExecutionMode, EvidencePacket, SteeringEvent, UsageSnapshot } from './types.js';
import { EVIDENCE_SCHEMA_VERSION, STEERING_EVENT_SCHEMA_VERSION } from './types.js';

function validRun(value: unknown): value is DelegateRunSnapshot {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<DelegateRunSnapshot>;
  return typeof row.runId === 'string' && typeof row.intent === 'string' && Array.isArray(row.children) && typeof row.createdAt === 'number';
}

function cloneRun(run: DelegateRunSnapshot): DelegateRunSnapshot {
  return JSON.parse(JSON.stringify(run)) as DelegateRunSnapshot;
}

export const STEERING_PROVENANCE_LIMITS = {
  events: 128,
} as const;

export type PersistedSteeringEvent = SteeringEvent & { readonly revision: number };
export type SteeringProvenanceRunSnapshot = DelegateRunSnapshot & {
  steeringRevision?: number;
  steeringEvents?: PersistedSteeringEvent[];
};

function safeSteeringRevision(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function withSteeringProvenance(run: DelegateRunSnapshot): SteeringProvenanceRunSnapshot {
  return run as SteeringProvenanceRunSnapshot;
}

function normalizeSteeringEvent(value: unknown): PersistedSteeringEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (row.schemaVersion !== STEERING_EVENT_SCHEMA_VERSION || typeof row.type !== 'string') return undefined;
  const receipt = normalizeAdmissionReceipt(row.receipt);
  const revision = safeSteeringRevision(row.revision);
  if (revision <= 0) return undefined;
  const event = steeringEvent({
    eventId: typeof row.eventId === 'string' ? row.eventId : undefined,
    requestId: typeof row.requestId === 'string' ? row.requestId : 'steering',
    childId: typeof row.childId === 'string' ? row.childId : 'child',
    at: typeof row.at === 'number' ? row.at : undefined,
    type: row.type,
    messagePreview: typeof row.messagePreview === 'string' ? row.messagePreview : undefined,
    reasonCode: typeof row.reasonCode === 'string' ? row.reasonCode : undefined,
    ...(receipt ? { receipt } : {}),
  });
  return { ...event, revision };
}

export function normalizeSteeringEvents(value: unknown): PersistedSteeringEvent[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(-STEERING_PROVENANCE_LIMITS.events)
    .map(normalizeSteeringEvent)
    .filter((event): event is PersistedSteeringEvent => Boolean(event));
}

function compactSteeringEvents(events: readonly PersistedSteeringEvent[]): PersistedSteeringEvent[] {
  return events.slice(-STEERING_PROVENANCE_LIMITS.events);
}

export function currentSteeringRevision(run: DelegateRunSnapshot): number {
  const provenance = withSteeringProvenance(run);
  const eventRevision = normalizeSteeringEvents(provenance.steeringEvents).reduce((max, event) => Math.max(max, event.revision), 0);
  return Math.max(safeSteeringRevision(provenance.steeringRevision), eventRevision);
}

function normalizePersistedRun(run: DelegateRunSnapshot): DelegateRunSnapshot {
  const next = cloneRun(run);
  if ('runEvents' in next) {
    const events = Array.isArray(next.runEvents) ? compactRunEvents(next.runEvents) : [];
    if (events.length > 0) next.runEvents = events;
    else delete next.runEvents;
  }
  const provenance = withSteeringProvenance(next);
  if ('steeringEvents' in provenance) {
    const events = normalizeSteeringEvents(provenance.steeringEvents);
    if (events.length > 0) provenance.steeringEvents = compactSteeringEvents(events);
    else delete provenance.steeringEvents;
  }
  const revision = currentSteeringRevision(provenance);
  if (revision > 0) provenance.steeringRevision = revision;
  else delete provenance.steeringRevision;
  return next;
}

function isTerminalEvent(event: RunEvent): boolean {
  return event.type === 'child.settled'
    || event.type === 'evidence.validated'
    || event.type === 'run.cancelled'
    || event.type === 'run.settled'
    || event.type === 'run.recovered'
    || event.type.endsWith('.settled')
    || event.type.endsWith('.cancelled')
    || event.type.endsWith('.completed')
    || event.type.endsWith('.failed')
    || event.type.endsWith('.blocked');
}

function isPolicySignificantEvent(event: RunEvent): boolean {
  return event.type.startsWith('admission.')
    || event.type.startsWith('budget.')
    || event.type.startsWith('policy.')
    || event.type === 'run.detached'
    || event.reasonCode?.startsWith('delegate.admission.') === true
    || event.reasonCode?.startsWith('delegate.capability.') === true
    || event.reasonCode?.startsWith('delegate.budget.') === true
    || event.reasonCode === 'delegate.ownership.refused'
    || event.reasonCode === 'delegate.cancellation.requested';
}

export function compactRunEvents(events: readonly RunEvent[]): RunEvent[] {
  const normalized = events
    .map(normalizeRunEvent)
    .filter((event): event is RunEvent => Boolean(event))
    .map((event, index) => ({ ...event, sequence: index }));
  if (normalized.length <= RUN_EVENT_LIMITS.events) return normalized;

  const significant = normalized.filter((event) => isTerminalEvent(event) || isPolicySignificantEvent(event));
  const significantKeep = significant.slice(-RUN_EVENT_LIMITS.events);
  const significantSequences = new Set(significantKeep.map((event) => event.sequence));
  const roomForRecentRoutine = Math.max(0, RUN_EVENT_LIMITS.events - significantKeep.length);
  const recentRoutine = normalized
    .filter((event) => !significantSequences.has(event.sequence))
    .slice(-roomForRecentRoutine);

  return [...significantKeep, ...recentRoutine]
    .sort((a, b) => a.at === b.at ? a.sequence - b.sequence : a.at - b.at)
    .map((event, index) => ({ ...event, sequence: index }));
}

function appendLifecycleEvent(run: DelegateRunSnapshot, input: Omit<RunEventInput, 'sequence'>): void {
  const normalized = normalizeRunEvents(run.runEvents ?? []);
  const next = runEvent({ ...input, sequence: normalized.length === 0 ? 0 : normalized[normalized.length - 1]!.sequence + 1 });
  run.runEvents = compactRunEvents([...normalized, next]);
}

function processIsAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function reconcileAfterRestart(run: DelegateRunSnapshot): DelegateRunSnapshot {
  const next = normalizePersistedRun(run);
  if (next.status !== 'running' || processIsAlive(next.hostPid)) return next;
  const affectedChildren: string[] = [];
  for (const child of next.children) {
    if (child.status === 'queued' || child.status === 'running') {
      child.status = 'failed';
      child.error = 'Host restarted before the delegation settled.';
      affectedChildren.push(child.childId);
    }
  }
  if (affectedChildren.length === 0) return next;
  next.status = 'failed';
  next.completedAt ??= Date.now();
  appendLifecycleEvent(next, {
    at: next.completedAt,
    type: 'run.recovered',
    actor: 'runtime',
    reasonCode: 'delegate.handoff.failed',
    message: 'Recovered a running delegation whose host process was no longer alive; active children were marked failed.',
    data: { affectedChildren },
  });
  return next;
}

function sameUsage(left: UsageSnapshot | undefined, right: UsageSnapshot | undefined): boolean {
  return (left?.inputTokens ?? 0) === (right?.inputTokens ?? 0)
    && (left?.outputTokens ?? 0) === (right?.outputTokens ?? 0)
    && (left?.totalTokens ?? 0) === (right?.totalTokens ?? 0)
    && (left?.cost ?? 0) === (right?.cost ?? 0)
    && (left?.cost === undefined) === (right?.cost === undefined);
}

export function sumSnapshotUsage(children: ChildSnapshot[]): UsageSnapshot | undefined {
  let seen = false;
  const usage: UsageSnapshot = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const child of children) {
    if (!child.usage) continue;
    seen = true;
    usage.inputTokens += child.usage.inputTokens;
    usage.outputTokens += child.usage.outputTokens;
    usage.totalTokens += child.usage.totalTokens;
    if (typeof child.usage.cacheReadTokens === 'number') usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + child.usage.cacheReadTokens;
    if (typeof child.usage.cacheWriteTokens === 'number') usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + child.usage.cacheWriteTokens;
    if (typeof child.usage.cost === 'number') usage.cost = (usage.cost ?? 0) + child.usage.cost;
  }
  return seen ? usage : undefined;
}

export function reconcileSnapshotMetrics(run: DelegateRunSnapshot, now = Date.now()): boolean {
  let changed = false;
  const usage = sumSnapshotUsage(run.children);
  if (!sameUsage(run.usage, usage)) {
    if (usage) run.usage = usage;
    else delete run.usage;
    changed = true;
  }
  if (run.budget && usage) {
    const accounted = aggregateAccountedTokens(run.children, run.budget.tokenAccounting ?? 'input-output');
    run.budget.accountedTokens = accounted;
    const tokenPercent = run.budget.maxTotalTokens ? Math.min(999, (accounted / run.budget.maxTotalTokens) * 100) : undefined;
    const costPercent = run.budget.maxTotalCostUsd && typeof usage.cost === 'number' ? Math.min(999, (usage.cost / run.budget.maxTotalCostUsd) * 100) : undefined;
    if (run.budget.tokenPercent !== tokenPercent) { run.budget.tokenPercent = tokenPercent; changed = true; }
    if (run.budget.costPercent !== costPercent) { run.budget.costPercent = costPercent; changed = true; }
  }
  const elapsedMs = Math.max(0, (run.completedAt ?? now) - run.createdAt);
  const turns = run.children.reduce((sum, child) => sum + (child.turns ?? 0), 0);
  const toolCalls = run.children.reduce((sum, child) => sum + (child.toolCalls ?? 0), 0);
  const lastActivityAt = run.children.reduce<number | undefined>((latest, child) => child.lastActivityAt === undefined ? latest : Math.max(latest ?? 0, child.lastActivityAt), undefined);
  if (run.elapsedMs !== elapsedMs) { run.elapsedMs = elapsedMs; changed = true; }
  if (run.turns !== turns) { run.turns = turns; changed = true; }
  if (run.toolCalls !== toolCalls) { run.toolCalls = toolCalls; changed = true; }
  if (run.lastActivityAt !== lastActivityAt) {
    if (lastActivityAt === undefined) delete run.lastActivityAt;
    else run.lastActivityAt = lastActivityAt;
    changed = true;
  }
  return changed;
}

export function sharedBudgetExhaustionReason(run: DelegateRunSnapshot): string | undefined {
  const budget = run.budget;
  const usage = run.usage;
  if (!budget || !usage) return undefined;
  if (budget.reason) return budget.reason;
  const accounted = budget.accountedTokens ?? aggregateAccountedTokens(run.children, budget.tokenAccounting ?? 'input-output');
  if (budget.maxTotalTokens !== undefined && accounted >= budget.maxTotalTokens) {
    return `Shared token budget exhausted: ${accounted} budget-accounted tokens reached maxTotalTokens ${budget.maxTotalTokens} (${usage.totalTokens} provider-total tokens).`;
  }
  if (budget.maxTotalCostUsd !== undefined && typeof usage.cost === 'number' && usage.cost >= budget.maxTotalCostUsd) {
    return `Shared cost budget exhausted: aggregate cost $${usage.cost.toFixed(6)} reached maxTotalCostUsd $${budget.maxTotalCostUsd}.`;
  }
  return undefined;
}

export function sharedBudgetPartialEvidence(reason: string): EvidencePacket {
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    status: 'partial',
    summary: reason,
    claims: [],
    artifacts: [],
    commands: [],
    unresolved: [reason, 'Shared fan-out budget was exhausted; queued children were not admitted and active children were aborted into partial evidence.'],
  };
}

export function applySharedBudgetExhaustion(run: DelegateRunSnapshot, reason: string): number {
  if (run.budget) {
    run.budget.exhausted = true;
    run.budget.reason = reason;
  }
  let changed = 0;
  const affectedChildren: string[] = [];
  for (const child of run.children) {
    if (child.status !== 'queued' && child.status !== 'running') continue;
    child.status = 'partial';
    child.error = reason;
    child.evidence = sharedBudgetPartialEvidence(reason);
    affectedChildren.push(child.childId);
    changed++;
  }
  if (changed > 0) {
    appendLifecycleEvent(run, {
      type: 'budget.exhausted',
      actor: 'runtime',
      reasonCode: 'delegate.budget.shared_exhausted',
      message: reason,
      data: { affectedChildren },
    });
  }
  reconcileSnapshotMetrics(run);
  return changed;
}

function runFileName(runId: string): string {
  return `${runId}.json`;
}

function looksLikeJsonFile(file: string): boolean {
  return path.extname(file).toLowerCase() === '.json';
}

export class RunRegistry {
  readonly #runs = new Map<string, DelegateRunSnapshot>();
  readonly #dir?: string;
  readonly #legacyFile?: string;

  constructor(registryPath?: string) {
    if (!registryPath) return;
    if (looksLikeJsonFile(registryPath)) {
      this.#legacyFile = registryPath;
      this.#dir = path.join(path.dirname(registryPath), path.basename(registryPath, path.extname(registryPath)));
    } else {
      this.#dir = registryPath;
    }
    this.#loadFromDisk(true);
    this.#migrateLegacyFile();
  }

  #remember(run: DelegateRunSnapshot): void {
    this.#runs.set(run.runId, run);
  }

  #readRunFile(file: string, recover: boolean): DelegateRunSnapshot | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      if (!validRun(parsed)) return undefined;
      return recover ? reconcileAfterRestart(parsed) : normalizePersistedRun(parsed);
    } catch {
      return undefined;
    }
  }

  #loadFromDisk(recover = false): void {
    if (!this.#dir) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(this.#dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const run = this.#readRunFile(path.join(this.#dir, entry), recover);
      if (run) {
        this.#remember(run);
        if (recover && run.status === 'failed') this.#writeRun(run);
      }
    }
  }

  #readLegacyRuns(): DelegateRunSnapshot[] {
    if (!this.#legacyFile) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#legacyFile, 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(validRun).map(reconcileAfterRestart);
    } catch {
      return [];
    }
  }

  #migrateLegacyFile(): void {
    if (!this.#dir) return;
    const legacyRuns = this.#readLegacyRuns();
    if (legacyRuns.length === 0) return;
    for (const run of legacyRuns) {
      const file = this.#fileFor(run.runId);
      if (!file || fs.existsSync(file)) continue;
      this.#remember(run);
      this.#writeRun(run);
    }
  }

  #fileFor(runId: string): string | undefined {
    return this.#dir ? path.join(this.#dir, runFileName(runId)) : undefined;
  }

  #writeRun(run: DelegateRunSnapshot): void {
    const file = this.#fileFor(run.runId);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify(normalizePersistedRun(run), null, 2));
      fs.renameSync(tmp, file);
    } catch {
      /* persistence is best-effort; live orchestration must continue */
    }
  }

  create(intent: string, execution: ExecutionMode, children: ChildSnapshot[], ownerSession?: string, budget?: BudgetSnapshot): DelegateRunSnapshot {
    const run: DelegateRunSnapshot = {
      runId: randomUUID(), intent, execution, status: 'running', hostPid: process.pid, createdAt: Date.now(), children,
      ...(ownerSession ? { ownerSession } : {}),
      ...(budget ? { budget } : {}),
    };
    appendLifecycleEvent(run, {
      at: run.createdAt,
      type: 'run.created',
      actor: 'parent',
      message: 'Delegation run created.',
      data: { execution, childCount: children.length, sharedBudget: Boolean(budget) },
    });
    this.#remember(run);
    this.#writeRun(run);
    return run;
  }

  appendEvent(run: DelegateRunSnapshot, input: Omit<RunEventInput, 'sequence'>): RunEvent[] {
    appendLifecycleEvent(run, input);
    this.touch(run);
    return run.runEvents ?? [];
  }

  appendSteeringEvent(run: DelegateRunSnapshot, input: SteeringEventInput | SteeringEvent): PersistedSteeringEvent[] {
    const provenance = withSteeringProvenance(run);
    const current = currentSteeringRevision(run);
    const event = steeringEvent({
      eventId: input.eventId,
      requestId: input.requestId,
      childId: input.childId,
      at: input.at,
      type: input.type,
      messagePreview: input.messagePreview,
      reasonCode: input.reasonCode,
      ...(input.receipt ? { receipt: input.receipt } : {}),
    });
    const persisted: PersistedSteeringEvent = { ...event, revision: current + 1 };
    provenance.steeringRevision = persisted.revision;
    provenance.steeringEvents = compactSteeringEvents([...normalizeSteeringEvents(provenance.steeringEvents), persisted]);
    this.touch(run);
    return provenance.steeringEvents;
  }

  touch(run: DelegateRunSnapshot): void {
    this.#remember(run);
    this.#writeRun(run);
  }

  resolve(id: string): DelegateRunSnapshot {
    this.#loadFromDisk();
    const matches = [...this.#runs.values()].filter((run) => run.runId === id || run.runId.startsWith(id));
    if (matches.length === 0) throw new Error(`delegation run not found: ${id}`);
    if (matches.length > 1) throw new Error(`ambiguous delegation run prefix: ${id}`);
    return matches[0]!;
  }

  list(): DelegateRunSnapshot[] {
    this.#loadFromDisk();
    return [...this.#runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  settle(run: DelegateRunSnapshot): void {
    const statuses = run.children.map((child) => child.status);
    if (statuses.some((status) => status === 'queued' || status === 'running')) {
      run.status = 'running';
      this.touch(run);
      return;
    }
    if (statuses.every((status) => status === 'cancelled')) run.status = 'cancelled';
    else if (statuses.every((status) => status === 'completed')) run.status = 'completed';
    else if (statuses.every((status) => status === 'blocked')) run.status = 'blocked';
    else if (statuses.every((status) => status === 'failed' || status === 'blocked' || status === 'cancelled')) run.status = 'failed';
    else run.status = 'partial';
    run.completedAt ??= Date.now();
    appendLifecycleEvent(run, {
      at: run.completedAt,
      type: 'run.settled',
      actor: 'runtime',
      reasonCode: run.status === 'cancelled' ? 'delegate.cancellation.requested' : undefined,
      message: `Delegation run settled with status ${run.status}.`,
      data: { status: run.status },
    });
    this.touch(run);
  }
}

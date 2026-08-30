import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BudgetSnapshot, ChildSnapshot, DelegateRunSnapshot, ExecutionMode, EvidencePacket, UsageSnapshot } from './types.js';
import { EVIDENCE_SCHEMA_VERSION } from './types.js';

function validRun(value: unknown): value is DelegateRunSnapshot {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<DelegateRunSnapshot>;
  return typeof row.runId === 'string' && typeof row.intent === 'string' && Array.isArray(row.children) && typeof row.createdAt === 'number';
}

function cloneRun(run: DelegateRunSnapshot): DelegateRunSnapshot {
  return JSON.parse(JSON.stringify(run)) as DelegateRunSnapshot;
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
  if (run.status !== 'running' || processIsAlive(run.hostPid)) return run;
  const next = cloneRun(run);
  for (const child of next.children) {
    if (child.status === 'queued' || child.status === 'running') {
      child.status = 'failed';
      child.error = 'Host restarted before the delegation settled.';
    }
  }
  next.status = 'failed';
  next.completedAt ??= Date.now();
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
    const tokenPercent = run.budget.maxTotalTokens ? Math.min(999, (usage.totalTokens / run.budget.maxTotalTokens) * 100) : undefined;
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
  if (budget.maxTotalTokens !== undefined && usage.totalTokens >= budget.maxTotalTokens) {
    return `Shared token budget exhausted: aggregate totalTokens ${usage.totalTokens} reached maxTotalTokens ${budget.maxTotalTokens}.`;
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
  for (const child of run.children) {
    if (child.status !== 'queued' && child.status !== 'running') continue;
    child.status = 'partial';
    child.error = reason;
    child.evidence = sharedBudgetPartialEvidence(reason);
    changed++;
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
      return recover ? reconcileAfterRestart(parsed) : parsed;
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
      fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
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
    this.#remember(run);
    this.#writeRun(run);
    return run;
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
    this.touch(run);
  }
}

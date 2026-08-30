import { filterRunsForOwner } from './ownership.js';
import { short } from './render.js';
import type { ChildSnapshot, DelegateRunSnapshot } from './types.js';

export type BrowserFailureClass = 'none' | 'admission' | 'ownership' | 'timeout' | 'child-budget' | 'shared-budget' | 'evidence' | 'cancellation' | 'handoff' | 'unknown';
export type BrowserBudgetCause = 'none' | 'child-token' | 'child-cost' | 'shared-token' | 'shared-cost' | 'unknown';

export interface BrowserRunFilters {
  status?: DelegateRunSnapshot['status'] | readonly DelegateRunSnapshot['status'][];
  /**
   * Optional subset filter applied after fail-closed upstream ownership filtering.
   * A missing owner matches only legacy ownerless runs; it never grants cross-session visibility.
   */
  owner?: string | readonly string[];
  failureClass?: BrowserFailureClass | readonly BrowserFailureClass[];
  budgetCause?: BrowserBudgetCause | readonly BrowserBudgetCause[];
}

export interface BrowserRunSummaryOptions {
  metrics?: string[];
  intentWidth?: number;
}

export interface ForegroundControlRecord {
  run: DelegateRunSnapshot;
  ownerSession?: string;
  createdAt: number;
  detach: () => void;
}

function allowed<T extends string>(filter: T | readonly T[] | undefined): Set<T> | undefined {
  if (filter === undefined) return undefined;
  return new Set(Array.isArray(filter) ? filter : [filter]);
}

function childFailureSignals(child: ChildSnapshot): string[] {
  return [child.error, child.evidence?.summary, ...(child.evidence?.unresolved ?? [])].filter((value): value is string => Boolean(value));
}

function textIncludesAny(values: readonly string[], patterns: readonly RegExp[]): boolean {
  return values.some((value) => patterns.some((pattern) => pattern.test(value)));
}

export function classifyRunFailure(run: DelegateRunSnapshot): BrowserFailureClass {
  const reasonCodes = [
    ...(run.runEvents ?? []).map((event) => event.reasonCode),
    ...run.children.map((child) => child.admissionReceipt?.reasonCode),
  ].filter((value): value is string => Boolean(value));
  if (reasonCodes.some((code) => code.startsWith('delegate.admission.'))) return 'admission';
  if (reasonCodes.includes('delegate.ownership.refused')) return 'ownership';
  if (reasonCodes.includes('delegate.timeout.exceeded')) return 'timeout';
  if (reasonCodes.includes('delegate.budget.child_exhausted')) return 'child-budget';
  if (reasonCodes.includes('delegate.budget.shared_exhausted')) return 'shared-budget';
  if (reasonCodes.includes('delegate.evidence.validation_failed')) return 'evidence';
  if (reasonCodes.includes('delegate.cancellation.requested')) return 'cancellation';
  if (reasonCodes.includes('delegate.handoff.failed')) return 'handoff';

  const childSignals = run.children.flatMap(childFailureSignals);
  const runSignals = [run.budget?.reason, ...(run.runEvents ?? []).map((event) => event.message)].filter((value): value is string => Boolean(value));
  const signals = [...childSignals, ...runSignals];
  if (textIncludesAny(signals, [/ownership/i])) return 'ownership';
  if (textIncludesAny(signals, [/timeout|timed out/i])) return 'timeout';
  if (textIncludesAny(signals, [/shared .*budget|aggregate .*budget/i])) return 'shared-budget';
  if (textIncludesAny(signals, [/child .*budget|token budget exhausted|cost budget exhausted/i])) return 'child-budget';
  if (textIncludesAny(signals, [/evidence|schema|validation/i])) return 'evidence';
  if (textIncludesAny(signals, [/cancel/i])) return 'cancellation';
  if (textIncludesAny(signals, [/handoff|infrastructure|spawn/i])) return 'handoff';

  const failed = run.status === 'failed' || run.status === 'blocked' || run.status === 'partial'
    || run.children.some((child) => child.status === 'failed' || child.status === 'blocked' || child.status === 'partial' || child.status === 'cancelled');
  return failed ? 'unknown' : 'none';
}

export function classifyRunBudgetCause(run: DelegateRunSnapshot): BrowserBudgetCause {
  const reasonCodes = [
    ...(run.runEvents ?? []).map((event) => event.reasonCode),
    ...run.children.map((child) => child.admissionReceipt?.reasonCode),
  ].filter((value): value is string => Boolean(value));
  const signals = [
    run.budget?.reason,
    ...(run.runEvents ?? []).map((event) => event.message),
    ...run.children.flatMap(childFailureSignals),
  ].filter((value): value is string => Boolean(value));
  const shared = reasonCodes.includes('delegate.budget.shared_exhausted') || run.budget?.exhausted === true || textIncludesAny(signals, [/shared|aggregate/i]);
  const child = reasonCodes.includes('delegate.budget.child_exhausted') || textIncludesAny(signals, [/child .*budget/i]);
  if ((shared || child) && textIncludesAny(signals, [/cost|usd|\$/i])) return shared ? 'shared-cost' : 'child-cost';
  if ((shared || child) && textIncludesAny(signals, [/token/i])) return shared ? 'shared-token' : 'child-token';
  if (shared) return 'unknown';
  if (child) return 'unknown';
  return 'none';
}

export function filterRunsForBrowser(runs: readonly DelegateRunSnapshot[], filters: BrowserRunFilters = {}): DelegateRunSnapshot[] {
  const statuses = allowed(filters.status);
  const owners = allowed(filters.owner);
  const failureClasses = allowed(filters.failureClass);
  const budgetCauses = allowed(filters.budgetCause);
  return runs.filter((run) => {
    if (statuses && !statuses.has(run.status)) return false;
    if (owners && !owners.has(run.ownerSession ?? '')) return false;
    if (failureClasses && !failureClasses.has(classifyRunFailure(run))) return false;
    if (budgetCauses && !budgetCauses.has(classifyRunBudgetCause(run))) return false;
    return true;
  });
}

export function queryRunsForBrowser(runs: readonly DelegateRunSnapshot[], ownerSession?: string, filters: BrowserRunFilters = {}): DelegateRunSnapshot[] {
  return filterRunsForBrowser(filterRunsForOwner(runs, ownerSession), filters);
}

export function summarizeRunForBrowser(run: DelegateRunSnapshot, options: BrowserRunSummaryOptions = {}): string {
  const done = run.children.filter((child) => child.status !== 'running' && child.status !== 'queued').length;
  const metrics = options.metrics ?? [];
  const intentWidth = options.intentWidth ?? 48;
  return `${run.status} · ${run.execution} · ${done}/${run.children.length} · ${short(run.intent, intentWidth)}${metrics.length ? ` · ${metrics.join(' · ')}` : ''}`;
}

export function selectChildForBrowser(run: DelegateRunSnapshot, selectedChildId?: string): ChildSnapshot | undefined {
  return selectedChildId ? run.children.find((child) => child.childId === selectedChildId) ?? run.children[0] : run.children[0];
}

export function latestForegroundControlForOwner(records: ForegroundControlRecord[], ownerSession?: string): ForegroundControlRecord | undefined {
  return filterRunsForOwner(records.map((entry) => ({ ...entry, ownerSession: entry.ownerSession })), ownerSession)
    .sort((left, right) => right.createdAt - left.createdAt)[0];
}

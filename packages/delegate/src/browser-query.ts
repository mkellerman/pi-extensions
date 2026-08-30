import { filterRunsForOwner } from './ownership.js';
import { short } from './render.js';
import type { ChildSnapshot, DelegateRunSnapshot } from './types.js';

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

export function queryRunsForBrowser(runs: DelegateRunSnapshot[], ownerSession?: string): DelegateRunSnapshot[] {
  return filterRunsForOwner(runs, ownerSession);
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

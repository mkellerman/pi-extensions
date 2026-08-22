import type { RunArtifact } from '../runtime/subagents.js';

export type FleetScope = 'current' | 'all';

/**
 * Scope the operational fleet to active runs owned by the current pi session.
 * Persisted machine-wide history is available only through the explicit `all`
 * scope. A session without a persisted file cannot own persisted run records.
 */
export function scopeFleetRuns(
  runs: RunArtifact[],
  scope: FleetScope,
  parentSession: string | undefined,
): RunArtifact[] {
  if (scope === 'all') return runs;
  if (!parentSession) return [];
  return runs.filter(
    (run) => (run.status === 'queued' || run.status === 'running') && run.ownerSession === parentSession,
  );
}

/** Current session's complete descendant tree, including settled children. */
export function scopeAgentRuns(runs: RunArtifact[], parentSession: string | undefined): RunArtifact[] {
  if (!parentSession) return runs;
  const included = new Set<string>();
  const sessionFiles = new Set<string>([parentSession]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const run of runs) {
      if (included.has(run.runId) || !run.ownerSession || !sessionFiles.has(run.ownerSession)) continue;
      included.add(run.runId);
      if (run.sessionFile) sessionFiles.add(run.sessionFile);
      changed = true;
    }
  }
  return runs.filter((run) => included.has(run.runId));
}

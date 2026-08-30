import type { DelegateRunSnapshot } from './types.js';

export interface OwnerFilterOptions {
  /** Historical runs created before ownership existed have no ownerSession. Keep them visible by default. */
  includeLegacy?: boolean;
}

export function isRunVisibleToOwner(run: Pick<DelegateRunSnapshot, 'ownerSession'>, ownerSession: string | undefined, options: OwnerFilterOptions = {}): boolean {
  const includeLegacy = options.includeLegacy ?? true;
  if (!run.ownerSession) return includeLegacy;
  if (!ownerSession) return false;
  return run.ownerSession === ownerSession;
}

export function filterRunsForOwner<T extends Pick<DelegateRunSnapshot, 'ownerSession'>>(runs: readonly T[], ownerSession: string | undefined, options: OwnerFilterOptions = {}): T[] {
  return runs.filter((run) => isRunVisibleToOwner(run, ownerSession, options));
}

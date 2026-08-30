import type { RunArtifact } from '../runtime/subagents.js';

export type AgentGroup = 'Running' | 'Idle' | 'Inactive';
export type AgentPanelRowKind = 'group' | 'empty' | 'agent' | 'summary' | 'program';

export interface AgentPanelRow {
  kind: AgentPanelRowKind;
  key: string;
  group: AgentGroup;
  run?: RunArtifact;
  depth: number;
  childCount?: number;
  activeChildCount?: number;
  expanded?: boolean;
}

const GROUPS: AgentGroup[] = ['Running', 'Idle', 'Inactive'];

export function agentGroup(run: RunArtifact): AgentGroup {
  if (run.status === 'running' || run.status === 'queued') return 'Running';
  if (run.namespace === 'session' && run.status === 'completed') return 'Idle';
  return 'Inactive';
}

function searchText(run: RunArtifact): string {
  return [run.agent, run.model, run.runId, run.promptPreview, run.program, run.output, run.error]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function childrenByParent(runs: readonly RunArtifact[]): Map<string, RunArtifact[]> {
  const children = new Map<string, RunArtifact[]>();
  const bySession = new Map(runs.filter((run) => run.sessionFile).map((run) => [run.sessionFile!, run]));
  const byGroup = new Map(runs.filter((run) => run.runKind === 'group' && run.taskGroupId).map((run) => [run.taskGroupId!, run]));
  for (const run of runs) {
    // Group membership takes precedence over the owning pi session so grouped
    // rows appear once, under their logical group, rather than being duplicated.
    const parent = run.runKind === 'group'
      ? (run.parentTaskGroupId ? byGroup.get(run.parentTaskGroupId) : undefined)
      : (run.taskGroupId ? byGroup.get(run.taskGroupId) : undefined) ??
        (run.ownerSession ? bySession.get(run.ownerSession) : undefined);
    if (!parent || parent.runId === run.runId) continue;
    const list = children.get(parent.runId) ?? [];
    list.push(run);
    children.set(parent.runId, list);
  }
  return children;
}

function roots(runs: readonly RunArtifact[]): RunArtifact[] {
  const children = childrenByParent(runs);
  const childIds = new Set([...children.values()].flatMap((list) => list.map((run) => run.runId)));
  return runs.filter((run) => !childIds.has(run.runId));
}

export function buildAgentRows(
  runs: readonly RunArtifact[],
  expandedIds: ReadonlySet<string> = new Set(),
  programIds: ReadonlySet<string> = new Set(),
  query = '',
): AgentPanelRow[] {
  const rows: AgentPanelRow[] = [];
  const children = childrenByParent(runs);
  const normalizedQuery = query.trim().toLowerCase();

  const descendants = (run: RunArtifact, seen = new Set<string>()): RunArtifact[] => {
    if (seen.has(run.runId)) return [];
    seen.add(run.runId);
    const direct = children.get(run.runId) ?? [];
    return direct.flatMap((child) => [child, ...descendants(child, seen)]);
  };
  const matches = (run: RunArtifact): boolean =>
    normalizedQuery.length === 0 || searchText(run).includes(normalizedQuery) || descendants(run).some((child) => searchText(child).includes(normalizedQuery));

  const appendRun = (run: RunArtifact, group: AgentGroup, depth: number): void => {
    const direct = children.get(run.runId) ?? [];
    const visibleChildren = normalizedQuery ? direct.filter(matches) : direct;
    const expanded = expandedIds.has(run.runId) || normalizedQuery.length > 0;
    const activeChildCount = descendants(run).filter((child) => agentGroup(child) === 'Running').length;
    rows.push({
      kind: 'agent', key: run.runId, group, run, depth,
      childCount: direct.length, activeChildCount, expanded,
    });
    if (direct.length > 0) {
      rows.push({
        kind: 'summary', key: `summary:${run.runId}`, group, run, depth: depth + 1,
        childCount: direct.length, activeChildCount, expanded,
      });
      if (programIds.has(run.runId)) {
        rows.push({ kind: 'program', key: `program:${run.runId}`, group, run, depth: depth + 1 });
      }
      if (expanded) {
        for (const child of visibleChildren) appendRun(child, group, depth + 1);
      }
    }
  };

  const rootRuns = roots(runs);
  for (const group of GROUPS) {
    rows.push({ kind: 'group', key: `group:${group}`, group, depth: 0 });
    const members = rootRuns.filter((run) => agentGroup(run) === group && matches(run));
    if (members.length === 0) {
      rows.push({ kind: 'empty', key: `empty:${group}`, group, depth: 0 });
    } else {
      for (const run of members) appendRun(run, group, 0);
    }
    if (group !== GROUPS.at(-1)) rows.push({ kind: 'empty', key: `spacer:${group}`, group, depth: 0 });
  }
  return rows;
}

export class AgentsPanelModel {
  private runs: RunArtifact[] = [];
  private selectedId: string | undefined;
  private detailId: string | undefined;
  private readonly expandedIds = new Set<string>();
  private readonly programIds = new Set<string>();
  private query = '';

  constructor(runs: readonly RunArtifact[] = []) {
    this.refresh(runs);
  }

  refresh(runs: readonly RunArtifact[]): void {
    const previousIndex = this.selectedIndex;
    this.runs = [...runs];
    const ids = this.agentRows.map((row) => row.key);
    if (!this.selectedId || !ids.includes(this.selectedId)) {
      this.selectedId = ids[Math.min(Math.max(previousIndex, 0), Math.max(ids.length - 1, 0))];
    }
    if (this.detailId && !this.runs.some((run) => run.runId === this.detailId)) this.detailId = undefined;
  }

  setQuery(query: string): void {
    this.query = query;
    const ids = this.agentRows.map((row) => row.key);
    if (!this.selectedId || !ids.includes(this.selectedId)) this.selectedId = ids[0];
  }

  get searchQuery(): string { return this.query; }
  get rows(): AgentPanelRow[] { return buildAgentRows(this.runs, this.expandedIds, this.programIds, this.query); }
  get agentRows(): AgentPanelRow[] { return this.rows.filter((row) => row.kind === 'agent'); }
  get selectedIndex(): number { return Math.max(0, this.agentRows.findIndex((row) => row.key === this.selectedId)); }
  get selectedRun(): RunArtifact | undefined { return this.runs.find((run) => run.runId === this.selectedId); }
  get detailRun(): RunArtifact | undefined { return this.runs.find((run) => run.runId === this.detailId); }
  get isDetail(): boolean { return this.detailId !== undefined; }

  move(delta: -1 | 1): void {
    const rows = this.agentRows;
    if (rows.length === 0) return;
    const next = Math.min(rows.length - 1, Math.max(0, this.selectedIndex + delta));
    this.selectedId = rows[next]!.key;
  }

  toggleExpanded(): boolean {
    const run = this.selectedRun;
    if (!run) return false;
    const hasChildren = childrenByParent(this.runs).has(run.runId);
    if (!hasChildren) return false;
    if (this.expandedIds.has(run.runId)) this.expandedIds.delete(run.runId);
    else this.expandedIds.add(run.runId);
    return true;
  }

  collapseSelected(): boolean {
    const run = this.selectedRun;
    if (!run || !this.expandedIds.has(run.runId)) return false;
    this.expandedIds.delete(run.runId);
    return true;
  }

  toggleProgram(): boolean {
    const run = this.selectedRun;
    if (!run) return false;
    if (this.programIds.has(run.runId)) this.programIds.delete(run.runId);
    else this.programIds.add(run.runId);
    return true;
  }

  openDetail(): boolean {
    if (!this.selectedRun) return false;
    this.detailId = this.selectedRun.runId;
    return true;
  }

  back(): 'back' | 'close' {
    if (this.detailId) {
      this.detailId = undefined;
      return 'back';
    }
    return 'close';
  }
}

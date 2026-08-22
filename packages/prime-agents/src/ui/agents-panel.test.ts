import { describe, expect, it } from 'vitest';
import type { RunArtifact } from '../runtime/subagents.js';
import { agentGroup, AgentsPanelModel, buildAgentRows } from './agents-panel.js';

function run(runId: string, status: RunArtifact['status'], extra: Partial<RunArtifact> = {}): RunArtifact {
  return { runId, namespace: 'test', status, promptPreview: runId, startedAt: 1, ...extra };
}

describe('agents panel model', () => {
  it('groups runtime statuses into Running, Idle, and Inactive', () => {
    expect(agentGroup(run('queued', 'queued'))).toBe('Running');
    expect(agentGroup(run('running', 'running'))).toBe('Running');
    expect(agentGroup(run('done', 'completed'))).toBe('Inactive');
    expect(agentGroup(run('failed', 'failed'))).toBe('Inactive');
    expect(agentGroup(run('aborted', 'aborted'))).toBe('Inactive');
  });

  it('uses real ownerSession/sessionFile links for hierarchical rows', () => {
    const rows = buildAgentRows(
      [
        run('parent', 'running', { sessionFile: '/sessions/parent.jsonl' }),
        run('child', 'completed', { ownerSession: '/sessions/parent.jsonl' }),
        run('unlinked', 'running', { ownerSession: '/sessions/main.jsonl' }),
      ],
      new Set(['parent']),
    ).filter((row) => row.kind === 'agent');

    expect(rows.map((row) => [row.key, row.depth])).toEqual([
      ['parent', 0],
      ['child', 1],
      ['unlinked', 0],
    ]);
  });

  it('keeps selection by run id across refresh and chooses a nearby row if removed', () => {
    const model = new AgentsPanelModel([run('a', 'running'), run('b', 'completed'), run('c', 'failed')]);
    model.move(1);
    expect(model.selectedRun?.runId).toBe('b');

    model.refresh([run('new', 'running'), run('b', 'completed'), run('c', 'failed')]);
    expect(model.selectedRun?.runId).toBe('b');

    model.refresh([run('new', 'running'), run('c', 'failed')]);
    expect(model.selectedRun?.runId).toBe('c');
  });

  it('supports bounded navigation, detail drill, and back/close semantics', () => {
    const model = new AgentsPanelModel([run('a', 'running'), run('b', 'completed')]);
    model.move(-1);
    expect(model.selectedRun?.runId).toBe('a');
    model.move(1);
    model.move(1);
    expect(model.selectedRun?.runId).toBe('b');
    expect(model.openDetail()).toBe(true);
    expect(model.detailRun?.runId).toBe('b');
    expect(model.back()).toBe('back');
    expect(model.back()).toBe('close');
  });

  it('collapses children into a summary and expands them on demand', () => {
    const model = new AgentsPanelModel([
      run('parent', 'running', { sessionFile: '/sessions/parent.jsonl' }),
      run('child', 'running', { ownerSession: '/sessions/parent.jsonl', agent: 'child-1' }),
    ]);
    expect(model.rows.some((row) => row.kind === 'summary' && row.activeChildCount === 1)).toBe(true);
    expect(model.agentRows.map((row) => row.key)).toEqual(['parent']);
    expect(model.toggleExpanded()).toBe(true);
    expect(model.agentRows.map((row) => row.key)).toEqual(['parent', 'child']);
    expect(model.collapseSelected()).toBe(true);
  });

  it('searches child metadata while retaining its parent hierarchy', () => {
    const model = new AgentsPanelModel([
      run('parent', 'running', { sessionFile: '/sessions/parent.jsonl', promptPreview: 'main task' }),
      run('child', 'running', { ownerSession: '/sessions/parent.jsonl', agent: 'needle-agent' }),
    ]);
    model.setQuery('needle');
    expect(model.agentRows.map((row) => row.key)).toEqual(['parent', 'child']);
  });
});

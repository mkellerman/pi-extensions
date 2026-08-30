import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunArtifact } from '../runtime/subagents.js';
import { mergeSessionCatalog, scanSessionCatalog } from './catalog.js';

const roots: string[] = [];
function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'prime-session-catalog-'));
  roots.push(root);
  mkdirSync(join(root, 'sessions', 'encoded-cwd'), { recursive: true });
  return root;
}
function writeSession(root: string, name: string, entries: unknown[]): string {
  const file = join(root, 'sessions', 'encoded-cwd', name);
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return resolve(file);
}
function run(runId: string, status: RunArtifact['status'], fields: Partial<RunArtifact> = {}): RunArtifact {
  return { runId, namespace: 'test', status, promptPreview: runId, startedAt: 100, ...fields };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('scanSessionCatalog', () => {
  it('reads headers, latest session_info, first user prompt, timestamps, and ignores bad lines/files', () => {
    const root = fixtureRoot();
    const file = writeSession(root, 'parent.jsonl', [
      { type: 'session', version: 3, id: 'parent-id', timestamp: '2024-01-01T00:00:00.000Z', cwd: '/work' },
      '{ malformed',
      { type: 'session_info', name: '  Parent  ', timestamp: '2024-01-01T00:01:00.000Z' },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }], timestamp: 1704067260000 } },
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'first prompt' }], timestamp: 1704067320000 } },
    ]);
    writeFileSync(join(root, 'sessions', 'encoded-cwd', 'garbage.jsonl'), '{not json\n');
    const [session] = scanSessionCatalog({ sessionsRoot: join(root, 'sessions'), now: 1704067380000 });
    expect(session).toMatchObject({
      identity: file,
      sessionFile: file,
      sessionId: 'parent-id',
      cwd: '/work',
      name: 'Parent',
      firstPrompt: 'first prompt',
      firstMessage: 'first prompt',
      createdAt: 1704067200000,
      modifiedAt: 1704067320000,
      lifecycle: 'idle',
      status: 'idle',
    });
  });

  it('links parent and child sessions and classifies active runs as running', () => {
    const root = fixtureRoot();
    const parent = writeSession(root, 'parent.jsonl', [
      { type: 'session', id: 'p', timestamp: '2024-01-01T00:00:00.000Z', cwd: '/work' },
      { type: 'message', message: { role: 'user', content: 'parent prompt', timestamp: 100 } },
    ]);
    const child = writeSession(root, 'child.jsonl', [
      { type: 'session', id: 'c', timestamp: '2024-01-01T00:01:00.000Z', cwd: '/work', parentSession: parent },
      { type: 'message', message: { role: 'user', content: 'child prompt', timestamp: 200 } },
    ]);
    const [p, c] = scanSessionCatalog({
      sessionsRoot: join(root, 'sessions'),
      now: 300,
      liveArtifacts: [run('r1', 'running', { ownerSession: parent, sessionFile: child })],
    }).sort((a, b) => a.sessionId === 'p' ? -1 : b.sessionId === 'p' ? 1 : 0);
    expect(p.sessionId).toBe('p');
    expect(p.children.map((s) => s.sessionId)).toEqual(['c']);
    expect(p.artifacts.map((a) => a.runId)).toEqual(['r1']);
    expect(c.artifacts.map((a) => a.runId)).toEqual(['r1']);
    expect(p.lifecycle).toBe('running');
    expect(c.lifecycle).toBe('running');
  });
});

describe('mergeSessionCatalog', () => {
  it('lets live artifacts replace persisted records with the same run id', () => {
    const root = fixtureRoot();
    const file = writeSession(root, 'one.jsonl', [{ type: 'session', id: 'one', timestamp: '2024-01-01T00:00:00.000Z' }]);
    const [session] = scanSessionCatalog({ sessionsRoot: join(root, 'sessions'), now: 1000 });
    const persisted = run('same', 'completed', { sessionFile: file });
    const live = run('same', 'running', { sessionFile: file, startedAt: 900 });
    const [merged] = mergeSessionCatalog([persisted, live], [session]);
    expect(merged.artifacts).toHaveLength(1);
    expect(merged.artifacts[0]?.status).toBe('running');
    expect(merged.lifecycle).toBe('running');
  });
});

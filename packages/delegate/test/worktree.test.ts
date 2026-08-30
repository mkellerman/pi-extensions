import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addWorktree, captureHandoff, removeWorktree } from '../src/runtime/worktree.ts';

const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });


});

describe('isolated worktree seeding', () => {
  it('starts from caller changes but hands off only child changes', () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-repo-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    git(root, 'init');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'tracked.txt'), 'committed\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'initial');
    writeFileSync(join(root, 'tracked.txt'), 'caller dirty\n');
    writeFileSync(join(root, 'untracked.txt'), 'caller untracked\n');

    const added = addWorktree(root, 'test-run');
    expect('error' in added ? added.error : undefined).toBeUndefined();
    if ('error' in added) return;
    expect(readFileSync(join(added.path, 'tracked.txt'), 'utf8')).toBe('caller dirty\n');
    expect(readFileSync(join(added.path, 'untracked.txt'), 'utf8')).toBe('caller untracked\n');

    writeFileSync(join(added.path, 'child.txt'), 'child change\n');
    const patch = captureHandoff(added.path, join(agentDir, 'handoff.patch'));
    const text = readFileSync(patch.patchPath!, 'utf8');
    expect(text).toContain('child.txt');
    expect(text).not.toContain('tracked.txt');
    expect(text).not.toContain('untracked.txt');
    removeWorktree(root, added.path);
  });

  it('reports staging failure instead of silently dropping a child patch', () => {
    const root = mkdtempSync(join(tmpdir(), 'delegate-repo-'));
    const agentDir = mkdtempSync(join(tmpdir(), 'delegate-agent-'));
    roots.push(root, agentDir);
    process.env.PI_CODING_AGENT_DIR = agentDir;
    git(root, 'init');
    git(root, 'config', 'user.name', 'test');
    git(root, 'config', 'user.email', 'test@example.com');
    writeFileSync(join(root, 'base.txt'), 'base\n');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'initial');
    const added = addWorktree(root, 'locked-run');
    if ('error' in added) throw new Error(added.error);
    writeFileSync(join(added.path, 'child.txt'), 'change\n');
    const lock = git(added.path, 'rev-parse', '--git-path', 'index.lock').trim();
    writeFileSync(lock, 'locked');
    const handoff = captureHandoff(added.path, join(agentDir, 'locked.patch'));
    expect(handoff.patchPath).toBeNull();
    expect(handoff.error).toMatch(/stage handoff/i);
    rmSync(lock, { force: true });
    removeWorktree(root, added.path);
  });
});

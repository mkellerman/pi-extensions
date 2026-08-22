import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_PARALLEL_AGENTS,
  loadAgentsConfig,
  normalizeMaxParallelAgents,
  saveAgentsConfig,
} from '../agents-config.js';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prime-agents-config-'));
  dirs.push(dir);
  return dir;
}

describe('agents config', () => {
  it('uses a conservative default and clamps invalid limits', () => {
    expect(normalizeMaxParallelAgents(undefined)).toBe(DEFAULT_MAX_PARALLEL_AGENTS);
    expect(normalizeMaxParallelAgents(0)).toBe(1);
    expect(normalizeMaxParallelAgents(99)).toBe(8);
    expect(normalizeMaxParallelAgents(3.9)).toBe(3);
  });

  it('persists the selected maximum parallel agent count', () => {
    const dir = tempDir();
    saveAgentsConfig({ maxParallelAgents: 6 }, dir);
    expect(loadAgentsConfig(dir)).toEqual({ maxParallelAgents: 6 });
  });
});

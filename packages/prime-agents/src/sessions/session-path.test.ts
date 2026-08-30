import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateSessionFile } from './session-path.js';

const roots: string[] = [];
function setup() {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-session-path-'));
  roots.push(agentDir);
  const sessions = path.join(agentDir, 'sessions', 'project');
  fs.mkdirSync(sessions, { recursive: true });
  const valid = path.join(sessions, 'child.jsonl');
  fs.writeFileSync(valid, '{}\n');
  return { agentDir, sessions, valid };
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('validateSessionFile', () => {
  it('accepts a regular jsonl file inside the session catalog', () => {
    const { agentDir, valid } = setup();
    expect(validateSessionFile(valid, agentDir)).toEqual({ ok: true, path: fs.realpathSync(valid) });
  });
  it('rejects outside, non-jsonl, missing, and directory paths', () => {
    const { agentDir, sessions } = setup();
    const outside = path.join(agentDir, 'outside.jsonl');
    fs.writeFileSync(outside, '{}');
    expect(validateSessionFile(outside, agentDir).ok).toBe(false);
    expect(validateSessionFile(path.join(sessions, 'bad.txt'), agentDir).ok).toBe(false);
    expect(validateSessionFile(path.join(sessions, 'missing.jsonl'), agentDir).ok).toBe(false);
    expect(validateSessionFile(sessions + '.jsonl', agentDir).ok).toBe(false);
  });
  it('rejects symlink session files', () => {
    const { agentDir, sessions, valid } = setup();
    const link = path.join(sessions, 'link.jsonl');
    fs.symlinkSync(valid, link);
    expect(validateSessionFile(link, agentDir).ok).toBe(false);
  });
});

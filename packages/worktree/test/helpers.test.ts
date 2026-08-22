import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createInheritedSession, parseConfig, parseWorktrees, slugify } from "../src/index.ts";

describe("worktree helpers", () => {
  it("turns task descriptions into bounded path segments", () => {
    expect(slugify("  Fix OAuth / callback!  ")).toBe("fix-oauth-callback");
    expect(slugify("💡")).toBe("task");
    expect(slugify("x".repeat(80))).toHaveLength(42);
  });

  it("parses detached and branched porcelain entries", () => {
    const result = parseWorktrees([
      "worktree /repo",
      "HEAD abcdef012345",
      "branch refs/heads/main",
      "",
      "worktree /tmp/task with spaces",
      "HEAD 123456789abc",
      "detached",
      "",
    ].join("\n"));
    expect(result).toEqual([
      { path: "/repo", head: "abcdef012345", branch: "main", detached: false },
      { path: "/tmp/task with spaces", head: "123456789abc", detached: true },
    ]);
  });
});

describe("worktree config", () => {
  it("accepts hook arrays and defaults missing keys", () => {
    expect(parseConfig('{"postCreate": ["npm install"], "preRemove": []}')).toEqual({ postCreate: ["npm install"], preRemove: [] });
    expect(parseConfig("{}")).toEqual({ postCreate: [], preRemove: [] });
  });

  it("rejects hooks that are not arrays of strings", () => {
    expect(() => parseConfig('{"postCreate": "npm install"}')).toThrow('"postCreate" must be an array of shell commands');
    expect(() => parseConfig('{"preRemove": [1]}')).toThrow('"preRemove" must be an array of shell commands');
    expect(() => parseConfig("not json")).toThrow();
  });
});

describe("session inheritance", () => {
  it("writes a new session with the worktree cwd, parent link, and copied entries", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "pi-worktree-session-"));
    const targetPath = join(tmp, "worktree");
    const sourcePath = join(tmp, "source.jsonl");
    const entry: SessionEntry = {
      type: "custom",
      id: "entry-1",
      parentId: null,
      timestamp: "2026-08-22T01:02:03.000Z",
      customType: "pi-worktree-test",
      data: { ready: true },
    };

    const sessionPath = await createInheritedSession(
      { getSessionFile: () => sourcePath, getEntries: () => [entry] },
      targetPath,
      join(tmp, "sessions"),
    );

    const lines = (await readFile(sessionPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ type: "session", cwd: targetPath, parentSession: sourcePath });
    expect(lines[1]).toMatchObject({ type: "custom", customType: "pi-worktree-test" });
  });
});

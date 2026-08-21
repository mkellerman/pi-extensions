import { chmod, link, lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  capturePreimage,
  filesToRestore,
  loadSidecar,
  MAX_CHECKPOINTS,
  mergeCheckpoint,
  restorePreimages,
  retainLatest,
  saveSidecar,
  sidecarPath,
  type Checkpoint,
} from "../src/checkpoints.js";

const checkpoint = (index: number): Checkpoint => ({
  promptId: String(index), prompt: `prompt ${index}`, timestamp: index, files: [],
});

describe("checkpoint storage", () => {
  it("keeps only the latest 100 prompts", () => {
    const retained = retainLatest(Array.from({ length: 105 }, (_, index) => checkpoint(index)));
    expect(retained).toHaveLength(MAX_CHECKPOINTS);
    expect(retained[0].promptId).toBe("5");
  });

  it("keeps the first preimage per file and restores from the selected prompt onward", () => {
    const path = "/tmp/a";
    let checkpoints: Checkpoint[] = [];
    checkpoints = mergeCheckpoint(checkpoints, { ...checkpoint(1), files: [{ path, existed: true, data: "MQ==" }] });
    checkpoints = mergeCheckpoint(checkpoints, { ...checkpoint(1), files: [{ path, existed: true, data: "Mg==" }] });
    checkpoints = mergeCheckpoint(checkpoints, { ...checkpoint(2), files: [{ path: "/tmp/b", existed: false }] });
    expect(checkpoints[0].files[0].data).toBe("MQ==");
    expect(filesToRestore(checkpoints, "1").map((file) => file.path)).toEqual([path, "/tmp/b"]);
    expect(filesToRestore(checkpoints, "0", ["0", "1", "2"]).map((file) => file.path)).toEqual([path, "/tmp/b"]);
  });

  it("atomically persists only the latest 100 checkpoints and reports corruption", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const session = join(dir, "session.jsonl");
    await saveSidecar(session, Array.from({ length: 105 }, (_, index) => checkpoint(index)));
    expect(await loadSidecar(session)).toHaveLength(MAX_CHECKPOINTS);
    expect((await loadSidecar(session))[0].promptId).toBe("5");
    await writeFile(sidecarPath(session), JSON.stringify([{ ...checkpoint(1), files: [{ path: "/tmp/a", existed: true }] }]));
    await expect(loadSidecar(session)).rejects.toThrow("malformed");
    await writeFile(sidecarPath(session), "not json");
    await expect(loadSidecar(session)).rejects.toThrow();
  });
});

describe("filesystem checkpoints", () => {
  it("preserves binary bytes and mode, and deletes files that were new", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const binary = join(dir, "binary");
    const created = join(dir, "created");
    await writeFile(binary, Buffer.from([0, 255, 1, 128]));
    await chmod(binary, 0o751);
    const before = await capturePreimage(dir, binary);
    const absent = await capturePreimage(dir, created);
    if (!("preimage" in before) || !("preimage" in absent)) throw new Error("capture failed");
    await writeFile(binary, "changed");
    await chmod(binary, 0o600);
    await writeFile(created, "new");
    await restorePreimages(dir, [before.preimage, absent.preimage]);
    expect([...await readFile(binary)]).toEqual([0, 255, 1, 128]);
    expect((await lstat(binary)).mode & 0o777).toBe(0o751);
    await expect(lstat(created)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("validates every target before changing any file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const safe = join(dir, "safe");
    const target = join(dir, "target");
    const symbolic = join(dir, "symbolic");
    await writeFile(safe, "current");
    await writeFile(target, "outside");
    await symlink(target, symbolic);
    await expect(restorePreimages(dir, [
      { path: safe, existed: true, data: Buffer.from("restored").toString("base64") },
      { path: symbolic, existed: false },
    ])).rejects.toThrow("Unsafe symlink ancestor");
    expect(await readFile(safe, "utf8")).toBe("current");
  });

  it("rolls back partial progress when a later mutation fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const parent = join(dir, "parent");
    await expect(restorePreimages(dir, [
      { path: parent, existed: true, data: Buffer.from("file").toString("base64") },
      { path: join(parent, "child"), existed: true, data: Buffer.from("child").toString("base64") },
    ])).rejects.toThrow();
    await expect(lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses symlinked ancestors without writing outside the session tree", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const outside = await mkdtemp(join(tmpdir(), "pi-rewind-outside-"));
    const linked = join(dir, "linked");
    const outsideFile = join(outside, "written");
    await symlink(outside, linked);
    await expect(restorePreimages(dir, [{
      path: join(linked, "written"), existed: true, data: Buffer.from("bad").toString("base64"),
    }])).rejects.toThrow("Unsafe symlink ancestor");
    await expect(lstat(outsideFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("skips symlinks, hardlinks, non-regular files, and outside paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-rewind-"));
    const target = join(dir, "target");
    const hard = join(dir, "hard");
    const symbolic = join(dir, "symbolic");
    const directory = join(dir, "directory");
    await writeFile(target, "data");
    await link(target, hard);
    await symlink(target, symbolic);
    await mkdir(directory);
    await expect(capturePreimage(dir, target)).resolves.toHaveProperty("warning");
    await expect(capturePreimage(dir, symbolic)).resolves.toHaveProperty("warning");
    await expect(capturePreimage(dir, directory)).resolves.toHaveProperty("warning");
    await expect(capturePreimage(dir, join(dir, "..", "outside"))).resolves.toHaveProperty("warning");
  });
});

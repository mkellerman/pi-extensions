import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENERIC_ADAPTER_GUIDANCE, listAdapters, resolveAdapter } from "../src/adapters/index.ts";

const mocked = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>();
	return { ...os, homedir: () => mocked.home };
});

beforeEach(() => {
	mocked.home = mkdtempSync(join(tmpdir(), "steal-adapters-"));
});
afterEach(() => rmSync(mocked.home, { recursive: true, force: true }));

describe("adapters", () => {
	it("ships claude-code and codex built-ins", () => {
		const names = listAdapters().map((a) => a.name);
		expect(names).toContain("claude-code");
		expect(names).toContain("codex");
	});

	it("resolves an adapter by alias", () => {
		expect(resolveAdapter("cc")?.name).toBe("claude-code");
		expect(resolveAdapter("openai-codex")?.name).toBe("codex");
	});

	it("lets a global markdown adapter override a built-in", () => {
		const dir = join(mocked.home, ".pi", "steal", "adapters");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "claude-code.md"), "## custom override body");
		const adapter = resolveAdapter("claude-code");
		expect(adapter?.source).toBe("global");
		expect(adapter?.body).toContain("custom override body");
	});

	it("registers a brand-new global adapter", () => {
		const dir = join(mocked.home, ".pi", "steal", "adapters");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "cursor.md"), "## cursor\nElectron asar.");
		expect(resolveAdapter("cursor")?.source).toBe("global");
	});

	it("returns undefined for an unknown vendor, with generic guidance available", () => {
		expect(resolveAdapter("zzz-unknown")).toBeUndefined();
		expect(GENERIC_ADAPTER_GUIDANCE).toMatch(/Rule #0/);
	});
});

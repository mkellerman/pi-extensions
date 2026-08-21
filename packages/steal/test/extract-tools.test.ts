import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dump, prettifyRegion, scan } from "../src/extract-tools.ts";

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "steal-tools-"));
	file = join(dir, "artifact.bin");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("scan", () => {
	it("finds every occurrence and returns byte offsets", () => {
		writeFileSync(file, "prefix ANCHOR middle ANCHOR tail");
		const result = scan(file, "ANCHOR");
		expect(result.hits).toHaveLength(2);
		expect(result.hits[0].offset).toBe(7);
		expect(result.hits[1].offset).toBe(21);
	});

	it("returns a single-line preview with control chars sanitized", () => {
		writeFileSync(file, "before\n\tNEEDLE\nafter");
		const result = scan(file, "NEEDLE");
		expect(result.hits[0].preview).not.toMatch(/[\n\t]/);
		expect(result.hits[0].preview).toContain("NEEDLE");
	});

	it("caps hits and flags truncation", () => {
		writeFileSync(file, "X".repeat(0) + "hi ".repeat(50));
		const result = scan(file, "hi", 5);
		expect(result.hits).toHaveLength(5);
		expect(result.truncated).toBe(true);
	});

	it("reports zero hits cleanly", () => {
		writeFileSync(file, "nothing here");
		expect(scan(file, "absent").hits).toEqual([]);
	});
});

describe("dump", () => {
	it("extracts a window around an offset (before is inclusive, after exclusive)", () => {
		writeFileSync(file, "0123456789ABCDEF");
		// offset 10 ('A'), −4 → start at index 6, +4 → end at index 14 (exclusive).
		const result = dump(file, 10, 4, 4);
		expect(result.text).toBe("6789ABCD");
	});

	it("clamps the window to file bounds", () => {
		writeFileSync(file, "short");
		const result = dump(file, 2, 100, 100);
		expect(result.text).toBe("short");
	});
});

describe("prettifyRegion", () => {
	it("decodes \\uXXXX escapes and escaped newlines", () => {
		expect(prettifyRegion("line1\\nline2\\u2014end")).toBe("line1\nline2—end");
	});
});

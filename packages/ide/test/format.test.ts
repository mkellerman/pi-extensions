import { describe, expect, it } from "vitest";
import {
	formatMention,
	interpretDiff,
	newDiagnostics,
	normalizeMention,
	normalizeSelection,
	parseDiagnostics,
} from "../src/format.ts";
import type { Diagnostic } from "../src/types.ts";

describe("formatMention", () => {
	const cwd = "/repo";

	it("renders a bare path with no lines", () => {
		expect(formatMention({ filePath: "/repo/src/a.ts" }, cwd)).toBe("@src/a.ts ");
	});

	it("renders a single line (0-based wire → 1-based display)", () => {
		expect(formatMention({ filePath: "/repo/src/a.ts", lineStart: 4, lineEnd: 4 }, cwd)).toBe("@src/a.ts#L5 ");
	});

	it("renders a line range", () => {
		expect(formatMention({ filePath: "/repo/src/a.ts", lineStart: 4, lineEnd: 9 }, cwd)).toBe("@src/a.ts#L5-10 ");
	});

	it("prepends a space when the preceding char is not whitespace", () => {
		expect(formatMention({ filePath: "/repo/a.ts" }, cwd, "x")).toBe(" @a.ts ");
		expect(formatMention({ filePath: "/repo/a.ts" }, cwd, " ")).toBe("@a.ts ");
	});
});

describe("normalizeSelection", () => {
	it("returns line count 0 when there is no selection", () => {
		expect(normalizeSelection({ filePath: "/a", selection: null })).toEqual({
			filePath: "/a",
			text: undefined,
			lineCount: 0,
		});
	});

	it("computes 1-based start and inclusive line count", () => {
		const sel = normalizeSelection({
			filePath: "/a",
			text: "hi",
			selection: { start: { line: 2, character: 0 }, end: { line: 4, character: 3 } },
		});
		expect(sel).toEqual({ filePath: "/a", text: "hi", lineStart: 3, lineCount: 3 });
	});

	it("drops the trailing line when the selection ends at column 0", () => {
		const sel = normalizeSelection({
			selection: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
		});
		expect(sel.lineCount).toBe(3);
	});
});

describe("normalizeMention", () => {
	it("requires a file path", () => {
		expect(normalizeMention({ lineStart: 1 })).toBeUndefined();
	});
	it("passes through line bounds", () => {
		expect(normalizeMention({ filePath: "/a", lineStart: 1, lineEnd: 2 })).toEqual({
			filePath: "/a",
			lineStart: 1,
			lineEnd: 2,
		});
	});
});

describe("interpretDiff", () => {
	it("takes the edited contents on FILE_SAVED", () => {
		const content = [{ type: "text", text: "FILE_SAVED" }, { type: "text", text: "edited!" }];
		expect(interpretDiff(content, "proposed", "original")).toEqual({ outcome: "saved", newContents: "edited!" });
	});

	it("keeps original on DIFF_REJECTED", () => {
		expect(interpretDiff([{ type: "text", text: "DIFF_REJECTED" }], "p", "o")).toEqual({ outcome: "rejected" });
	});

	it("accepts proposed on TAB_CLOSED", () => {
		expect(interpretDiff([{ type: "text", text: "TAB_CLOSED" }], "p", "o")).toEqual({ outcome: "saved", newContents: "p" });
	});

	it("defaults to accepting proposed on an unknown sentinel", () => {
		expect(interpretDiff([], "p", "o")).toEqual({ outcome: "saved", newContents: "p" });
	});
});

describe("diagnostics", () => {
	const a: Diagnostic = { message: "unused", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } } };
	const b: Diagnostic = { message: "type error", range: { start: { line: 2, character: 0 }, end: { line: 2, character: 8 } } };

	it("parses a direct array of file records", () => {
		expect(parseDiagnostics([{ uri: "file:///a", diagnostics: [a] }])).toEqual([{ uri: "file:///a", diagnostics: [a] }]);
	});

	it("parses text items wrapping JSON", () => {
		const content = [{ type: "text", text: JSON.stringify({ uri: "file:///a", diagnostics: [a] }) }];
		expect(parseDiagnostics(content)).toEqual([{ uri: "file:///a", diagnostics: [a] }]);
	});

	it("reports only newly introduced diagnostics", () => {
		expect(newDiagnostics([a], [a, b])).toEqual([b]);
		expect(newDiagnostics([a, b], [a])).toEqual([]);
	});
});

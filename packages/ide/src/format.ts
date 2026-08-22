/**
 * format.ts — pure transforms between editor wire data and what pi shows.
 *
 * Kept free of I/O so each rule (mention string, selection line math, diff
 * sentinel, new-diagnostic diff) is exercised directly by unit tests.
 */

import { relative } from "node:path";
import { DIFF_FILE_SAVED, DIFF_REJECTED, DIFF_TAB_CLOSED, RIGHT_PANE_SCHEME } from "./protocol.js";
import type { Diagnostic, DiffOutcome, FileDiagnostics, Mention, Selection } from "./types.js";

/**
 * Build the mention string inserted into the prompt editor.
 *
 * Wire line numbers are 0-based; display is 1-based. A single line yields
 * `#Lstart`, a range yields `#Lstart-Lend`. A leading space is added when the
 * character preceding the insertion point is not whitespace.
 */
export function formatMention(mention: Mention, cwd: string, precedingChar?: string): string {
	const rel = relative(cwd, mention.filePath) || mention.filePath;
	let ref: string;
	if (mention.lineStart !== undefined && mention.lineEnd !== undefined) {
		const start = mention.lineStart + 1;
		const end = mention.lineEnd + 1;
		ref = start === end ? `@${rel}#L${start} ` : `@${rel}#L${start}-${end} `;
	} else {
		ref = `@${rel} `;
	}
	if (precedingChar !== undefined && !/\s/.test(precedingChar)) return ` ${ref}`;
	return ref;
}

/** Normalize a selection_changed payload into a Selection (1-based line, line count). */
export function normalizeSelection(params: unknown): Selection {
	const p = (params ?? {}) as {
		selection?: {
			start?: { line: number; character: number };
			end?: { line: number; character: number };
		} | null;
		text?: string;
		filePath?: string;
	};
	const sel = p.selection;
	if (!sel?.start || !sel?.end) {
		return { filePath: p.filePath, text: p.text, lineCount: 0 };
	}
	let lineCount = sel.end.line - sel.start.line + 1;
	// A selection ending at column 0 does not include that trailing line.
	if (sel.end.character === 0) lineCount--;
	return {
		filePath: p.filePath,
		lineStart: sel.start.line + 1,
		lineCount,
		text: p.text,
	};
}

/** Parse an at_mentioned payload into a Mention, or undefined if it lacks a path. */
export function normalizeMention(params: unknown): Mention | undefined {
	const p = (params ?? {}) as { filePath?: unknown; lineStart?: unknown; lineEnd?: unknown };
	if (typeof p.filePath !== "string") return undefined;
	return {
		filePath: p.filePath,
		lineStart: typeof p.lineStart === "number" ? p.lineStart : undefined,
		lineEnd: typeof p.lineEnd === "number" ? p.lineEnd : undefined,
	};
}

function firstText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const first = content[0];
	if (first && typeof first === "object" && "text" in first && typeof first.text === "string") {
		return first.text;
	}
	return undefined;
}

function nthText(content: unknown, index: number): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const item = content[index];
	if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
		return item.text;
	}
	return undefined;
}

/**
 * Interpret an openDiff result. The first text item is a sentinel:
 * FILE_SAVED carries the user-edited contents in the second item; DIFF_REJECTED
 * keeps the original; TAB_CLOSED accepts the proposed contents.
 */
export function interpretDiff(content: unknown, proposed: string, original: string): DiffOutcome {
	const sentinel = firstText(content);
	if (sentinel === DIFF_FILE_SAVED) {
		const edited = nthText(content, 1);
		return { outcome: "saved", newContents: edited ?? proposed };
	}
	if (sentinel === DIFF_REJECTED) return { outcome: "rejected" };
	if (sentinel === DIFF_TAB_CLOSED) return { outcome: "saved", newContents: proposed };
	// Unknown/absent sentinel: treat as an accept of the proposed contents.
	void original;
	return { outcome: "saved", newContents: proposed };
}

function stripUriScheme(uri: string): string {
	if (uri.startsWith(RIGHT_PANE_SCHEME)) return uri.slice(RIGHT_PANE_SCHEME.length);
	if (uri.startsWith("file://")) return uri.slice("file://".length);
	return uri;
}

function diagnosticKey(d: Diagnostic): string {
	const r = d.range;
	const pos = r ? `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}` : "?";
	return `${d.severity ?? ""}|${d.source ?? ""}|${pos}|${d.message}`;
}

/** Parse whatever getDiagnostics returned into FileDiagnostics[]. */
export function parseDiagnostics(content: unknown): FileDiagnostics[] {
	const items = Array.isArray(content) ? content : [];
	const out: FileDiagnostics[] = [];
	for (const item of items) {
		// The server may return a text item wrapping JSON, or the array directly.
		let record = item;
		if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
			try {
				record = JSON.parse(item.text);
			} catch {
				continue;
			}
		}
		if (record && typeof record === "object" && "uri" in record) {
			const r = record as { uri: unknown; diagnostics?: unknown };
			if (typeof r.uri === "string" && Array.isArray(r.diagnostics)) {
				out.push({ uri: r.uri, diagnostics: r.diagnostics as Diagnostic[] });
			}
		}
	}
	return out;
}

/** Diagnostics present in `after` for a file but not in its `baseline`. */
export function newDiagnostics(baseline: Diagnostic[], after: Diagnostic[]): Diagnostic[] {
	const seen = new Set(baseline.map(diagnosticKey));
	return after.filter((d) => !seen.has(diagnosticKey(d)));
}

/** Normalize a diagnostics URI to a comparable path (scheme + leading slash stripped). */
export function normalizeUri(uri: string): string {
	const path = stripUriScheme(uri);
	return path.startsWith("/") ? path : path;
}

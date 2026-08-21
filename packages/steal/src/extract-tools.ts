/**
 * extract-tools.ts — Byte-level extraction helpers for reading feature
 * definitions out of large artifacts (compiled binaries, minified bundles).
 *
 * The design goal is token economy: return only the matched regions, never the
 * whole file. `scan` finds anchor offsets; `dump` extracts a window around one
 * and pretties embedded template literals so the prompt text is readable.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";

export interface ScanHit {
	offset: number;
	/** A short, single-line preview of the bytes around the hit. */
	preview: string;
}

export interface ScanResult {
	path: string;
	fileSize: number;
	query: string;
	hits: ScanHit[];
	/** True when the hit list was capped. */
	truncated: boolean;
}

const MAX_HITS = 25;
const PREVIEW_RADIUS = 60;
const CHUNK_SIZE = 8 * 1024 * 1024;

/**
 * Find every occurrence of an anchor string and return offsets + previews.
 *
 * The file is read in overlapping chunks rather than loaded whole, so a
 * hundreds-of-MB executable costs a few MB of memory. The overlap (needle +
 * preview radius) guarantees a match straddling a chunk boundary is still found
 * and still has both preview flanks available.
 */
export function scan(path: string, query: string, maxHits = MAX_HITS): ScanResult {
	const fileSize = statSync(path).size;
	const needle = Buffer.from(query, "utf8");
	const overlap = needle.length + 2 * PREVIEW_RADIUS;
	const fd = openSync(path, "r");
	const hits: ScanHit[] = [];
	let truncated = false;
	try {
		const buffer = Buffer.alloc(CHUNK_SIZE + overlap);
		let filePos = 0;
		while (filePos < fileSize) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, filePos);
			if (bytesRead === 0) break;
			const view = buffer.subarray(0, bytesRead);
			let searchFrom = 0;
			while (true) {
				const rel = view.indexOf(needle, searchFrom);
				if (rel === -1) break;
				const absolute = filePos + rel;
				// Only claim a hit whose start falls in this chunk's own span
				// (not the overlap tail), so boundary matches aren't double-counted.
				if (rel < CHUNK_SIZE) {
					if (hits.length >= maxHits) {
						truncated = true;
						break;
					}
					const start = Math.max(0, rel - PREVIEW_RADIUS);
					const end = Math.min(view.length, rel + needle.length + PREVIEW_RADIUS);
					const preview = view
						.subarray(start, end)
						.toString("utf8")
						.replace(/[\n\r\t]+/g, " ")
						.replace(/[^\x20-\x7e]+/g, "·");
					hits.push({ offset: absolute, preview });
				}
				searchFrom = rel + needle.length;
			}
			if (truncated) break;
			if (bytesRead < buffer.length) break;
			// Advance by the searched span, keeping `overlap` bytes for straddlers.
			filePos += CHUNK_SIZE;
		}
	} finally {
		closeSync(fd);
	}
	return { path, fileSize, query, hits, truncated };
}

export interface DumpResult {
	path: string;
	offset: number;
	before: number;
	after: number;
	/** The extracted region, decoded to UTF-8. */
	text: string;
}

const MAX_WINDOW = 200_000;

/**
 * Extract a byte window around an offset and decode it. `before`/`after` are
 * byte counts; the window is clamped to the file and to MAX_WINDOW so a stray
 * huge request can't blow up the context.
 */
export function dump(path: string, offset: number, before = 2_000, after = 8_000): DumpResult {
	const fileSize = statSync(path).size;
	const clampedBefore = Math.min(before, MAX_WINDOW);
	const clampedAfter = Math.min(after, MAX_WINDOW);
	const start = Math.max(0, offset - clampedBefore);
	const end = Math.min(fileSize, offset + clampedAfter);
	const length = Math.max(0, end - start);
	const buffer = Buffer.alloc(length);
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, length, start);
	} finally {
		closeSync(fd);
	}
	return { path, offset, before: clampedBefore, after: clampedAfter, text: buffer.toString("utf8") };
}

/**
 * Make an extracted region more readable: decode `\uXXXX` escapes and turn
 * escaped `\n` inside minified template literals into real newlines. Applied on
 * request — the raw dump stays byte-faithful for offset math.
 */
export function prettifyRegion(text: string): string {
	return text
		.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
		.replace(/\\n/g, "\n")
		.replace(/\\t/g, "\t");
}

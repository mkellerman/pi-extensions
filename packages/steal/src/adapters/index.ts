/**
 * adapters/index.ts — Adapter registry: shipped built-ins plus user-authored
 * markdown adapters under ~/.pi/steal/adapters/<name>.md.
 *
 * A global adapter with the same name as a built-in overrides it, so anyone can
 * refine a shipped adapter or add a new vendor without touching this package.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { adaptersDir } from "../recipe-store.js";
import type { Adapter } from "../types.js";
import { CLAUDE_CODE_ADAPTER } from "./claude-code.js";
import { CODEX_ADAPTER } from "./codex.js";

interface BuiltinSpec {
	name: string;
	aliases: string[];
	body: string;
}

const BUILTINS: BuiltinSpec[] = [
	{ name: "claude-code", aliases: ["claude", "claudecode", "cc"], body: CLAUDE_CODE_ADAPTER },
	{ name: "codex", aliases: ["openai-codex", "oai"], body: CODEX_ADAPTER },
];

/** All adapters, with global markdown overriding/extending built-ins. */
export function listAdapters(): Adapter[] {
	const byName = new Map<string, Adapter>();
	for (const b of BUILTINS) {
		byName.set(b.name, { name: b.name, aliases: b.aliases, body: b.body, source: "builtin" });
	}
	const dir = adaptersDir();
	if (existsSync(dir)) {
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".md")) continue;
			const name = basename(file, ".md").toLowerCase();
			const path = join(dir, file);
			const existing = byName.get(name);
			byName.set(name, {
				name,
				aliases: existing?.aliases ?? [],
				body: readFileSync(path, "utf-8"),
				source: "global",
				sourcePath: path,
			});
		}
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolve an adapter by name or alias (case-insensitive). */
export function resolveAdapter(vendor: string): Adapter | undefined {
	const want = vendor.toLowerCase();
	return listAdapters().find((a) => a.name === want || a.aliases.includes(want) || a.name.includes(want));
}

/**
 * Guidance used when no adapter matches — the generic path. Extraction still
 * works; it just leans on the artifact-kind reading strategy and Rule #0.
 */
export const GENERIC_ADAPTER_GUIDANCE = `No shipped adapter matched this vendor — using the generic strategy.

1. **Rule #0 — prefer source.** If the tool is open-source or ships readable
   JS/config, read that. Only fall back to binary techniques when there is no
   readable form.
2. **Locate** the install: \`which <cmd>\`, \`readlink -f\`, then
   \`file "$path"\` to classify it (script vs. native vs. Bun/Rust binary), and
   check for a config/prompt directory under \`~\`.
3. **Read** per the artifact kind (see the reading strategy in the extract
   prompt): source-repo → read directly; plain-js → grep/anchor; compiled-binary
   → steal_scan then steal_dump; asar → extract first.
4. **Write a global adapter** so the next extraction is easier: capture where the
   artifacts live and the concept map in \`~/.pi/steal/adapters/<vendor>.md\`.
   It will override/extend the built-ins automatically.`;

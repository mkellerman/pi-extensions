/**
 * recipe-store.ts — The private, global recipe library under ~/.pi/steal/.
 *
 * A recipe is the vendor-neutral IR between extraction and materialization: it
 * holds the extracted contract (prompts, flags, state, caps, schemas), a source
 * fingerprint (vendor + version + offsets), and a deviation ledger. Recipes may
 * quote vendor material verbatim, so they live here — local and unpublished —
 * never inside a generated, distributable package.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { RecipeSummary } from "./types.js";

/** Resolved lazily so a mocked homedir (tests) is honored. */
export function stealDir(): string {
	return join(homedir(), ".pi", "steal");
}
export function recipesDir(): string {
	return join(stealDir(), "recipes");
}
export function adaptersDir(): string {
	return join(stealDir(), "adapters");
}

function slug(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function recipePath(name: string): string {
	return join(recipesDir(), `${slug(name)}.md`);
}

export function saveRecipe(name: string, markdown: string): string {
	const dir = recipesDir();
	mkdirSync(dir, { recursive: true });
	const path = recipePath(name);
	writeFileSync(path, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
	return path;
}

export function readRecipe(name: string): string | undefined {
	const path = recipePath(name);
	return existsSync(path) ? readFileSync(path, "utf-8") : undefined;
}

/** First markdown heading, used as a one-line description in listings. */
function firstHeading(markdown: string): string | undefined {
	for (const line of markdown.split("\n")) {
		const m = /^#\s+(.+)/.exec(line.trim());
		if (m) return m[1].trim();
	}
	return undefined;
}

export function listRecipes(): RecipeSummary[] {
	const dir = recipesDir();
	if (!existsSync(dir)) return [];
	const out: RecipeSummary[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".md")) continue;
		const path = join(dir, file);
		out.push({ name: basename(file, ".md"), path, description: firstHeading(readFileSync(path, "utf-8")) });
	}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The recipe template — the shape `steal extract` fills and `steal build` reads. */
export function recipeTemplate(feature: string, vendor: string): string {
	return `# Recipe: ${feature}

> Vendor-neutral extraction IR. Private to ~/.pi/steal — may quote source
> material verbatim. Do NOT copy this file into a distributable package;
> \`steal build\` generates neutral files from it.

## Source fingerprint

- vendor: ${vendor}
- version: <fill in — e.g. the CLI's --version, or the binary path's version segment>
- artifact: <path + kind>
- extracted-at-offsets: <list the byte offsets / files each section came from, for re-extraction>

## Contract

Describe the feature as a spec a reimplementation must satisfy:

- **Invocation**: command/tool name, arguments, flags (and what each does).
- **State**: anything persisted between runs (keys, files, defaults).
- **Output**: schema/shape the feature emits; any tool it reports through.
- **Caps / limits**: concurrency, counts, sizes, truncation rules.
- **Phases / structure**: the stages the feature runs, in order.

## Extracted prompt text

Paste the verbatim prompt templates here, clearly delimited. This is the value
being ported; keep it faithful. (Stays private in this recipe.)

## Concept map → pi

How each vendor primitive maps onto pi + installed extensions:

| Vendor primitive | pi equivalent |
| --- | --- |
| <their subagent/tool/hook> | <pi-subagents RPC / registered tool / event> |

## Deviation ledger

What cannot be replicated exactly, and the chosen approximation:

- <feature> → <approximation> (why)

## Neutralization notes

Terms, product names, and phrasings to rewrite when generating distributable
files (\`steal build --neutralize\`). The generated package must not name the
source vendor or reproduce distinctive wording.
`;
}

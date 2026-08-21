/**
 * @mkellerman/pi-steal — a vendor-agnostic feature-porting pipeline for pi.
 *
 * `/steal` extracts a feature from another coding agent (Claude Code, Codex,
 * Cursor, …) into a private vendor-neutral recipe, then materializes it as a pi
 * extension. Verbs:
 *   /steal locate [vendor]            — find stealable artifacts on this machine
 *   /steal extract <vendor> <feature> — produce a recipe in ~/.pi/steal/recipes/
 *   /steal build <recipe> [name] [--minimal] [--keep-source]
 *                                     — generate a (neutral) pi extension
 *   /steal recipes | adapters         — list what's available
 *   /steal <text>                     — fallback: the original "extract patterns" prompt
 *
 * Recipes live globally in ~/.pi/steal and may quote source material; generated
 * packages are always vendor-neutral unless --keep-source is passed.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { GENERIC_ADAPTER_GUIDANCE, listAdapters, resolveAdapter } from "./adapters/index.js";
import { dump, prettifyRegion, scan } from "./extract-tools.js";
import { locate, readingStrategy } from "./locate.js";
import { buildPlaybook, extractPlaybook, GENERIC_STEAL } from "./playbooks.js";
import { listRecipes, readRecipe, recipePath, recipeTemplate } from "./recipe-store.js";
import type { ArtifactKind, LocateProbes } from "./types.js";

const ARTIFACT_KINDS: ArtifactKind[] = [
	"source-repo",
	"plain-js",
	"compiled-binary",
	"asar-archive",
	"config-tree",
];

/** System probes for locate(), using real fs + `readlink`/PATH resolution. */
const systemProbes: LocateProbes = {
	which(command) {
		try {
			const out = execFileSync("bash", ["-lc", `command -v ${command} 2>/dev/null`], { encoding: "utf8" }).trim();
			if (!out) return undefined;
			try {
				return execFileSync("readlink", ["-f", out], { encoding: "utf8" }).trim() || out;
			} catch {
				return out;
			}
		} catch {
			return undefined;
		}
	},
	exists: (path) => existsSync(path),
	home: () => homedir(),
};

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

function firstToken(s: string): { head: string; rest: string } {
	const trimmed = s.trim();
	const idx = trimmed.search(/\s/);
	if (idx === -1) return { head: trimmed, rest: "" };
	return { head: trimmed.slice(0, idx), rest: trimmed.slice(idx + 1).trim() };
}

export default function (pi: ExtensionAPI) {
	// ── Extraction tools (used by the extract playbook on large artifacts) ──

	pi.registerTool({
		name: "steal_scan",
		label: "steal: scan",
		description:
			"Find every occurrence of an anchor string in a file (binary or text) and return byte offsets with short previews. Use a distinctive phrase from the target feature. Returns only offsets+previews, never the whole file.",
		parameters: Type.Object({
			path: Type.String({ description: "Absolute path to the artifact to scan." }),
			query: Type.String({ description: "Anchor string — a distinctive phrase from the feature's text." }),
			maxHits: Type.Optional(Type.Number({ description: "Cap on hits returned (default 25)." })),
		}),
		async execute(_id, params) {
			try {
				const result = scan(params.path, params.query, params.maxHits);
				if (result.hits.length === 0) {
					return textResult(`No matches for ${JSON.stringify(params.query)} in ${params.path} (${result.fileSize} bytes).`);
				}
				const lines = result.hits.map((h) => `offset ${h.offset}: …${h.preview}…`);
				const header = `${result.hits.length} hit(s) in ${params.path} (${result.fileSize} bytes)${result.truncated ? ", capped — narrow the query for more" : ""}:`;
				return textResult([header, ...lines].join("\n"));
			} catch (err) {
				return textResult(`steal_scan error: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.registerTool({
		name: "steal_dump",
		label: "steal: dump",
		description:
			"Extract and decode a byte window around an offset (from steal_scan). Returns the region as UTF-8 with embedded \\uXXXX and \\n escapes prettified, so minified prompt templates read cleanly. Windows are clamped to keep output bounded.",
		parameters: Type.Object({
			path: Type.String({ description: "Absolute path to the artifact." }),
			offset: Type.Number({ description: "Byte offset (from steal_scan)." }),
			before: Type.Optional(Type.Number({ description: "Bytes before the offset (default 2000)." })),
			after: Type.Optional(Type.Number({ description: "Bytes after the offset (default 8000)." })),
		}),
		async execute(_id, params) {
			try {
				const result = dump(params.path, params.offset, params.before, params.after);
				return textResult(
					`Region @ ${params.offset} (−${result.before}/+${result.after}):\n\n${prettifyRegion(result.text)}`,
				);
			} catch (err) {
				return textResult(`steal_dump error: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	// ── The /steal command with verbs + generic fallback ──

	const verbs = new Set(["locate", "extract", "build", "recipes", "adapters", "help"]);

	pi.registerCommand("steal", {
		description: "Port a feature from another coding agent into a pi extension, or extract reusable patterns (fallback)",
		getArgumentCompletions: (prefix: string) => {
			const items = [
				{ value: "extract", label: "extract", description: "Extract a vendor feature into a recipe" },
				{ value: "build", label: "build", description: "Materialize a recipe as a pi extension" },
				{ value: "locate", label: "locate", description: "Find stealable artifacts on this machine" },
				{ value: "recipes", label: "recipes", description: "List saved recipes" },
				{ value: "adapters", label: "adapters", description: "List vendor adapters" },
			];
			const matches = items.filter((i) => i.value.startsWith(prefix));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const { head, rest } = firstToken(args);
			const verb = head.toLowerCase();

			// Fallback: no recognized verb → original generic behavior.
			if (!verbs.has(verb)) {
				pi.sendUserMessage(args.trim() ? `${GENERIC_STEAL}\n\n${args.trim()}` : GENERIC_STEAL);
				return;
			}

			if (verb === "help") {
				ctx.ui.notify(
					[
						"/steal verbs:",
						"  locate [vendor]              find stealable artifacts",
						"  extract <vendor> <feature>   extract a feature into a recipe (~/.pi/steal/recipes/)",
						"  build <recipe> [name] [--minimal] [--keep-source]   generate a pi extension",
						"  recipes | adapters           list saved recipes / vendor adapters",
						"  <anything else>              extract reusable patterns from the text (fallback)",
					].join("\n"),
					"info",
				);
				return;
			}

			if (verb === "recipes") {
				const recipes = listRecipes();
				ctx.ui.notify(
					recipes.length === 0
						? "No recipes yet. Create one with /steal extract <vendor> <feature>."
						: ["Saved recipes (~/.pi/steal/recipes/):", ...recipes.map((r) => `  ${r.name}${r.description ? ` — ${r.description}` : ""}`)].join("\n"),
					"info",
				);
				return;
			}

			if (verb === "adapters") {
				const adapters = listAdapters();
				ctx.ui.notify(
					["Vendor adapters:", ...adapters.map((a) => `  ${a.name} (${a.source})${a.aliases.length ? ` — aka ${a.aliases.join(", ")}` : ""}`), "", "Add your own: ~/.pi/steal/adapters/<vendor>.md"].join("\n"),
					"info",
				);
				return;
			}

			if (verb === "locate") {
				const located = locate(systemProbes, rest || undefined);
				if (located.length === 0) {
					ctx.ui.notify(rest ? `No artifacts located for "${rest}".` : "No known agent artifacts located.", "info");
					return;
				}
				ctx.ui.notify(
					["Located artifacts:", ...located.map((a) => `  ${a.vendor}: ${a.path} [${a.kind}]${a.note ? ` — ${a.note}` : ""}`)].join("\n"),
					"info",
				);
				return;
			}

			if (verb === "extract") {
				const { head: vendor, rest: feature } = firstToken(rest);
				if (!vendor || !feature) {
					ctx.ui.notify("Usage: /steal extract <vendor> <feature>", "warning");
					return;
				}
				const adapter = resolveAdapter(vendor);
				const canonicalVendor = adapter?.name ?? vendor;
				const located = locate(systemProbes, canonicalVendor);
				const kinds = located.length > 0 ? [...new Set(located.map((a) => a.kind))] : ARTIFACT_KINDS;
				const prompt = extractPlaybook({
					feature,
					vendor: canonicalVendor,
					adapterBody: adapter?.body ?? GENERIC_ADAPTER_GUIDANCE,
					located,
					readingByKind: kinds.map((kind) => ({ kind, strategy: readingStrategy(kind) })),
					recipeTemplate: recipeTemplate(feature, canonicalVendor),
					recipePath: recipePath(feature),
				});
				pi.sendUserMessage(prompt);
				return;
			}

			if (verb === "build") {
				const tokens = rest.split(/\s+/).filter(Boolean);
				const flags = new Set(tokens.filter((t) => t.startsWith("--")));
				const positional = tokens.filter((t) => !t.startsWith("--"));
				const recipeName = positional[0];
				if (!recipeName) {
					ctx.ui.notify("Usage: /steal build <recipe> [name] [--minimal] [--keep-source]", "warning");
					return;
				}
				const recipeBody = readRecipe(recipeName);
				if (!recipeBody) {
					ctx.ui.notify(`No recipe "${recipeName}". List them with /steal recipes.`, "warning");
					return;
				}
				const suggestedName = positional[1] ?? recipeName;
				const packageName = suggestedName.startsWith("@") ? suggestedName : `@mkellerman/pi-${suggestedName.replace(/^pi-/, "")}`;
				const targetDir = join(ctx.cwd, "packages", suggestedName.replace(/^@[^/]+\//, "").replace(/^pi-/, ""));
				const prompt = buildPlaybook({
					recipeName,
					recipeBody,
					packageName,
					targetDir,
					neutralize: !flags.has("--keep-source"),
					standalone: !flags.has("--minimal"),
				});
				pi.sendUserMessage(prompt);
				return;
			}
		},
	});
}

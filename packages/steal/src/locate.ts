/**
 * locate.ts — Discover where a vendor agent's stealable artifacts live and how
 * to read them. Pure logic over injectable probes so it is unit-testable.
 *
 * Rule #0: if a readable source form exists, prefer it. Binary archaeology is
 * the fallback, not the goal — many agent CLIs are open-source or ship plain JS.
 */

import type { ArtifactKind, LocatedArtifact, LocateProbes } from "./types.js";

interface Candidate {
	vendor: string;
	/** Commands to resolve on PATH, in priority order. */
	commands: string[];
	/** Absolute-ish path templates to probe (may contain a leading ~). */
	paths: string[];
	classify: (path: string) => ArtifactKind;
}

/** Distinctive substrings that identify a distribution shape from its resolved path. */
function classifyByPath(path: string): ArtifactKind {
	const p = path.toLowerCase();
	if (p.includes(".asar")) return "asar-archive";
	if (p.endsWith(".js") || p.includes("/dist/") || p.includes("/lib/")) return "plain-js";
	if (p.includes("caskroom") || p.includes("/bin/")) return "compiled-binary";
	return "compiled-binary";
}

const CANDIDATES: Candidate[] = [
	{
		vendor: "claude-code",
		commands: ["claude"],
		paths: ["~/.claude", "~/.claude/plugins"],
		// Claude Code ships as a large compiled executable; ~/.claude holds
		// readable config, skills, and plugins.
		classify: (path) => (path.includes(".claude") ? "config-tree" : "compiled-binary"),
	},
	{
		vendor: "codex",
		commands: ["codex"],
		paths: ["~/.codex"],
		// The Codex CLI is largely open-source: prefer its repo/source when present.
		classify: (path) => (path.includes(".codex") ? "config-tree" : "plain-js"),
	},
	{
		vendor: "gemini-cli",
		commands: ["gemini"],
		paths: ["~/.gemini"],
		classify: (path) => (path.includes(".gemini") ? "config-tree" : "plain-js"),
	},
	{
		vendor: "cursor",
		commands: ["cursor"],
		paths: [
			"/Applications/Cursor.app/Contents/Resources/app/out",
			"~/.cursor",
		],
		classify: (path) => (path.includes(".asar") ? "asar-archive" : classifyByPath(path)),
	},
	{
		vendor: "aider",
		commands: ["aider"],
		paths: ["~/.aider"],
		classify: () => "source-repo",
	},
	{
		vendor: "goose",
		commands: ["goose"],
		paths: ["~/.config/goose"],
		classify: () => "source-repo",
	},
];

function expand(path: string, home: string): string {
	return path.startsWith("~") ? home + path.slice(1) : path;
}

/**
 * Locate installs for one vendor (by name/alias) or all known vendors.
 * Returns every artifact found — a vendor can have both a binary and a config tree.
 */
export function locate(probes: LocateProbes, vendor?: string): LocatedArtifact[] {
	const home = probes.home();
	const wanted = vendor?.toLowerCase();
	const found: LocatedArtifact[] = [];

	for (const candidate of CANDIDATES) {
		if (wanted && candidate.vendor !== wanted && !candidate.vendor.includes(wanted)) continue;

		for (const command of candidate.commands) {
			const resolved = probes.which(command);
			if (resolved) {
				found.push({
					vendor: candidate.vendor,
					path: resolved,
					kind: candidate.classify(resolved),
					note: `resolved from \`which ${command}\``,
				});
			}
		}
		for (const template of candidate.paths) {
			const path = expand(template, home);
			if (probes.exists(path)) {
				found.push({ vendor: candidate.vendor, path, kind: candidate.classify(path) });
			}
		}
	}
	return found;
}

/** Reading guidance per artifact kind, injected into the extract playbook. */
export function readingStrategy(kind: ArtifactKind): string {
	switch (kind) {
		case "source-repo":
			return "Read the source directly. Grep for the feature's command/tool name and follow the definitions. No binary techniques needed.";
		case "config-tree":
			return "These are plain files (skills, prompts, plugins, settings). Read and grep them directly; the prompt text is usually verbatim in markdown or JSON.";
		case "plain-js":
			return "JavaScript, possibly minified. Grep for a distinctive anchor phrase from the feature, then read the surrounding lines. For minified single-line bundles, use offset-based region dumps (steal_dump) rather than line reads.";
		case "asar-archive":
			return "Electron bundle. Extract it first (`npx asar extract app.asar out/`, or read directly if your tooling supports asar), then treat the result as plain-js.";
		case "compiled-binary":
			return "Compiled executable (native, or Bun/Rust-embedded JS). Prompt strings live as embedded text. Use steal_scan for an anchor phrase to get byte offsets, then steal_dump to extract each region — never dump the whole binary (it is a token bomb) and prefer offset windows over `strings`, which fragments multi-line template literals.";
	}
}

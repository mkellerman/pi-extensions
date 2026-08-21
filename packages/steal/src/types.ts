/**
 * types.ts — Type definitions for the steal pipeline.
 */

/** How a located artifact should be read. */
export type ArtifactKind =
	| "source-repo" // open-source checkout or readable package source — read it directly
	| "plain-js" // npm-distributed JS (possibly minified) — grep/read it
	| "compiled-binary" // native or Bun/Rust-compiled executable — anchor scan + region dump
	| "asar-archive" // Electron app bundle — extract, then treat as plain-js
	| "config-tree"; // plain config/prompt files on disk (skills, plugins, templates)

/** One discovered install of an agent CLI/app. */
export interface LocatedArtifact {
	vendor: string;
	path: string;
	kind: ArtifactKind;
	/** Free-form note, e.g. "resolved from `which` symlink" or "version 2.1.228". */
	note?: string;
}

/** A vendor adapter: where the artifacts live, how to read them, how concepts map. */
export interface Adapter {
	/** Canonical adapter name, kebab-case (e.g. "claude-code"). */
	name: string;
	aliases: string[];
	/** Markdown body injected into the extract playbook: artifact locations, reading techniques, concept map. */
	body: string;
	/** Where the adapter came from. */
	source: "builtin" | "global";
	/** Path of the .md it was loaded from (global adapters only). */
	sourcePath?: string;
}

/** Summary of a saved recipe in ~/.pi/steal/recipes/. */
export interface RecipeSummary {
	name: string;
	path: string;
	/** First heading or frontmatter description, when present. */
	description?: string;
}

/** Injectable probes so locate() is testable without a real system. */
export interface LocateProbes {
	/** Resolve a command on PATH to its real path (readlink -f), or undefined. */
	which(command: string): string | undefined;
	/** Whether a path exists. */
	exists(path: string): boolean;
	/** Home directory. */
	home(): string;
}

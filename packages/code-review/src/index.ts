import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	COMMENT_INSTRUCTIONS,
	type Effort,
	FIX_LATER_CONTRACT,
	fixInstructions,
	LEVELS,
	promptForLevel,
	REPORT_TOOL,
} from "./prompts.ts";

const STATE_FILE = path.join(os.homedir(), ".pi", "agent", "code-review.json");
const FLAG_NAMES = ["comment", "fix", "post", "no-post"] as const;
/** A first token that looks like a level attempt but isn't one (e.g. "hi", "highest"). */
const LEVEL_ATTEMPT = new RegExp(`^(${LEVELS.map((l) => l.slice(0, 3)).join("|")})[a-z]*$`, "i");

interface ParsedArgs {
	explicit: Effort | undefined;
	target: string;
	comment: boolean;
	fix: boolean;
	post: boolean;
	unrecognizedLevel: string | undefined;
	ultraFallback: boolean;
}

function stripFlags(raw: string): { flags: Set<string>; rest: string } {
	const flags = new Set<string>();
	let rest = raw.trim();
	for (const name of FLAG_NAMES) {
		const stripped = rest.replace(new RegExp(`(?:^|\\s)--${name}(?=\\s|$)`, "g"), "");
		if (stripped !== rest) {
			flags.add(name);
			rest = stripped.trim();
		}
	}
	return { flags, rest };
}

/** Normalize a target's first token: strip backticks and a leading `#` (so `#123` → `123`). */
function normalizeTarget(tokens: string[]): string {
	const [first = "", ...rest] = tokens;
	return [first.replaceAll("`", "").replace(/^#/, ""), ...rest].filter(Boolean).join(" ");
}

function parseLevel(token: string): Effort | undefined {
	const lower = token.toLowerCase();
	return (LEVELS as readonly string[]).includes(lower) ? (lower as Effort) : undefined;
}

function parseArgs(raw: string): ParsedArgs {
	const { flags, rest } = stripFlags(raw);
	const comment = flags.has("comment");
	const fix = flags.has("fix");
	const post = flags.has("post");
	const tokens = rest.split(/\s+/).filter(Boolean);
	const first = tokens[0] ?? "";
	if (first.toLowerCase() === "ultra") {
		return {
			explicit: undefined,
			target: normalizeTarget(tokens.slice(1)),
			comment,
			fix,
			post,
			unrecognizedLevel: undefined,
			ultraFallback: true,
		};
	}
	const explicit = parseLevel(first);
	if (explicit !== undefined) {
		return {
			explicit,
			target: normalizeTarget(tokens.slice(1)),
			comment,
			fix,
			post,
			unrecognizedLevel: undefined,
			ultraFallback: false,
		};
	}
	const unrecognizedLevel = LEVEL_ATTEMPT.test(first) ? first : undefined;
	return {
		explicit: undefined,
		target: normalizeTarget(unrecognizedLevel ? tokens.slice(1) : tokens),
		comment,
		fix,
		post,
		unrecognizedLevel,
		ultraFallback: false,
	};
}

function readLastEffort(): Effort | undefined {
	try {
		const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
		return parseLevel(String(data.lastEffort ?? ""));
	} catch {
		return undefined;
	}
}

function saveLastEffort(level: Effort): void {
	try {
		fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
		fs.writeFileSync(STATE_FILE, `${JSON.stringify({ lastEffort: level }, null, 2)}\n`);
	} catch {
		// non-fatal: the review still runs, we just won't remember the level
	}
}

function buildNotices(parsed: ParsedArgs, lastUsed: Effort | undefined, level: Effort): string {
	const postNote = (text: string): string =>
		parsed.post
			? `${text}(The typed \`--post\` flag is unsupported and was ignored — \`--comment\` posts findings as inline PR comments. Tell the user this in one short line.)\n\n`
			: text;
	if (parsed.ultraFallback) {
		if (parsed.fix) {
			return postNote(`(Running a local ${level}-effort review and applying its findings.)\n\n`);
		}
		return postNote(
			`(ultra (cloud review) isn't available in pi — falling back to a local ${level}-effort review.)\n\n`,
		);
	}
	const changeHint = "typing a level (for example `/code-review high`) changes it";
	const asOpener = (text: string): string =>
		`(${text} Tell the user this in one short line as you begin, including that ${changeHint}.)\n\n`;
	if (parsed.unrecognizedLevel !== undefined) {
		const note = `Ignoring unrecognized effort "${parsed.unrecognizedLevel}"; valid: ${LEVELS.join(", ")}. Using ${level}${lastUsed === level ? ", the level the user typed last time" : ""}.`;
		return postNote(lastUsed !== undefined ? asOpener(note) : `(${note})\n\n`);
	}
	if (lastUsed !== undefined) {
		return postNote(asOpener(`No effort level given — reusing ${lastUsed}, the level the user typed last time.`));
	}
	return postNote("");
}

const findingSchema = Type.Object({
	file: Type.String({ description: "Repo-relative path of the file the finding is in" }),
	line: Type.Optional(Type.Number({ description: "1-indexed line the finding anchors to" })),
	summary: Type.String({ description: "One-sentence statement of the defect" }),
	short_summary: Type.Optional(
		Type.String({
			maxLength: 60,
			description: "Compressed label for compact UI (≤60 chars): the claim alone, no rationale or consequence clause",
		}),
	),
	failure_scenario: Type.String({ description: "Concrete inputs/state → wrong output/crash" }),
	category: Type.Optional(
		Type.String({
			maxLength: 40,
			description: 'Short kebab-case slug of the finding type, e.g. "correctness", "simplification", "efficiency"',
		}),
	),
	outcome: Type.Optional(
		Type.Union([Type.Literal("fixed"), Type.Literal("skipped"), Type.Literal("no_change_needed")], {
			description: "Set ONLY when re-reporting after applying fixes: what happened to this finding",
		}),
	),
});

const reportParamsSchema = Type.Object({
	level: Type.Optional(Type.String({ description: "Effort level the review ran at" })),
	findings: Type.Array(findingSchema, {
		maxItems: 32,
		description: "Verified findings, most-severe first; empty if none survived",
	}),
});

const description =
	"Review the current diff, or a PR number/branch/path target, for correctness bugs and reuse/simplification/efficiency cleanups at the given effort level (low/medium: fewer, high-confidence findings; high→max: broader coverage, may include uncertain findings); with no level given, it reuses the level you typed last. Pass --comment to post findings as inline PR comments, or --fix to apply the findings to the working tree after the review.";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: REPORT_TOOL,
		label: "Report findings",
		description:
			"Report code-review findings as a typed list. Call once per review with the verified findings ranked most-severe first (empty array if nothing survived). When re-reporting after applying fixes, set `outcome` on each finding to what actually happened.",
		parameters: reportParamsSchema,
		async execute(_toolCallId, params) {
			const { findings, level } = params;
			const lines = findings.map((f, i) => {
				const location = f.line !== undefined ? `${f.file}:${f.line}` : f.file;
				const status =
					f.outcome !== undefined ? ` [${f.outcome}]` : "";
				return `${i + 1}. ${location} — ${f.short_summary ?? f.summary}${status}\n   ${f.failure_scenario}`;
			});
			const header =
				findings.length === 0
					? `No findings survived${level ? ` at ${level} effort` : ""} — clean review.`
					: `${findings.length} finding(s)${level ? ` at ${level} effort` : ""}, most-severe first:`;
			return {
				content: [{ type: "text", text: [header, ...lines].join("\n") }],
				details: params,
			};
		},
	});

	const handler = async (args: string) => {
		const parsed = parseArgs(args);
		const lastUsed =
			parsed.explicit === undefined && !parsed.ultraFallback ? readLastEffort() : undefined;
		const level: Effort = parsed.ultraFallback ? "max" : (parsed.explicit ?? lastUsed ?? "medium");
		if (parsed.explicit !== undefined) saveLastEffort(parsed.explicit);

		const usesReportTool = level !== "low";
		const prompt =
			buildNotices(parsed, lastUsed, level) +
			(parsed.target ? `Review target: \`${parsed.target}\`\n\n` : "") +
			promptForLevel(level) +
			(parsed.comment ? COMMENT_INSTRUCTIONS : "") +
			(parsed.fix ? fixInstructions(usesReportTool) : "") +
			(usesReportTool ? FIX_LATER_CONTRACT : "");
		pi.sendUserMessage(prompt);
	};

	const getArgumentCompletions = (prefix: string) => {
		const items = [
			...LEVELS.map((l) => ({ value: l, label: l, description: `${l}-effort review` })),
			{ value: "--fix", label: "--fix", description: "Apply the findings after the review" },
			{ value: "--comment", label: "--comment", description: "Post findings as inline PR comments" },
		];
		const matches = items.filter((item) => item.value.startsWith(prefix));
		return matches.length > 0 ? matches : null;
	};

	for (const name of ["code-review", "review"]) {
		pi.registerCommand(name, {
			description,
			getArgumentCompletions,
			handler,
		});
	}
}

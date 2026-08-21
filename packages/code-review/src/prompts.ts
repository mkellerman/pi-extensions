/** Prompt templates for configurable, single-pass code reviews. */

export const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof LEVELS)[number];

export const REPORT_TOOL = "report_findings";

/** Phase 0 — shared by every level above low. */
const GATHER_DIFF = `## Phase 0 — Gather the diff

Run \`git diff @{upstream}...HEAD\` (or \`git diff main...HEAD\` / \`git diff HEAD~1\`
if there's no upstream) to get the unified diff under review. If there are
uncommitted changes, or the range diff is empty, also run \`git diff HEAD\` and
include the working-tree changes in scope — the review often runs before the
commit. If a PR number, branch name, or file path was passed as an argument,
review that target instead. Treat this diff as the review scope.
`;

const ANGLE_A = `### Angle A — line-by-line diff scan

Read every hunk in the diff, line by line. Then Read the enclosing function for
each hunk — bugs in unchanged lines of a touched function are in scope (the PR
re-exposes or fails to fix them). For every line ask: what input, state, timing,
or platform makes this line wrong? Look for inverted/wrong conditions,
off-by-one, null/undefined deref, missing \`await\`, falsy-zero checks,
wrong-variable copy-paste, error swallowed in catch, unescaped regex metachars.
`;

const ANGLE_B = `### Angle B — removed-behavior auditor

For every line the diff DELETES or replaces, name the invariant or behavior it
enforced, then search the new code for where that invariant is re-established.
If you can't find it, that's a candidate: a removed guard, a dropped error
path, a narrowed validation, a deleted test that was covering a real case.
`;

const ANGLE_C = `### Angle C — cross-file tracer

For each function the diff changes, find its callers (Grep for the symbol) and
check whether the change breaks any call site: a new precondition, a changed
return shape, a new exception, a timing/ordering dependency. Also check callees:
does a parallel change in the same PR make a call unsafe?
`;

const ANGLE_D = `### Angle D — language-pitfall specialist

Scan for the classic pitfalls of the diff's language/framework — for example:
JS falsy-zero, \`==\` coercion, closure-captured loop var; Python mutable default
args, late-binding closures; Go nil-map write, range-var capture; SQL injection;
timezone/DST drift; float equality. Flag any instance the diff introduces.
`;

const ANGLE_E = `### Angle E — wrapper/proxy correctness

When the PR adds or modifies a type that wraps another (cache, proxy, decorator,
adapter): check that every method routes to the wrapped instance and not back
through a registry/session/global — e.g. a caching provider holding a
\`delegate\` field that resolves IDs via \`session.get(...)\` instead of
\`delegate.get(...)\` will re-enter the cache or recurse. Also check that the
wrapper forwards all the methods the callers actually use.
`;

const REUSE = `### Reuse

The angles above hunt for bugs; this one and the next two hunt for cleanup in
the changed code. Flag new code that re-implements something the codebase
already has — Grep shared/utility modules and files adjacent to the change,
and name the existing helper to call instead.
`;

const SIMPLIFICATION = `### Simplification

Flag unnecessary complexity the diff adds: redundant or derivable state,
copy-paste with slight variation, deep nesting, dead code left behind. Name
the simpler form that does the same job.
`;

const EFFICIENCY = `### Efficiency

Flag wasted work the diff introduces: redundant computation or repeated I/O,
independent operations run sequentially, blocking work added to startup or
hot paths. Also flag long-lived objects built from closures or captured
environments — they keep the entire enclosing scope alive for the object's
lifetime (a memory leak when that scope holds large values); prefer a
class/struct that copies only the fields it needs. Name the cheaper
alternative.
`;

const ALTITUDE = `### Altitude

Check that each change is implemented at the right depth, not as a fragile
bandaid. Special cases layered on shared infrastructure are a sign the fix
isn't deep enough — prefer generalizing the underlying mechanism over adding
special cases.
`;

const CONVENTIONS = `### Conventions (AGENTS.md)

Find the convention files that govern the changed code: the user-level
~/.pi/agent/AGENTS.md, the repo-root AGENTS.md, plus any AGENTS.md in a
directory that is an ancestor of a changed file (a directory's convention file
only applies to files at or below it). Read each one that exists, then check the
diff for clear violations of the rules they state.

Only flag a violation when you can quote the exact rule and the exact line
that breaks it — no style preferences, no vague "spirit of the doc"
inferences. In the finding, name the convention file path and quote the rule
so the report can cite it. If no convention file applies, return nothing for
this angle.
`;

const CLEANUP_PRECEDENCE = `Cleanup, altitude, and conventions candidates use the same
\`file\`/\`line\`/\`summary\` shape; in \`failure_scenario\`, state the concrete
cost (what is duplicated, wasted, harder to maintain, or which convention rule
is broken) instead of a crash. Correctness bugs always outrank cleanup,
altitude, and conventions findings when the output cap forces a cut.
`;

const SWEEP_FOCUS = `moved/extracted code that dropped a guard
or anchor; second-tier footguns (dataclass default evaluated once, \`hash()\`
non-determinism, lock-scope shrink, predicate methods with side effects);
setup/teardown asymmetry in tests; config defaults flipped.`;

const INLINE_PREFIX = `Subagent fan-out isn't available in this environment, so the usual
multi-agent fan-out and subagent verify pass can't run. Work through every
angle below yourself, in this same context, in one pass — do not skip angles
for lack of fan-out. Re-check each candidate against the diff before keeping
it; drop anything you can't back up with a concrete failure scenario.
`;

const INLINE_SUFFIX = `
State clearly in your summary that this was a single-pass review done without
subagent fan-out, not the full multi-agent review, so whoever reads it isn't
misled about what actually ran.
`;

/** The 8 angles used at medium/high effort. */
const ANGLES_8 = `${ANGLE_A}
${ANGLE_B}
${ANGLE_C}
${REUSE}
${SIMPLIFICATION}
${EFFICIENCY}
${ALTITUDE}
${CONVENTIONS}`;

/** The 10 angles used at xhigh/max effort. */
const ANGLES_10 = `${ANGLE_A}
${ANGLE_B}
${ANGLE_C}
${ANGLE_D}
${ANGLE_E}
${REUSE}
${SIMPLIFICATION}
${EFFICIENCY}
${ALTITUDE}
${CONVENTIONS}`;

/** Output contract: report via the report_findings tool (medium and above). */
const toolOutput = (cap: number): string => `## Output

Call the ${REPORT_TOOL} tool once to report this review's results
with \`{level, findings}\`. \`findings\` is at most ${cap} entries ranked
most-severe first; each entry has \`file\`, \`line\`, \`summary\`,
\`short_summary\` — the claim compressed to ≤60 characters, no rationale
or consequence clause — \`failure_scenario\`, and \`category\` — a short kebab-case slug for the angle
that produced it (\`correctness\`, \`simplification\`, \`efficiency\`,
\`reuse\`, \`altitude\`, \`conventions\`, or a more specific slug like
\`test-coverage\` when one fits better). If more than ${cap} survive, keep the ${cap} most
severe. If nothing survives your self-check, call it with an empty array.

After the tool call, also restate the findings in your final reply — one line
each, \`file:line — summary\` — so they stay visible in sessions that do not
render tool output. If nothing survived, say so in one line.
`;

/** Build a single-pass inline review for levels above low. */
function inlineReview(opts: {
	tag: string;
	leadIn: string;
	angleCount: number;
	angles: string;
	cap: number;
	sweepFocus?: string;
}): string {
	const sweep = opts.sweepFocus
		? `
## Phase 3 — Sweep for gaps

Take one more pass yourself (same context, no subagent) as a fresh reviewer
who has the deduplicated list. Re-read the diff and enclosing functions
looking ONLY for defects not already listed: ${opts.sweepFocus}
`
		: "";
	return `\`${opts.tag}\`

${opts.leadIn}

${INLINE_PREFIX}
${GATHER_DIFF}## Phase 1 — Find candidates (${opts.angleCount} angles, single pass)

Work through **${opts.angleCount} angles** yourself, in sequence, in this same
context — do not spawn subagents. Each surfaces candidate findings with
\`file\`, \`line\`, a one-line \`summary\`, and a concrete \`failure_scenario\`.

${opts.angles}
${CLEANUP_PRECEDENCE}
## Phase 2 — Dedup and self-check (no subagent verify)

Dedup near-duplicates (same defect, same location, same reason → keep one).
Re-check each remaining candidate yourself against the diff before keeping it.
${sweep}
${toolOutput(opts.cap)}${INLINE_SUFFIX}`;
}

const LOW_PROMPT = `\`low effort → 1 diff pass → no verify → ≤4 findings\`

## Turn 1 — read

One tool call: read the unified diff (\`git diff @{upstream}...HEAD; git diff HEAD\`
to cover both committed and uncommitted changes, or \`git diff main...HEAD\` /
the target passed as an argument). Skip test/fixture
hunks (\`test/\`, \`spec/\`, \`__tests__/\`, \`*_test.*\`, \`*.test.*\`,
\`fixtures/\`, \`testdata/\`) — test-file changes are not reviewed at this level.
No subagents, no full-file reads.

## Turn 2 — findings

Flag runtime-correctness bugs visible from the hunk alone: inverted/wrong
condition, off-by-one, null/undefined deref where adjacent lines show the value
can be absent, removed guard, falsy-zero check, missing \`await\`,
wrong-variable copy-paste, error swallowed in a catch that should propagate.
Also flag — still from the hunk alone — new code that duplicates an existing
helper visible in the diff context, and dead code the diff leaves behind.

Do **not** flag style, naming, perf, missing tests, or anything outside the
hunk.

Output at most **4 findings**, most-severe first, one line each:
\`path/to/file.ext:123 — what's wrong and the concrete failure\`. If nothing
qualifies, output exactly \`(none)\`. Do not call the
${REPORT_TOOL} tool even if it is available.
`;

export function promptForLevel(level: Effort): string {
	switch (level) {
		case "low":
			return LOW_PROMPT;
		case "medium":
			return inlineReview({
				tag: "medium effort → subagents unavailable → single-pass inline → ≤8 findings",
				leadIn: `You are reviewing for **precision** at medium effort: every finding you surface
should be one a maintainer would act on.`,
				angleCount: 8,
				angles: ANGLES_8,
				cap: 8,
			});
		case "high":
			return inlineReview({
				tag: "high effort → subagents unavailable → single-pass inline → ≤10 findings",
				leadIn: `You are reviewing for **recall** at high effort: catch every real bug a careful
reviewer would catch in one sitting. At this level, catching real bugs matters
more than avoiding false positives. Err on the side of surfacing.`,
				angleCount: 8,
				angles: ANGLES_8,
				cap: 10,
			});
		case "xhigh":
		case "max":
			return inlineReview({
				tag: `${level} effort → subagents unavailable → single-pass inline → ≤15 findings`,
				leadIn: `You are reviewing for **recall** at ${level === "max" ? "maximum" : "extra-high"} effort: catch every real bug. At
this level, catching real bugs matters more than avoiding false positives — a
missed bug ships. Err on the side of surfacing.`,
				angleCount: 10,
				angles: ANGLES_10,
				cap: 15,
				sweepFocus: SWEEP_FOCUS,
			});
	}
}

export const COMMENT_INSTRUCTIONS = `

## Posting to GitHub (--comment)

The \`--comment\` flag was passed. After reporting the findings, if the review
target is a GitHub PR, post each finding as an inline PR comment via \`gh api\`
(repos/{owner}/{repo}/pulls/{pr}/comments — one call per finding; include a
suggestion block only when it fully fixes the issue). If \`gh\` is unavailable or
the target is not a PR, do not print the findings again; briefly note that inline
comments were not posted.
`;

const REREPORT = `call ${REPORT_TOOL} again with the same findings, each
carrying an \`outcome\`: \`fixed\`, \`no_change_needed\` (the finding was wrong or
already handled), or \`skipped\` (real but not applied). After the call, restate
each finding in your final reply — one line each, \`file:line — outcome —
summary\` — so the outcomes stay visible in sessions that do not render tool
output`;

export function fixInstructions(usesReportTool: boolean): string {
	return `

## Applying fixes (--fix)

The \`--fix\` flag was passed. After producing the findings list, apply the
findings to the working tree instead of stopping at the report: fix each one
directly — correctness bugs and reuse/simplification/efficiency cleanups alike.
Skip any finding whose fix would change intended behavior, require changes well
outside the reviewed diff, or that you judge to be a false positive — note the
skip rather than arguing with it. ${
		usesReportTool
			? `Then ${REREPORT}, adding a short reason on each \`skipped\` line.`
			: `Finish with a brief summary of what was fixed
and what was skipped.`
	}
`;
}

export const FIX_LATER_CONTRACT = `

## If findings are fixed later

Whenever reported findings get fixed later in this session - the user asks you
to fix them, or later work fixes them incidentally - you MUST ${REREPORT}.
Make that call immediately after the fixes land, before any prose summary; the
per-finding status updates only from it, and without it the findings stay
marked unresolved.
`;

export type ReviewMode = "quality" | "full" | "trace" | "nfr" | "ci";

export interface ReviewOptions {
  mode: ReviewMode;
  target: string;
  changed: boolean;
  fix: boolean;
  write: boolean;
  output?: string;
}

const SEVERITY_REGISTRY = `## Fixed severity registry
Never improvise severity. Apply these predicates consistently; an inapplicable rule is PASS (n/a), not a deduction.

CRITICAL (-10): disabled/focused test; tautological or absent assertion; assertion unreachable; mock only proves itself; flow outcome cannot fail.
HIGH (-5): hard timer/sleep used for ordering; conditional assertion or swallowed failure; unreset shared state/order dependence; committed secret; test file >1000 lines; unsafe Pact parallelism.
MEDIUM (-2): unawaited async; navigation before readiness/intercept; repeated domain payload instead of an existing factory; raw low-level event despite an installed user-event API; >3 nesting levels; test covers 3+ unrelated concerns; fragile mobile coordinates; bypass of an installed/configured test utility without a documented deviation.
LOW (-1): fragile CSS/XPath/presentation locator where role/label/test-id exists; unexplained domain magic value; inconsistent assertion dialect; implementation-shaped name only when the repository has an established behavior-naming convention.

Repository conventions (IDs, P0-P3 markers, BDD naming, fixture imports) deduct only when a baseline outside the review set establishes adoption: established = >=50% of >=4 sampled files; emerging = at least one but <50% (lower severity one step); absent/unknown = PASS (n/a). Context may raise impact, never waive or lower registry severity. Unsupported test formats are unscorable, not 100/100.`;

const QUALITY = `## Test-quality audit
1. Discover the exact review manifest. Detect framework, language, configs, package integrations, test commands, fixtures, factories, helpers, and CI. Keep context files separate from scored test files. For --changed, derive changed test artifacts from git and use only those as the scored manifest.
2. Sample up to 40 tests outside the review set to establish conventions. Do not punish a repository for practices it never adopted.
3. Read every scored file completely. Record file size, test/suite structure, names/IDs/priorities, imports, assertions, async calls, waits, control flow, state and cleanup, fixtures/factories, selectors, network ordering, and likely performance.
4. Evaluate determinism, isolation, maintainability, performance, explicit assertions, fixture/data architecture, network-first behavior, selector resilience, disabled/focused tests, framework-specific hazards, mobile flows, Pact serialization, and installed utility mandates.
5. Every finding must cite repo-relative file:line, registry ID or "advisory (unscored)", evidence, concrete impact, and an implementable fix. Highlight good patterns too.
6. Score = clamp(0, 100, 100 - deductions + applicable bonuses). Bonuses, maximum +30: excellent BDD +5, fixtures +5, factories +5, network-first +5, perfect isolation +5, complete established IDs +5. Never award a bonus for a closed gate. Grade A 90+, B 80+, C 70+, D 60+, F <60.
7. Gate: BLOCK if any CRITICAL; REQUEST CHANGES if any HIGH or score <70; APPROVE WITH COMMENTS if score 70-89 or only MEDIUM/LOW; APPROVE if score >=90 with no scored violations.`;

const TRACE = `## Requirements traceability and risk
When mode is trace or full, locate requirements only from the explicit target or clearly linked project artifacts. Map each acceptance criterion/risk to tests with test level (unit/component/API/E2E/mobile), priority P0-P3, and evidence. Identify duplicates, wrong-level tests, and uncovered or partially covered requirements. Score risk as probability 1-3 x impact 1-3; scores >=6 require mitigation. Produce a traceability matrix and a deterministic coverage gate (PASS/CONCERNS/FAIL/WAIVED). Do not mix requirements coverage into the quality score.`;

const NFR = `## Non-functional readiness
When mode is nfr or full, assess security, performance, reliability, maintainability, accessibility, observability, privacy/compliance, and operational recovery. Use project-defined thresholds where present; otherwise label proposed thresholds clearly. For every claim record evidence and status PASS/CONCERNS/FAIL/NOT ASSESSED. Never infer runtime proof from source inspection. Recommend the smallest useful load, resilience, security, or accessibility test where evidence is absent.`;

const CI = `## Architecture and CI readiness
When mode is ci or full, review test pyramid/level selection, fixture and data-factory composition, parallel safety, sharding, retries, burn-in/flaky-test handling, selective execution, artifacts, secrets, caching, timeouts, quality gates, and feedback speed. Detect the CI provider and existing commands before suggesting configuration. Separate release-blocking gates from advisory trends. Include a phased P0/P1/P2/P3 improvement plan.`;

const OUTPUT = `## Output contract
Produce a concise user summary and a complete Markdown report with:
- scope, reviewed/excluded/unscorable manifests, framework and evidence sources
- executive verdict, quality score/grade, strengths and weaknesses
- scored ledger showing every deduction and bonus (math must reconcile)
- quality criteria table with PASS/WARN/FAIL/PASS (n/a) and gate basis
- findings ordered CRITICAL -> HIGH -> MEDIUM -> LOW -> advisory
- per-file scores and next actions
- traceability/risk, NFR, and CI sections when enabled
- assumptions, evidence gaps, and commands actually run
- immediate, short-term, and long-term recommendations

Validate every line number, remove placeholders, and ensure statuses agree with counts. Report-only by default. If writing is enabled, save the report to the requested path or test-review.md. If --fix is enabled, first finish and save the report, then apply safe test-only fixes, run the narrowest relevant checks, and append a remediation summary; do not silently change production behavior or invent missing requirements.`;

export function buildPrompt(options: ReviewOptions): string {
  const target = options.target || (options.changed ? "changed test artifacts" : "auto-discover the project's test suite");
  const enabled = ["quality"];
  if (options.mode === "full") enabled.push("traceability", "NFR", "architecture/CI");
  else if (options.mode !== "quality") enabled.push(options.mode);

  return `You are a senior Test Architect performing a rigorous, evidence-based review.

Review target: ${target}
Mode: ${options.mode} (${enabled.join(", ")})
Changed-only: ${options.changed ? "yes" : "no"}
Write report: ${options.write ? `yes (${options.output ?? "test-review.md"})` : "no; return it in chat"}
Apply safe fixes after reporting: ${options.fix ? "yes" : "no"}

Proceed autonomously. Ask only if the target cannot be resolved safely. Read governing AGENTS.md files. Inspect before judging, use repository-native tools, and run cheap static discovery in parallel where possible. Do not require BMAD files or configuration.

${SEVERITY_REGISTRY}

${QUALITY}

${TRACE}

${NFR}

${CI}

${OUTPUT}

At completion, state exactly what was reviewed, report path if written, score/verdict, critical/high counts, checks run, and remaining evidence gaps.`;
}

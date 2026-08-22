# @mkellerman/pi-test-review

A consolidated `/test-review` command inspired by BMAD Method's Test Architecture Enterprise module. It works without BMAD installation or configuration.

## Usage

```text
/test-review [quality|full|trace|nfr|ci] [<file|directory|suite>] [--changed] [--fix] [--output path] [--no-write]
```

Running `/test-review` without arguments opens an interactive menu for choosing Quality, Full, Trace, NFR, or CI review. Supplying arguments starts that mode directly.

- `quality` (default): deterministic quality audit, fixed-severity findings, 0–100 score, grade, and gate.
- `full`: quality plus requirements/risk traceability, NFR evidence, test architecture, and CI readiness.
- `trace`: quality plus requirements coverage and risk-based gating.
- `nfr`: quality plus security, performance, reliability, accessibility, and operational evidence.
- `ci`: quality plus test architecture and CI quality gates.
- `--changed`: score only changed test artifacts.
- `--fix`: report first, then apply safe test-only fixes and run narrow checks.
- `--output <path>`: write the Markdown report to a custom path (default `test-review.md`).
- `--no-write`: return the report in chat without writing a file.

Examples:

```text
/test-review tests/e2e/checkout.spec.ts
/test-review quality --changed
/test-review full tests/ --output docs/test-review.md
/test-review quality tests/api --fix
```

The review covers determinism, isolation, assertions, fixtures, factories, network-first ordering, selectors, framework-specific hazards, conventions, scoring, traceability, risk, NFR evidence, test-level architecture, and CI governance. Coverage is reported separately from the test-quality score.

## Attribution

The workflow design and review criteria are adapted from [BMAD Method Test Architecture Enterprise](https://github.com/bmad-code-org/bmad-method-test-architecture-enterprise), Copyright © 2025 BMad Code, LLC, under the MIT License. BMAD and related marks belong to their respective owner; this package is not affiliated with or endorsed by BMad Code, LLC.

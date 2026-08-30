# pi-delegate developer guide

This document describes the internal architecture and maintenance contract of `@mkellerman/pi-delegate`. User-facing installation, commands, and configuration are documented in [README.md](./README.md).

## Package boundary

The extension owns its child-session and worktree runtime under `src/runtime/`. Keep runtime behavior and public contracts self-contained.

The npm package publishes TypeScript extension source for Pi to load directly.

Before publishing or handing off package-boundary changes, run `npm run pack:smoke --workspace @mkellerman/pi-delegate`. The smoke script uses `npm pack`, extracts the tarball into a clean temporary project without network access, links only declared dependency fixtures, asserts the packed manifest and `@mkellerman/pi-delegate/footer` export, checks runtime imports are declared, and asks the installed Pi extension loader to load the packed source.

## Source map

| Path | Responsibility |
|---|---|
| `src/index.ts` | Extension registration, tool schema, slash commands, TUI rendering, orchestration, ownership, aggregate budgets |
| `src/admission.ts` | Task validation, IDs, execution-mode admission, capability narrowing |
| `src/capabilities.ts` | Capability defaults, limits, path grants, monotonic narrowing |
| `src/config.ts` | Config parsing, precedence, environment variables, atomic writes, model policies, shortcut validation |
| `src/evidence.ts` | Evidence normalization, limits, total rendered-size budget |
| `src/sanitize.ts` | ANSI, OSC, C0/C1 removal and deterministic truncation |
| `src/diagnostics.ts` | Bounded descriptive post-run diagnostics |
| `src/lifecycle.ts` | Durable run registry, restart reconciliation, aggregate settlement |
| `src/types.ts` | Public contracts and snapshots |
| `src/runtime/subagents.ts` | Child Pi sessions, queues, deadlines, usage, tools, artifacts, session mirrors |
| `src/runtime/worktree.ts` | Dirty-state seeding, detached worktrees, patch handoff, cleanup |

## Extension surfaces

The extension registers:

- Model-facing `delegate` tool
- `/delegate` command
- Configured foreground-detach shortcut
- Session-shutdown cleanup handler

### Tool actions

`delegate` supports:

- `start`
- `status`
- `result`
- `cancel`
- `steer`

`steer` injects a bounded message into one active child without respawning it and persists steering provenance. Capability-narrowing steering is currently refused fail-closed because the runtime does not yet mechanically reconfigure live tool/path/budget enforcement.

A start request admits at most eight children. Foreground waits for settlement unless detached; background returns after admission.

### Slash-command routing

`parseDelegateCommandArgs()` maps:

- Empty input → browser
- `settings` → settings panel
- Any other input → forced single background task

`/delegate <prompt>` uses worktree mutation because the unstructured prompt may require edits, while preserving isolation and patch handoff.

### Foreground detachment

At extension load, `detachForegroundShortcut` is read and exactly one shortcut is registered. Pi exposes registration but not unregistration, so changing it requires `/reload`.

Foreground `startRun()` races child settlement against a detach promise. Detachment:

1. Changes `run.execution` to `background`.
2. Removes initiating tool-call abort listeners.
3. Persists and emits the updated run.
4. Returns the model-facing tool call.
5. Leaves child controllers and completion promises active.

Do not implement detachment by aborting or respawning children.

## Runtime lifecycle

A child progresses through:

```text
queued → running → completed | partial | blocked | failed | cancelled
```

Run-level settlement rules include:

- All completed → `completed`
- All blocked → `blocked`
- Completed plus blocked/failed/partial → `partial`
- All cancelled → `cancelled`
- No successful outcome and failures remain → `failed`

Transport completion and evidence outcome are separate. A successfully parsed packet can still report `partial` or `blocked`.

### Failure classes

Runtime failures distinguish:

- `crashed`
- `empty`
- `schema_invalid`
- `aborted`
- `handoff_failed`

Caller cancellation maps to cancellation. Timeout and token/cost exhaustion are salvageable partial outcomes. Handoff failure is infrastructure failure and retains recovery diagnostics.

## Deadlines and budgets

`timeoutMs` is an admission-to-completion wall-clock deadline. It includes:

- Queue waiting
- Local/global slot acquisition
- Worktree setup
- Loader and session creation
- Prompting
- Handoff checks

Synchronous operations cannot be interrupted mid-call, so the runtime checks the deadline immediately afterward.

Token accounting policies:

- `input-output` (default): direct uncached input plus output; excludes repeated cache reads
- `uncached`: input plus output and cache writes (pi reports cache reads separately)
- `provider-total`: provider-reported billed total, including cache reads

Runtime usage carries input, output, cache-read, cache-write, total tokens, and cost. Turns and tool calls are telemetry, never normal limits.

Soft thresholds inject generic evidence-sufficiency reminders. They must not infer task shape or prescribe exploration strategy.

Aggregate budgets are enforced in `index.ts` across child telemetry. Exhaustion stops the run with partial evidence and aborts active/queued children using a clear shared-budget reason.

## Capabilities and isolation

Capability grants are narrowed twice:

1. Requested capabilities are validated and normalized.
2. They are intersected with the parent grant.

A child must never widen timeout, token, cost, tools, mutation mode, or path roots relative to its parent.

Mutation modes:

- `none` and `patch` grant read-only tools.
- `worktree` grants isolated mutation.
- `shared` is limited to one foreground task.

Path boundaries are optional. When supplied, runtime enforcement uses `realpath` containment to reject lexical and symlink escapes.

Worktrees are collision isolation, not hostile-code containment. Bash can write outside a worktree. Do not describe worktrees as sandboxes.

## Worktree handoff

Worktree children start from a detached worktree seeded with a bounded snapshot of caller dirty and untracked state. At settlement, `captureHandoff()` generates a child-only patch including untracked files.

Rules:

- Successful or budget-exhausted work can produce a patch.
- Salvageable partial worktrees are retained for inspection.
- Explicit cancellation removes incomplete worktrees.
- Handoff artifacts are published only when a path exists.
- Cleanup and artifact retention remain bounded.

## Evidence contract

Children must return exactly `delegate.evidence.v1`:

```json
{
  "schemaVersion": "delegate.evidence.v1",
  "status": "complete",
  "summary": "...",
  "claims": [{ "claim": "...", "confidence": 0.9, "citations": ["path:line"] }],
  "artifacts": [{ "kind": "file", "path": "...", "description": "..." }],
  "commands": [],
  "unresolved": []
}
```

Allowed statuses are `complete`, `partial`, `blocked`, and `failed`. Evidence is schema-validated and normalized. Keep all string, array, and aggregate rendering bounds synchronized between `EvidenceSchema`, `EVIDENCE_LIMITS`, and tests.

Every child-controlled field must be sanitized before terminal rendering.

## Persistence

### Run registry

Run snapshots are stored as atomic per-run files beneath:

```text
~/.pi/agent/delegate-runs/registry/<run-id>.json
```

Per-run files avoid cross-process lost updates. The old aggregate `registry.json` is migrated when found.

Each snapshot includes `hostPid`. Restart recovery only fails a running record when its host process is no longer alive. Registry reads tolerate corrupt unrelated files and prefix resolution rejects ambiguity.

Persist meaningful state or telemetry changes; do not restore unconditional 250 ms writes.

### Runtime artifacts

Runtime artifacts are stored beneath:

```text
~/.pi/agent/subagent-runs/delegate/
```

They contain bounded output, usage, activity transcript, ownership, session mirror path, and worktree metadata. Discovery sorts globally before retaining the newest bounded set.

### Child session mirrors

Completed child messages are mirrored into standard Pi JSONL sessions where possible. The `/delegate` browser reads these records and artifacts but remains read-only.

## Ownership

Runs can carry an owning Pi session path. `status`, `result`, `cancel`, browser listing, and shutdown handling must fail closed when ownership cannot be established.

Do not expose another session’s runs merely because the current session path is unavailable.

## Configuration

Resolution order:

1. Explicit request
2. `~/.pi/agent/delegate.json`
3. Environment
4. Package defaults

`writeDelegateConfigFile()` uses a same-directory temporary file, restrictive permissions where supported, and atomic rename.

Model policies map user-defined labels to exact model selectors. Never hard-code provider/model names for `economy`, `balanced`, or `highest-capability`.

Custom shortcut strings are normalized before registration. Register only the selected key; registering multiple candidate shortcuts would steal unrelated Pi bindings.

## TUI conventions

The browser and settings panel use Pi’s `Container`, `Text`, and `DynamicBorder` components. Panels use horizontal accent separators, not full box borders.

Browser toolbar text belongs at the bottom. Child output is sanitized and width-bounded. The browser must not provide mutation, session switching, or command execution.

Collapsed telemetry visibility follows `collapsedView`. Expanded evidence shows the available detailed usage independently.

## Footer and status-line integration

Import the side-effect-free public contract from:

```ts
import {
  DELEGATE_STATE_EVENT,
  DELEGATE_STATE_REQUEST_EVENT,
  type DelegateStateSnapshot,
  type DelegateStateRequest,
} from '@mkellerman/pi-delegate/footer';
```

Subscribe to meaningful updates and cache the latest raw snapshot:

```ts
pi.events.on(DELEGATE_STATE_EVENT, (value) => {
  const snapshot = value as DelegateStateSnapshot;
  if (snapshot.ownerSession !== currentSession) return;
  // Choose locally whether to render cost, tokens, child counts, or activity.
});
```

Request initial state when a footer loads after the latest update:

```ts
const request: DelegateStateRequest = {
  ownerSession: currentSession,
  reply(snapshot) {
    // Cache and render snapshot.
  },
};
pi.events.emit(DELEGATE_STATE_REQUEST_EVENT, request);
```

The versioned `delegate.state.v1` payload is session-scoped and intentionally prompt-free. It includes run status, execution mode, child counts, raw token/cost usage, maximum budget percentages, and last activity. It excludes prompts, evidence, commands, child labels, and output. Consumers own all formatting and visibility choices.

Do not read registry files for footer integration; those files are an internal recovery format. Event updates are fingerprint-deduplicated, and request/reply fails closed unless the requested owner is the active session.

## Exact tool-call cache

Runtime custom `read` and `delegate_search` cache exact calls by stable serialized arguments. Cache hits return the original content with diagnostic metadata. Do not treat semantically similar calls as identical.

## Testing

From the repository root:

```bash
npm test --workspace @mkellerman/pi-delegate
npm run check --workspace @mkellerman/pi-delegate
npm run pack:check --workspace @mkellerman/pi-delegate
```

Before handing off changes, also run:

```bash
git diff --check -- packages/delegate
```

Current tests cover policy, lifecycle persistence, worktrees, runtime deadlines and tools, evidence bounds/sanitization, configuration, command routing, and rendering helpers.

When changing lifecycle or runtime behavior, add regression coverage for races and restart/multi-process behavior rather than relying only on happy-path smoke tests.

## Release checklist

1. Run tests and TypeScript checks.
2. Run package dry-run and inspect included files.
3. Confirm `README.md` and `DEVELOPMENT.md` are included.
4. Start a fresh Pi process so extension registration reflects current config.
5. Smoke-test foreground execution, shortcut detachment, `/delegate`, and `/delegate settings`.
6. Verify worktree patches remain outside the caller tree until explicitly applied.

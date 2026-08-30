# @mkellerman/pi-delegate

Delegate work to bounded child agents without losing control of your Pi session.

`pi-delegate` supports background work, parallel reviewers, isolated implementation worktrees, typed evidence, live usage reporting, configurable budgets, and a read-only agent browser.

## Install

```bash
pi install npm:@mkellerman/pi-delegate
```

Reload Pi after installing or updating:

```text
/reload
```

## Quick start

Ask Pi naturally:

```text
Use delegate with two read-only agents to review this change in parallel.
```

Or force a single background delegation directly:

```text
/delegate inspect the authentication flow and identify likely regressions
```

The slash command returns control immediately and opens the run viewer while the child continues working.

## Commands

### `/delegate <prompt>`

Starts one background child in an isolated Git worktree and opens its live run view.

### `/delegate`

Opens the session-scoped agent browser. You can:

- Browse delegation runs
- Select individual children
- Inspect live activity and persisted child output
- Review evidence, artifacts, commands, and unresolved items
- Refresh with `r`
- Return with `b` or ←
- Close with Escape

The browser is read-only. It cannot mutate or switch into a child session, and it does not show runs owned by another Pi session.

### `/delegate settings`

Opens the interactive settings panel. Changes are saved to:

```text
~/.pi/agent/delegate.json
```

## Move foreground work to the background

A model may choose foreground execution when it needs a child’s answer before responding. While that delegation is running, use the configured shortcut—`Ctrl+Shift+B` by default—to move the active delegation to the background without cancelling it.

Choose another shortcut in `/delegate settings`, such as:

- `Ctrl+B`
- `Ctrl+Shift+B`
- `Alt+B`
- `off`

Custom Pi key combinations can be set in `delegate.json`:

```json
{
  "detachForegroundShortcut": "ctrl+shift+b"
}
```

Shortcut changes require `/reload`. Set the value to `null` or `off` to restore the key’s normal Pi behavior.

## Foreground and background runs

- **Foreground:** Pi waits for all children before the delegate tool call returns.
- **Background:** Pi returns immediately; children continue asynchronously and remain visible through `/delegate`.

You can ask explicitly:

```text
Delegate this in the background and do not wait for the result.
```

## Mid-run steering

A running child can receive a bounded message without being respawned:

```text
Ask delegate to steer the selected child with updated instructions.
```

The model-facing `steer` action is ownership-scoped, persists requested and delivered/not-delivered provenance, and never resets child budgets. Live capability narrowing remains fail-closed until the runtime can mechanically enforce tool, path, and budget changes; narrowing requests are currently refused without changing the child grant.

## Mutation modes

| Mode | Behavior |
|---|---|
| `none` | Read-only child |
| `patch` | Read-only child that proposes a patch in its evidence |
| `worktree` | Writes occur in an isolated detached Git worktree; a handoff patch is captured |
| `shared` | Writes directly in the caller’s tree; restricted to one foreground child |

Worktrees isolate concurrent Git mutations and patch handoff. They are **not security sandboxes**. A child granted shell access can access paths outside its worktree. Use OS- or container-level confinement for hostile code.

## Evidence

Children return validated `delegate.evidence.v1` packets containing:

- A completion status and summary
- Grounded claims with confidence and citations
- Files, patches, tests, logs, or references
- Commands executed
- Unresolved questions

Evidence is size-bounded and terminal control characters are removed before display.

## Budgets and usage

There are no normal turn or tool-call limits. Children are bounded by:

- Wall-clock timeout
- Budget-accounted token usage (input + output by default)
- Provider-reported cost

Defaults per child:

| Budget | Default | Maximum |
|---|---:|---:|
| Timeout | 15 minutes | 60 minutes |
| Tokens | 500,000 | 2,000,000 |
| Cost | $5 | $25 |

Fan-outs can also use shared `maxTotalTokens` and `maxTotalCostUsd` budgets. At configurable soft thresholds, children are asked to assess whether they already have sufficient evidence. Budget exhaustion preserves salvageable isolated work as a partial patch.

Token accounting can use:

- `input-output` (default): uncached input plus output; repeated cache reads do not consume the token budget
- `uncached`: input plus output and cache writes
- `provider-total`: the provider-reported billed total, including cache reads on every turn

Usage and status retain provider totals separately from budget-accounted tokens. Explicit `provider-total` remains useful when a budget is intended to track billed/provider volume. Existing configuration that explicitly selected it is unchanged; omitted settings migrate to the safer `input-output` default.

Usage views include elapsed time, turns, tool calls, last activity, input/output/cache tokens, cost, and descriptive diagnostics.

## Collapsed-view settings

Control compact tool-result visibility independently:

```json
{
  "collapsedView": {
    "elapsed": true,
    "tokens": true,
    "cost": false,
    "budget": true,
    "activity": true
  }
}
```

Expanded evidence always shows the available usage breakdown.

## Configuration

Configuration precedence is:

1. Explicit tool or task values
2. `~/.pi/agent/delegate.json`
3. `PI_DELEGATE_*` environment variables
4. Package defaults

Example:

```json
{
  "maxConcurrent": 4,
  "maxTokens": 500000,
  "maxCostUsd": 5,
  "maxTotalTokens": 1000000,
  "maxTotalCostUsd": 10,
  "softBudgetThresholds": [0.5, 0.75, 0.9],
  "tokenAccounting": "input-output",
  "modelPolicy": "balanced",
  "modelPolicies": {
    "economy": "provider/economy-model",
    "balanced": "provider/balanced-model",
    "highest-capability": "provider/capable-model"
  },
  "detachForegroundShortcut": "ctrl+shift+b",
  "collapsedView": {
    "elapsed": true,
    "tokens": true,
    "cost": false,
    "budget": true,
    "activity": true
  }
}
```

Model policies never hard-code model names. An unmapped policy inherits the current model, and an exact task `model` overrides its policy.

Environment variables:

- `PI_DELEGATE_TIMEOUT_MS`
- `PI_DELEGATE_MAX_TOKENS`
- `PI_DELEGATE_MAX_COST_USD`
- `PI_DELEGATE_MAX_TOTAL_TOKENS`
- `PI_DELEGATE_MAX_TOTAL_COST_USD`
- `PI_DELEGATE_MAX_CONCURRENT`
- `PI_DELEGATE_SOFT_BUDGET_THRESHOLDS` (JSON)
- `PI_DELEGATE_TOKEN_ACCOUNTING`
- `PI_DELEGATE_MODEL_POLICY`
- `PI_DELEGATE_MODEL_POLICIES` (JSON)
- `PI_DELEGATE_COLLAPSED_VIEW` (JSON)
- `PI_DELEGATE_DETACH_SHORTCUT`

## Optional path boundaries

Tasks may opt into `allowedPaths`, `readRoots`, and `searchRoots`. They are unrestricted when omitted. Enforcement resolves real paths and rejects symlink escapes.

Exact repeated `read` and `delegate_search` calls are cached without changing their returned content.

## Footer integrations

Footer and status-line extensions can consume a session-scoped, prompt-free `delegate.state.v1` event API from `@mkellerman/pi-delegate/footer`. Consumers choose whether to display cost, tokens, activity, or child counts. See the developer guide for the event and initial-state request contracts.

## Developer documentation

Implementation architecture, persistence formats, lifecycle rules, and contribution guidance are in [DEVELOPMENT.md](./DEVELOPMENT.md).

## License

MIT

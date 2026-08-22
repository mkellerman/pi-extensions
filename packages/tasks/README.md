# @mkellerman/pi-tasks

A tracking-only experimental fork of [`@tintinweb/pi-tasks`](https://github.com/tintinweb/pi-tasks), based on v0.8.0.

It retains the task checklist, persistent widget, dependencies, reminders, and `/tasks` UI, but intentionally exposes only:

- `TaskCreate`
- `TaskList`
- `TaskGet`
- `TaskUpdate`

It does **not** expose `TaskExecute`, `TaskOutput`, or `TaskStop`, and `TaskCreate` has no `agentType`. Use [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) and its `Agent` tool as the sole agent execution path.

## Test locally

Disable the upstream package entry for `npm:@tintinweb/pi-tasks`, enable this package, then reload pi:

```json
{
  "packages": [
    {
      "source": "npm:@tintinweb/pi-tasks",
      "extensions": ["-src/index.ts"]
    },
    "../../GitHub/pi-extensions/packages/tasks"
  ]
}
```

Run checks with:

```bash
npm run check -w @mkellerman/pi-tasks
```

See [UPSTREAM_README.md](UPSTREAM_README.md) for the original documentation and [NOTICE](NOTICE) for attribution. The original MIT license is preserved in [LICENSE](LICENSE).

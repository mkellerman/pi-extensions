# @mkellerman/pi-worktree

Create disposable, detached Git worktrees for parallel Pi sessions without disturbing your current checkout — then follow the work in, merge it back, and clean up.

```bash
pi install ./packages/worktree
```

## Commands

```text
/worktree [task]          create an isolated checkout from HEAD
/worktree list            show every worktree registered to the repository
/worktree switch [path]   continue this conversation in another worktree
/worktree merge [path] [--autostash]  merge commits between checkouts
/worktree remove <path>   remove a worktree after confirmation
```

With no task, the command asks for a short label. New checkouts live below `~/.pi/worktrees` by default; set `PI_WORKTREE_ROOT` to choose another root. After creating a worktree you are offered a session switch into it; decline and the completion message gives the path instead.

`switch` opens a picker when no path is given. `merge` opens a picker in the primary checkout; in a secondary worktree, bare `/worktree merge` instead merges the current worktree back into the primary checkout. Switching forks the current session into the worktree — the full conversation history carries over, and the original session is linked as the parent.

## Agent tool

The extension registers one LLM-callable tool, `worktree_create`, so the model can provision an isolated checkout for risky or parallel work on its own. It takes a short `task` label and returns the worktree path. Removal is deliberately not exposed to the model; only `/worktree remove` (with confirmation) deletes anything.

## Local state

A new worktree starts detached so parallel tasks do not reserve branches. It is seeded with:

- staged and unstaged changes to tracked files;
- ordinary untracked files;
- ignored regular files selected by a root `.worktreeinclude` file.

`.worktreeinclude` uses Git ignore-style patterns:

```gitignore
.env
.env.local
config/local/**
```

Only files that are both ignored by the repository and matched by this file are copied. Symlinks are skipped, and destination paths are constrained to the checkout. If seeding fails, the partially created worktree is removed.

## Hooks

Optional setup and teardown commands live in a committed `.pi/worktree.json` at the repository root:

```json
{
  "postCreate": ["npm install", "direnv allow ."],
  "preRemove": ["docker compose down"]
}
```

`postCreate` commands run inside a new worktree after seeding; a failure is reported but the worktree is kept. `preRemove` commands run inside a worktree after removal is confirmed; a failure aborts the removal. Each command runs via `bash -c` with a 10-minute timeout.

## Merging back

`/worktree merge <path>` merges that worktree's commits (its branch, or its detached HEAD) into the current checkout. When run without a path from a secondary worktree, `/worktree merge` reverses the direction: it merges the current worktree into the repository's primary checkout. By default the source must be clean; when it is dirty, the command suggests `/worktree merge --autostash`, which temporarily stashes tracked and untracked source changes and restores their staged state after the merge attempt. If the destination has tracked or untracked changes, the command separately offers to stash and restore them. It previews commits before confirming, and on merge conflicts leaves the merge in progress with the automatic stash preserved for recovery. After a clean merge from another checkout, the command offers to remove that worktree. A current worktree cannot remove itself, so reverse merge tells you to switch to the primary checkout before removal.

Create a branch inside the worktree when the work is ready to keep:

```bash
git switch -c feature/my-task
```

Removal warns before discarding uncommitted files. The primary checkout cannot be removed through this command.

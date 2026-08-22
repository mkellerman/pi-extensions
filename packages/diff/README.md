# pi-diff

Interactive Git diff browser for Pi.

- `/diff` opens uncommitted changes, including untracked files.
- `/diff branch` compares the current branch with its default-branch merge base.
- `Tab` switches comparisons; arrows navigate; `Enter` opens a patch; `Esc` goes back or closes.
- Collection is bounded by a 5-second Git timeout, 50 detailed files, and 1 MB per patch.

```bash
pi install ./packages/diff
```

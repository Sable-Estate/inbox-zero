# Upstream Inbox Zero

This branch follows `elie222/inbox-zero` for security and error-handling fixes only. It does not take upstream features.

## Where we left the original project

The branch left upstream `main` at `c67e432e61` (21 Dec 2026). Upstream has since added 35 commits.

## What was taken (25 Dec 2026)

- Error handling from upstream `274a84898` (#4833), written by hand because it builds on earlier upstream commits that are not on this branch:
  - A move or archive that fails for every message in an Outlook thread is reported as failed.
  - Outlook's filtered thread search follows next-page links.
  - The Gmail webhook stops when fetching a sender fails with a sign-in error.
  - Failed label and folder actions return a failure outcome.
- Dependency updates for open GitHub security alerts: see the pull request for the list. Overrides in `pnpm-workspace.yaml` name the parent package and the reason.
- Not taken: every other upstream commit, including the folder-path, not-found-error and skipped-archive changes that `274a84898` builds on.

## Repeat the check

```bash
git remote add upstream https://github.com/elie222/inbox-zero.git && git fetch upstream main
git log --oneline "$(git merge-base HEAD upstream/main)"..upstream/main
pnpm audit
```

The first command adds the upstream remote and downloads it, the second lists the upstream commits we have not taken, and the third lists the packages in `pnpm-lock.yaml` that have a known advisory.

# Upstream Inbox Zero

This branch follows `elie222/inbox-zero` for security updates only. It does not take upstream features or other fixes.

## Where we left the original project

The branch left upstream `main` at `c67e432e61` (21 Dec 2026). Upstream has since added 35 commits; none were taken.

## What was updated (25 Dec 2026)

Dependency updates for open GitHub security alerts. Overrides in `pnpm-workspace.yaml` name the parent package and the reason. The table lists every package whose version set changed for an alert or a direct bump; versions dropped from the lock file left with a parent that no longer uses them.

| Package | Version before | Version now |
| --- | --- | --- |
| `@hono/node-server` | 1.19.18 | 2.1.3 |
| `@modelcontextprotocol/sdk` | 1.32.2 | 1.32.3 |
| `esbuild` | 0.27.3, 0.28.1, 0.28.2 | 0.28.1, 0.28.2 |
| `glob` | 7.2.3, 13.0.6, 13.0.7, 14.0.4 | 7.2.3, 14.0.6 |
| `hono` | 4.13.17 | 4.13.28 |
| `http-cache-semantics` | 4.2.0 | 4.3.0 |
| `minimatch` | 3.1.5, 5.1.9, 9.0.9, 10.2.6, 11.0.13 | 3.1.5, 5.1.9, 11.0.8, 11.0.13 |
| `react-email` | 6.11.8 | 6.11.23 |
| `tar` | 7.5.24, 8.1.9 | 8.1.9 |
| `uuid` | 8.3.2, 11.1.1, 14.0.3 | 11.1.1, 14.0.3 |

## What was left with the parent

`python3 /data/cache/elite-second/alerts.py pnpm-lock.yaml <alerts.tsv>` reports four affected versions after the update (19 before it).

| Package and version | Left with parent | Reached at run time | What would unblock it |
| --- | --- | --- | --- |
| `parse5` 7.3.0 (fixed in 8.1.1) | `cheerio` 1.2.0, `jsdom` 26.1.0 (installed as `jsdom-cjs`), `parse5-htmlparser2-tree-adapter`, `parse5-parser-stream` | Yes: `cheerio` parses mail HTML in `apps/web/utils/email` and `apps/web/utils/ai/content-sanitizer.ts`; `jsdom-cjs` is loaded by `apps/web/next.config.ts` and `apps/web/utils/team-comments/content.ts` | A `cheerio` release that declares `parse5` 8, and a `jsdom` 26 line that does; forcing 8 under parents built for 7 is not tested |
| `css-what` 6.2.2 (fixed in 8.1.0) | `css-select` 5.2.2 via `cheerio-select` 2.1.0 | Yes, through `cheerio` selectors | A `css-select` release that declares `css-what` 8 |
| `domutils` 3.2.2 (fixed in 4.1.0) | `cheerio`, `cheerio-select`, `css-select`, `htmlparser2` 8.0.2 and 10.1.0 | Yes, through `cheerio` | A `cheerio` and `htmlparser2` release that declares `domutils` 4 |
| `zod` 4.6.5 (fixed in 4.6.6) | Not a package in the lock file: the script reads the override selector `zod@4.6.5` in `pnpm-workspace.yaml`. The lock file resolves every `zod` to 4.6.7 | No | Nothing; the script counts the selector line as an installed version |

## Repeat the check

```bash
git remote add upstream https://github.com/elie222/inbox-zero.git && git fetch upstream main
git log --oneline "$(git merge-base HEAD upstream/main)"..upstream/main
pnpm audit
```

The first command adds the upstream remote and downloads it, the second lists the upstream commits we have not taken, and the third lists the packages in `pnpm-lock.yaml` that have a known advisory.

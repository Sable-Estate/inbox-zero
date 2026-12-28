# Release 1: what to check, when to go, how to go back

This page is for whoever releases the new version over the live one. The live
version is the commit pinned as `LIVE_SHA` in `.github/workflows/release-image.yml`
and as `OLD_SHA` in `.github/workflows/release-rehearsal.yml`. If the commit that
is live is another one, change both and rehearse again before going.

## What changes for users

- Raven Elite replaces the old product name in the app and in its mail.
- Mail: Trash and Spam everywhere, read status for sent mail, Undo of Delete,
  Today over all mailboxes, scheduled sends that can be held for undo.
- Raven Drive (files, earlier versions, Office documents in the browser, share
  links), contacts, person pages, project pages, workflows that run by themselves.
- Chats from Slack and Teams can be read; the search covers mail, files, chats and
  calendar events.
- Claude, ChatGPT and other AI apps get a mail viewer, if the switches below are on.
- The database moves up by 43 new migrations (44 once the AI labels setting,
  #124, is merged). The old version still runs on the result (proved by
  `release-rehearsal`, part `upgrade`).
- Each mailbox gets an "AI labels" setting in Settings, on by default (comes
  with #124, branch `rjjr61g/labels-2`; not yet on this branch). Off, rules with
  fixed conditions, learned patterns, labels carried along a conversation and
  workflows keep working; matching by a rule's written instructions, new cold
  senders, sender categories, label names with a variable, To Reply and the
  other reply states, and the drafts that hang on them stop. It is a setting
  per mailbox, not a switch: it has no name in `env.ts`.

## Switches

Names only; the values are set by whoever deploys. Source: `apps/web/env.ts` and
`SWITCH_ON.md`.

| Name | Default | What turns it on, and what else it turns off |
|---|---|---|
| `RAVEN_SSO_SECRET` | off (unset) | 32+ characters, also set in Raven. Without it `/api/raven/assertion` stays closed. |
| `ENGINE_URL`, `ENGINE_SERVICE_KEY`, `ENGINE_CLAIM_KEY` | off; any one unset: nothing is queued, stored or called | `ENGINE_CLAIM_KEY` must be 32+ characters and also held by the engine. Off means: engine-sync, engine-mail, engine-calendar and workflows crons do nothing, and the contact address book does not come in. |
| `ENGINE_SLACK_WORKSPACES` | off | Comma-separated Slack workspace ids. |
| `OPEN_TRACKING_DEFAULT_ON_USERS` | off | Comma-separated sign-in addresses. |
| `STORAGE_DROPBOX_ENABLED`, `STORAGE_BOX_ENABLED` | off | Also need the `DROPBOX_*` or `BOX_*` client id and secret. `STORAGE_SYNC_INTERVAL_MINUTES` is 5 or more (default 60). |
| `COLLABORA_URL` | off | Office documents in the browser; off means they open read-only or not at all. `COLLABORA_ALLOW_UNSIGNED_CALLS` stays false. |
| `INDEXNOW_KEY` | off | 8-128 letters, digits or dashes. |
| `MCP_SERVER_ENABLED` | off (`env.ts:409`) | Must be `true` for the viewer. Off means: no MCP address answers, so no AI app can connect. |
| `NEXT_PUBLIC_MAIL_APP_ENABLED` | on | Must not be `false`. `false` also turns off the compose box in the command menu, the announcement of mail sending, and the mail viewer. |
| `MCP_MAILBOX_TOOLS_ENABLED` | on | Must not be `false`. `false` also removes every mailbox tool and the mailbox instructions from the MCP server, and the viewer. |
| `NEXT_PUBLIC_CHAT_READ_ENABLED` | unset | Needs the `CHAT_READ_SLACK_*` or `CHAT_READ_TEAMS_*` values. |
| `NEXT_PUBLIC_CONTACTS_ENABLED`, `NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED` | **on now** (were off) | Set to `false` to keep the old behaviour; they ask for the optional contact permission on the consent screen. |
| `EMAIL_TEST_SINK` | off | Must never be set in production. |
| `MICROSOFT_ADDIN_CLIENT_ID` | off | The Outlook add-in's app registration; without it the add-in addresses answer 404. |
| `SALESFORCE_CLIENT_ID`, `SALESFORCE_CLIENT_SECRET` | off | Salesforce connection for contacts; unset, it cannot be connected. |
| `MCP_PUBLIC_ADDRESSES` | unset | Extra public addresses the MCP server answers on, besides `NEXT_PUBLIC_BASE_URL`. |
| `PDS_TEAM_QUOTA_GB` | 50 | The size limit in GB sent for every new team space in Raven Drive. |
| `WORKER_QUEUES` | the built-in list | Comma-separated `name:concurrency` of the worker's queues. With BullMQ, sending to a queue not in the list fails. |

New or stricter in `env.ts` compared with the live version (the closing checks at
the end of the file are the same: `TELEGRAM_BOT_SECRET_TOKEN` with
`TELEGRAM_BOT_TOKEN`, `UNSUBSCRIBE_WORKER_SECRET` with `UNSUBSCRIBE_WORKER_URL`,
and the key of the `DEFAULT_DECISION_MODEL` provider):

- Nothing new is required. Every new setting is optional.
- Stricter when set: `RAVEN_SSO_SECRET` and `ENGINE_CLAIM_KEY` need 32+ characters;
  `ENGINE_URL`, `COLLABORA_URL`, `COLLABORA_INTERNAL_URL`, `NEXT_PUBLIC_EXTENSION_URL`,
  `NEXT_PUBLIC_TELEGRAM_BOT_URL` and `NEXT_PUBLIC_CALL_LINK` must be addresses;
  `EMAIL_TEST_SINK` must be an email address; `INDEXNOW_KEY` has a fixed shape;
  `STORAGE_SYNC_INTERVAL_MINUTES` is at least 5.
- Changed defaults: product name `Raven Elite` (set `NEXT_PUBLIC_BRAND_NAME` and
  `NEXT_PUBLIC_SLACK_BOT_NAME` to keep another), sender and support address follow
  the host of `NEXT_PUBLIC_BASE_URL` (set the sender and support settings to keep
  the old ones), `NEXT_PUBLIC_CALL_LINK` has no default.

## Regular calls

Every address of `crons` in `apps/web/vercel.json`. Whoever runs the platform must
call each of them with the internal key as the platform does today.

| Address | How often |
|---|---|
| `/api/cron/imap-sync` | every 3 minutes |
| `/api/cron/scheduled-actions` | every minute |
| `/api/cron/engine-sync` | every minute |
| `/api/cron/engine-mail` | every minute |
| `/api/cron/engine-calendar` | every minute |
| `/api/cron/mail-work` | every minute |
| `/api/cron/workflows` | every minute |
| `/api/watch/all` | every hour |
| `/api/resend/digest/all` | every 5 minutes |
| `/api/resend/inbox-health/all` | daily 08:00 |
| `/api/resend/summary/all` | Mondays 09:00 |
| `/api/meeting-briefs` | every 15 minutes |
| `/api/meeting-recorder/schedule` | every 5 minutes |
| `/api/follow-up-reminders` | every hour |
| `/api/cron/automation-jobs` | every 15 minutes |
| `/api/cron/bulk-inbox-action-recovery` | every 10 minutes |
| `/api/cron/reasoning-retention` | daily 03:00 |
| `/api/cron/mobile-push-retention` | daily 03:30 |
| `/api/cron/email-send-operation-retention` | daily 03:45 |
| `/api/cron/draft-cleanup` | daily 04:00 |
| `/api/cron/mail-daily-check` | daily 05:15 (Docker Compose: once a day, the first 5 minutes after the `cron` container starts) |
| `/api/cron/indexnow` | daily 06:30 |
| `/api/cron/storage-sync` | every 15 minutes |
| `/api/cron/chat-read-teams` | every 5 minutes |

The times are UTC. Whoever adds a cron address later adds it here too.

**The daily mail check** (`/api/cron/mail-daily-check`, #117) has no switch and
no setting of its own: it runs as soon as the platform calls it with the
internal key (`CRON_SECRET`, GET or POST) and needs Redis. It looks at the day
from 24 hours 45 minutes ago to 30 minutes ago, and runs at most 300 seconds.

- What it does: for each Gmail and Outlook mailbox it lists the inbox and sent
  mail at the provider (reading only) and counts arrived, handled, waiting,
  moved-in and missed mail; from the database it counts sends not found at the
  provider, sends made twice, rules run twice, and scheduled sends overdue,
  uncertain or failed. Missed mail without a row is saved as a `MailWork` row,
  so `/api/cron/mail-work` runs its rules within the next minutes. It logs one
  "Daily mail check" line and reports to error tracking when any of missed,
  sent twice, not found, overdue, uncertain, failed or not checked is above 0.
- What it does not do: it sends no mail, changes no mail or label at the
  provider, deletes nothing, and repairs no send made twice. It does not read
  IMAP mailboxes yet (counted as left out), nor mailboxes without a plan, AI
  access or anything switched on, nor ones signed out before the day began.
  Mail older than its own migration is neither counted nor saved.
- Its migration `20261227120000_mail_daily_check` has no statement, only a
  comment: its `finished_at` in `_prisma_migrations` is where the check's first
  day may begin. Until it is finished every mailbox reports
  `MigrationNotFinished`.
- New Redis marks `message-moved-in:<address>:<message id>`, set by the Gmail
  webhook when mail is moved into the inbox later; they last 25 hours.

The AI labels setting (#124) adds no regular call.

## Go only when

1. The owner has said "deploy" for our own company, including switching on the
   regular jobs on live. Review, full tests, rehearsal and image check are clean
   on the final commit, the daily mail check (#117) included. While GitHub
   starts no runs these are run on the server.
2. The old version has started on the rehearsed database and `/api/health`
   answered healthy.
3. The harm-check and the check of the screens without the engine are done.
4. The line `Restarting the calls` under "Way back" below is filled.
5. Live runs PostgreSQL 16, or the rehearsal was repeated on live's version.
   The 16 comes from `server_version 16.16`, seen by hand on 2026-12-28 in the
   green rehearsal on a test machine (PostgreSQL 16 on loopback, database
   `release1_test`), not in a workflow: `release-rehearsal.yml` rehearses on
   PostgreSQL 15.
6. A fresh snapshot of the live database exists.
7. This read-only SELECT returns nothing on live:

<!-- sql:equal-domains -->
```sql
SELECT lower(btrim(domain)) AS domain, count(*) AS providers, array_agg(id ORDER BY id) AS ids
FROM "ssoProvider"
GROUP BY lower(btrim(domain))
HAVING count(*) > 1;
```

8. The platform's start check waits longer than `MIGRATION_TIMEOUT_SECONDS`
   (320 seconds unless set), so the platform does not restart a start that is
   still migrating.

## After the start

Sign in, read mail, send a mail, make one scheduled send, open the viewer in
Claude and in ChatGPT. Then watch for three days: 0 missed, 0 sent twice and
0 overdue.

## Stop and go back at once if

- mail is missing at the provider,
- mail was sent twice,
- someone sees another person's data,
- sign-in breaks.

## If the new version stops at its start

The start stops when a migration fails. Do these in order.

1. **Stop the new version's automatic restarts** in the platform, so no second
   copy starts while you repair.
2. Run the repair in a one-off copy of the same image. First
   `. /app/docker/scripts/configure-rds-ca.sh`, as `docker/scripts/migrate.sh:4`
   does, then every Prisma command with the options of `migrate.sh:17`:
   `prisma migrate <command> --config=/app/docker/scripts/prisma.config.ts --schema=./apps/web/prisma/schema.prisma`.
3. **End the stopped run's own session.** While it waits it also blocks the old
   version's reads. Find it with this SELECT; the stopped migration holds the
   advisory lock of Prisma, which the app's own `mail-work:` locks do not use:

<!-- sql:stopped-session -->
```sql
SELECT a.pid, a.state, a.wait_event_type, a.wait_event, now() - a.query_start AS running_for, left(a.query, 80) AS query
FROM pg_locks l
JOIN pg_stat_activity a ON a.pid = l.pid
WHERE l.locktype = 'advisory' AND l.granted
  AND l.classid = 0 AND l.objid = 72707369 AND l.objsubid = 1
  AND a.datname = current_database() AND a.pid <> pg_backend_pid();
```

   Check that the query is the migration, then `SELECT pg_terminate_backend(<pid>)`.
   If a schema-engine process survived in the old copy, end it too.
4. **Remove the cause:** the session or transaction that holds the lock, or for
   equal sign-in domains the data (below).
5. **Look whether the migration's change is in the database.**
   `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL;`
   names the stopped one. If its whole change is there:
   `prisma migrate resolve --applied <name>`. Otherwise drop an unusable index
   (`SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid;`
   then `DROP INDEX "<name>"`; the two migrations that use CONCURRENTLY can
   leave one) and run `prisma migrate resolve --rolled-back <name>`.
   In a file without CONCURRENTLY an added column proves the backfill ran as
   well: Postgres runs such a file, sent as one query, in one transaction, so
   its `UPDATE` or `INSERT` is there whenever the column is. A dropped index
   alone proves nothing (it is also missing when it never existed); it counts
   only beside another change of the same file that is there.
   `20261227120000_mail_daily_check` has no statement to look for: run
   `prisma migrate resolve --rolled-back` for it and step 6 runs it again.
   `20261228100000_ai_labels_enabled` (#124) only adds the column
   `EmailAccount.aiLabelsEnabled`: if the column is there, its change is.
6. `prisma migrate deploy` must end with 0. Then start the new version again.

**Equal sign-in domains** (migration `20261225150000_unique_sso_provider_domain`
refuses them). The SELECT in step 7 of "Go only when" lists the pairs. The
person who owns the sign-in setup of the companies decides which domain changes;
choose the row of the company that does not sign in with that domain today (the
provider with no recent sign-ins or with the later `createdAt`). Change only its
`domain` to a domain that company owns, then run steps 5 and 6. If another copy
holds the migration lock (error P1002), start again when it has finished.

## Way back

1. Stop the regular calls above, `/api/cron/mail-daily-check` included.
2. Start the old version (the commit of `LIVE_SHA`) on the same database and
   check `/api/health`, sign-in and reading mail. The rehearsal proves the old
   version's migrate, reads and writes work on the upgraded database.
3. The new version leaves waiting work. The rehearsal adds one row of each kind;
   the old version reads each row of a table it knows and leaves it unchanged,
   and it skips the tables and columns it does not know (`MailWork`,
   `Chat.teamsThreadId`; with #124 also `EmailAccount.aiLabelsEnabled`). The rehearsal does not run the old version's regular
   calls. What the old version does with each once they run again:
   - `ScheduledEmail` waiting (`PENDING`), held for undo or not: the old
     version knows them (it has the `heldForUndo` column);
     `/api/cron/scheduled-actions` sends each one when its `sendAt` has passed.
     A row left `PROCESSING` longer than the 5-minute lease is sent again, which
     can send it twice. (read in the old code, not run)
   - `ScheduledAction` waiting: run by the same call when due. (read in the old
     code, not run)
   - `SnoozedThread` waiting: brought back by the same call when due. (read in
     the old code, not run)
   - `MailWork`: the old version has no such table; this work is not done and
     waits for the new version. That includes the missed mail the daily check
     saved.
   - `/api/cron/mail-daily-check`: the old version has no such address, and
     its `proxy.ts` matches only `/` and `/pricing`, so a call that was not
     stopped answers 404 and counts nothing. Its migration row stays in
     `_prisma_migrations`; the old version's `migrate deploy` leaves it
     (proved by the rehearsal, part `upgrade`). The old version never reads
     the `message-moved-in:` marks; they run out after 25 hours. (read in the
     old code, not run)
   - `EmailAccount.aiLabelsEnabled` (#124): the old version does not know the
     column and leaves it as it is, so a mailbox whose owner switched AI labels
     off gets the AI steps again (matching by written instructions, cold
     senders, categories, reply states, drafts) until the new version is back,
     which then reads the setting unchanged. (read in the old code, not run)
   - `Chat` with `teamsThreadId`: the old version does not know the column; it
     shows the chat as an ordinary one, and replies in Teams are not routed.
   - `ExecutedAction` with `draftId`: the old version knows the column; its
     draft tracking and `/api/cron/draft-cleanup` treat the draft as its own
     and may delete it when it is old. (read in the old code, not run)

Restarting the calls: OPEN, harm-check fills this

Restoring the snapshot is the last resort: everything written since it was taken
is lost.

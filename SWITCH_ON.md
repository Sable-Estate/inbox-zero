| Switch | Default | Needs | Entry paths guarded |
|---|---|---|---|
| `RAVEN_SSO_SECRET` | off (unset) | owner-made shared secret, also set in Raven | `GET /api/raven/assertion` |
| `ENGINE_URL`, `ENGINE_SERVICE_KEY`, `ENGINE_CLAIM_KEY` | off (any one unset: nothing queued, stored or called) | engine address, its service key, and an owner-made claim key of 32+ characters that the engine also holds | `GET /api/cron/engine-sync`, `GET /api/cron/engine-mail` (Gmail mail reader and 12-month catch-up; it also needs Redis for the mail budget, without it the reader only waits), `utils/engine/*` |
| `EMAIL_TEST_SINK` | off (unset) | catch-all email address; logs a warning in production | Gmail, Outlook and Resend sends and drafts |
| `replyFromOtherMailbox` (`apps/web/app/(app)/[emailAccountId]/compose/reply-from-mailbox.ts`) | off | RC2RRRC merged | From of a reply |

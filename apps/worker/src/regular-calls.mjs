// Mirrors the crons in apps/web/vercel.json; apps/web/vercel-crons.test.ts keeps both in step.
// The runner image has no vercel.json and cannot read a route's maxDuration, so both are listed here.
export const REGULAR_CALLS = [
  {
    path: "/api/cron/imap-sync",
    schedule: "*/3 * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/scheduled-actions",
    schedule: "* * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/engine-sync",
    schedule: "* * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/engine-mail",
    schedule: "* * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/engine-calendar",
    schedule: "* * * * *",
    timeLimitSeconds: 300,
  },
  { path: "/api/cron/mail-work", schedule: "* * * * *", timeLimitSeconds: 300 },
  { path: "/api/cron/workflows", schedule: "* * * * *", timeLimitSeconds: 300 },
  { path: "/api/watch/all", schedule: "0 * * * *", timeLimitSeconds: 800 },
  {
    path: "/api/resend/digest/all",
    schedule: "*/5 * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/resend/inbox-health/all",
    schedule: "0 8 * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/resend/summary/all",
    schedule: "0 9 * * 1",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/meeting-briefs",
    schedule: "*/15 * * * *",
    timeLimitSeconds: 800,
  },
  {
    path: "/api/meeting-recorder/schedule",
    schedule: "*/5 * * * *",
    timeLimitSeconds: 800,
  },
  {
    path: "/api/follow-up-reminders",
    schedule: "0 * * * *",
    timeLimitSeconds: 800,
  },
  {
    path: "/api/cron/automation-jobs",
    schedule: "*/15 * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/bulk-inbox-action-recovery",
    schedule: "*/10 * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/reasoning-retention",
    schedule: "0 3 * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/mobile-push-retention",
    schedule: "30 3 * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/email-send-operation-retention",
    schedule: "45 3 * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/draft-cleanup",
    schedule: "0 4 * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/mail-daily-check",
    schedule: "15 5 * * *",
    timeLimitSeconds: 300,
  },
  { path: "/api/cron/indexnow", schedule: "30 6 * * *", timeLimitSeconds: 60 },
  {
    path: "/api/cron/storage-sync",
    schedule: "*/15 * * * *",
    timeLimitSeconds: 300,
  },
  {
    path: "/api/cron/chat-read-teams",
    schedule: "*/5 * * * *",
    timeLimitSeconds: 300,
  },
];

/**
 * Who may call each route method. Methods behind a signed-in wrapper are found
 * by rule in app/api/route-access.test.ts; everything else is named here.
 * The refusal tests find their methods through the scanner, not this list.
 */

export type OtherAccess =
  | { group: "secret" | "queue" | "signature"; check: string }
  | { group: "own" | "open"; reason: string };

/** Methods behind `withAdmin`: platform administrators only. */
export const ADMIN_METHODS = ["GET app/api/admin/top-spenders/route.ts"];

/** Signed-in methods that also let an organisation admin read a member's mailbox. */
export const ALLOW_ORG_ADMINS_METHODS = [
  "GET app/api/user/email-account/route.ts",
  "GET app/api/user/stats/by-period/route.ts",
  "GET app/api/user/stats/email-actions/route.ts",
  "GET app/api/user/stats/newsletters/summary/route.ts",
  "GET app/api/user/stats/rule-stats/route.ts",
];

/** Every method under app/api/organizations/, with the role it needs. */
export const ORGANISATION_METHODS: Record<
  string,
  { role: "admin" | "member"; check: string }
> = {
  "GET app/api/organizations/[organizationId]/executed-rules-count/route.ts": {
    role: "admin",
    check: "fetchAndCheckIsAdmin",
  },
  "GET app/api/organizations/[organizationId]/rules/route.ts": {
    role: "admin",
    check: "fetchAndCheckIsAdmin",
  },
  "GET app/api/organizations/[organizationId]/stats/email-buckets/route.ts": {
    role: "admin",
    check: "createOrgStatsRoute",
  },
  "GET app/api/organizations/[organizationId]/stats/rules-buckets/route.ts": {
    role: "admin",
    check: "createOrgStatsRoute",
  },
  "GET app/api/organizations/[organizationId]/stats/totals/route.ts": {
    role: "admin",
    check: "createOrgStatsRoute",
  },
  "GET app/api/organizations/[organizationId]/route.ts": {
    role: "member",
    check: "fetchAndCheckIsMember",
  },
  "GET app/api/organizations/[organizationId]/members/route.ts": {
    role: "member",
    check: "fetchAndCheckIsMember",
  },
  "GET app/api/organizations/[organizationId]/teams/route.ts": {
    role: "member",
    check: "fetchAndCheckIsMember",
  },
  "GET app/api/organizations/[organizationId]/teams/[teamId]/route.ts": {
    role: "member",
    check: "getTeamAccess",
  },
};

/**
 * Every method without a signed-in or admin wrapper. Apple's root certificates
 * are fixed in the code and the Teams bot library fetches its keys itself, so
 * their webhook tests prove refusals only.
 */
export const OTHER_METHODS: Record<string, OtherAccess> = {
  "GET app/.well-known/apple-app-site-association/route.ts": {
    group: "open",
    reason: "public app link file for the iOS app",
  },
  "GET app/.well-known/assetlinks.json/route.ts": {
    group: "open",
    reason: "public app link file for the Android app",
  },
  "GET app/.well-known/microsoft-officeaddins-allowed.json/route.ts": {
    group: "open",
    reason: "public file that lists the allowed Office add-ins",
  },
  "GET app/.well-known/oauth-authorization-server/api/auth/route.ts": {
    group: "open",
    reason: "public sign-in server metadata",
  },
  "GET app/.well-known/oauth-authorization-server/route.ts": {
    group: "open",
    reason: "public sign-in server metadata",
  },
  "GET app/.well-known/oauth-protected-resource/mcp/route.ts": {
    group: "open",
    reason: "public resource metadata for the assistant server",
  },
  "GET app/.well-known/oauth-protected-resource/route.ts": {
    group: "open",
    reason: "public resource metadata",
  },
  "GET app/.well-known/openapi.json/route.ts": {
    group: "open",
    reason: "public API description",
  },
  "POST app/api/ai/analyze-sender-pattern/route.ts": {
    group: "secret",
    check: "isValidInternalApiKey",
  },
  "POST app/api/ai/digest/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/ai/digest/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/apple/webhook/route.ts": {
    group: "signature",
    check: "verifyAppleNotificationPayload",
  },
  "PUT app/api/auth/[...all]/route.ts": {
    group: "open",
    reason: "sign-in library handlers",
  },
  "PATCH app/api/auth/[...all]/route.ts": {
    group: "open",
    reason: "sign-in library handlers",
  },
  "DELETE app/api/auth/[...all]/route.ts": {
    group: "open",
    reason: "sign-in library handlers",
  },
  "POST app/api/auth/[...all]/route.ts": {
    group: "open",
    reason: "sign-in library handlers",
  },
  "GET app/api/auth/[...all]/route.ts": {
    group: "open",
    reason: "sign-in library handlers",
  },
  "POST app/api/automation-jobs/execute/queue/route.ts": {
    group: "queue",
    check: "handleCallback",
  },
  "POST app/api/automation-jobs/execute/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/bulk-inbox-action/process/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/bulk-inbox-action/process/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/chat-read/slack/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "POST app/api/chat-read/slack/events/route.ts": {
    group: "signature",
    check: "handleChatReadSlackEvent",
  },
  "GET app/api/chat-read/teams/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "POST app/api/chat-read/teams/notifications/route.ts": {
    group: "signature",
    check: "handleTeamsChatNotification",
  },
  "POST app/api/clean/gmail/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/clean/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/cron/automation-jobs/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/automation-jobs/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/bulk-inbox-action-recovery/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/bulk-inbox-action-recovery/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/chat-read-teams/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/chat-read-teams/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/cron/draft-cleanup/account/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/cron/draft-cleanup/account/route.ts": {
    group: "secret",
    check: "isAuthorizedCronOrInternalRequest",
  },
  "GET app/api/cron/draft-cleanup/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/draft-cleanup/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/email-send-operation-retention/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/email-send-operation-retention/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/engine-calendar/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/engine-calendar/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/engine-mail/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/engine-mail/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/engine-sync/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/engine-sync/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/imap-sync/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/imap-sync/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/indexnow/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "GET app/api/cron/mail-daily-check/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/mail-daily-check/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/mail-work/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/mail-work/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/mobile-push-retention/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/mobile-push-retention/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/reasoning-retention/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/reasoning-retention/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/scheduled-actions/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/scheduled-actions/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/storage-sync/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/storage-sync/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/cron/workflows/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/cron/workflows/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/deployment/route.ts": {
    group: "open",
    reason: "answers the deployment id only",
  },
  "GET app/api/digest-preview/route.ts": {
    group: "open",
    reason: "renders the digest template with sample content",
  },
  "POST app/api/follow-up-reminders/account/queue/route.ts": {
    group: "queue",
    check: "handleCallback",
  },
  "POST app/api/follow-up-reminders/account/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/follow-up-reminders/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/follow-up-reminders/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/google/calendar/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/google/drive/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/google/linking/callback/route.ts": {
    group: "own",
    reason: "session read in the method and a signed sign-in state",
  },
  "POST app/api/google/webhook/route.ts": {
    group: "signature",
    check: "googlePubSubToken",
  },
  "GET app/api/health/route.ts": { group: "secret", check: "HEALTH_API_KEY" },
  "GET app/api/image-proxy/route.ts": {
    group: "signature",
    check: "handleImageProxyRequest",
  },
  "HEAD app/api/image-proxy/route.ts": {
    group: "signature",
    check: "handleImageProxyRequest",
  },
  "POST app/api/lemon-squeezy/webhook/route.ts": {
    group: "signature",
    check: "lemonSqueezySigningSecret",
  },
  "POST app/api/loops/webhook/route.ts": {
    group: "signature",
    check: "verifyStandardWebhook",
  },
  "POST app/api/mail-add-ins/gmail/token/route.ts": {
    group: "own",
    reason: "session read in the method",
  },
  "POST app/api/mail-add-ins/outlook/token/route.ts": {
    group: "signature",
    check: "verifyOutlookAddInToken",
  },
  "POST app/api/mcp-server/route.ts": {
    group: "own",
    reason: "assistant bearer token checked before the server runs",
  },
  "OPTIONS app/api/mcp-server/route.ts": {
    group: "open",
    reason: "cross-origin preflight answer",
  },
  "GET app/api/mcp-server/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "GET app/api/mcp/[integration]/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/mcp/[integration]/provider-callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/meeting-briefs/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/meeting-briefs/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/meeting-recorder/process/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/meeting-recorder/process/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/meeting-recorder/schedule/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/meeting-recorder/schedule/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/meeting-recorder/transcript/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/meeting-recorder/transcript/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/mobile-auth/browser-start/route.ts": {
    group: "open",
    reason: "starts the mobile sign-in",
  },
  "GET app/api/mobile-auth/callback/route.ts": {
    group: "own",
    reason: "sign-in state of the mobile sign-in",
  },
  "POST app/api/mobile-auth/exchange-code/route.ts": {
    group: "own",
    reason: "one-time code with its code verifier",
  },
  "POST app/api/mobile-auth/start/route.ts": {
    group: "open",
    reason: "starts the mobile sign-in",
  },
  "POST app/api/mobile-review/sign-in/route.ts": {
    group: "own",
    reason: "review sign-in code",
  },
  "GET app/api/mobile-review/status/route.ts": {
    group: "open",
    reason: "answers whether review sign-in is on",
  },
  "GET app/api/oauth/linking/browser-start/route.ts": {
    group: "own",
    reason: "session read in the method and a signed sign-in state",
  },
  "GET app/api/outlook/admin-consent/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/outlook/admin-consent/route.ts": {
    group: "open",
    reason: "starts the admin consent with a signed state",
  },
  "GET app/api/outlook/calendar/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/outlook/drive/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/outlook/linking/callback/route.ts": {
    group: "own",
    reason: "session read in the method and a signed sign-in state",
  },
  "GET app/api/outlook/watch/all/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/outlook/watch/all/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/outlook/webhook/route.ts": {
    group: "signature",
    check: "outlookClientState",
  },
  "GET app/api/public/booking-links/[slug]/availability/route.ts": {
    group: "open",
    reason: "public booking page availability",
  },
  "GET app/api/public/booking-links/[slug]/route.ts": {
    group: "open",
    reason: "public booking page",
  },
  "POST app/api/public/bookings/[id]/cancel/route.ts": {
    group: "own",
    reason: "booking token from the confirmation",
  },
  "POST app/api/public/bookings/[id]/reschedule/route.ts": {
    group: "own",
    reason: "booking token from the confirmation",
  },
  "POST app/api/public/bookings/route.ts": {
    group: "open",
    reason: "public booking form",
  },
  "POST app/api/raven/session-check/route.ts": {
    group: "signature",
    check: "verifyRavenAssertion",
  },
  "POST app/api/recall/webhook/route.ts": {
    group: "signature",
    check: "verifyStandardWebhook",
  },
  "POST app/api/reply-tracker/disable-unused-auto-draft/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/resend/digest/all/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/resend/digest/all/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/resend/digest/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/resend/digest/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/resend/inbox-health/all/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/resend/inbox-health/all/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/resend/inbox-health/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/resend/inbox-health/route.ts": {
    group: "secret",
    check: "isAuthorizedCronOrInternalRequest",
  },
  "GET app/api/resend/summary/all/route.ts": {
    group: "secret",
    check: "hasCronSecret",
  },
  "POST app/api/resend/summary/all/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "POST app/api/resend/summary/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/resend/summary/route.ts": {
    group: "secret",
    check: "isAuthorizedCronOrInternalRequest",
  },
  "GET app/api/salesforce/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "POST app/api/scheduled-actions/execute/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/scheduled-emails/execute/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/slack/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "POST app/api/slack/commands/route.ts": {
    group: "signature",
    check: "validateSlackWebhookRequest",
  },
  "POST app/api/slack/events/route.ts": {
    group: "signature",
    check: "validateSlackWebhookRequest",
  },
  "POST app/api/snoozed-threads/execute/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "GET app/api/sso/signin/route.ts": {
    group: "open",
    reason: "starts the single sign-on",
  },
  "GET app/api/storage/box/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "GET app/api/storage/dropbox/callback/route.ts": {
    group: "own",
    reason: "signed sign-in state compared with its cookie",
  },
  "POST app/api/stripe/invoice-email/queue/route.ts": {
    group: "queue",
    check: "createForwardingQueueHandler",
  },
  "POST app/api/stripe/invoice-email/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/stripe/webhook/route.ts": {
    group: "signature",
    check: "stripeWebhookSecret",
  },
  "POST app/api/teams/events/route.ts": {
    group: "signature",
    check: "handleMessagingWebhookRoute",
  },
  "POST app/api/telegram/events/route.ts": {
    group: "signature",
    check: "handleMessagingWebhookRoute",
  },
  "GET app/api/unsubscribe/route.ts": {
    group: "own",
    reason: "one-time unsubscribe token",
  },
  "POST app/api/unsubscribe/route.ts": {
    group: "own",
    reason: "one-time unsubscribe token",
  },
  "POST app/api/user/categorize/senders/batch/route.ts": {
    group: "secret",
    check: "withQstashOrInternal",
  },
  "POST app/api/user/categorize/senders/batch/simple/route.ts": {
    group: "secret",
    check: "isValidInternalApiKey",
  },
  "POST app/api/user/complete-registration/route.ts": {
    group: "own",
    reason: "session read in the method",
  },
  "GET app/api/user/me/route.ts": {
    group: "own",
    reason: "session read in the method",
  },
  "GET app/api/v1/[...path]/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "POST app/api/v1/[...path]/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "PUT app/api/v1/[...path]/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "PATCH app/api/v1/[...path]/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "DELETE app/api/v1/[...path]/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "POST app/api/v1/openapi.json/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/openapi.json/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/openapi.json/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/openapi.json/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "GET app/api/v1/openapi.json/route.ts": {
    group: "open",
    reason: "public API description",
  },
  "POST app/api/v1/openapi/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/openapi/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/openapi/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/openapi/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "GET app/api/v1/openapi/route.ts": {
    group: "open",
    reason: "public API description",
  },
  "GET app/api/v1/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "POST app/api/v1/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "PUT app/api/v1/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "PATCH app/api/v1/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "DELETE app/api/v1/route.ts": {
    group: "open",
    reason: "not found for an unknown public API path",
  },
  "POST app/api/v1/rules/[id]/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/rules/[id]/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/rules/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/rules/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/rules/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "GET app/api/v1/senders/unsubscribe/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/senders/unsubscribe/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/senders/unsubscribe/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/senders/unsubscribe/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "POST app/api/v1/stats/by-period/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/stats/by-period/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/stats/by-period/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/stats/by-period/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "POST app/api/v1/stats/response-time/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PUT app/api/v1/stats/response-time/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "PATCH app/api/v1/stats/response-time/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "DELETE app/api/v1/stats/response-time/route.ts": {
    group: "open",
    reason: "method not allowed",
  },
  "GET app/api/watch/all/route.ts": { group: "secret", check: "hasCronSecret" },
  "POST app/api/watch/all/route.ts": {
    group: "secret",
    check: "hasPostCronSecret",
  },
  "GET app/api/wopi/files/[fileId]/contents/route.ts": {
    group: "signature",
    check: "authorizeWopi",
  },
  "POST app/api/wopi/files/[fileId]/contents/route.ts": {
    group: "signature",
    check: "authorizeWopi",
  },
  "GET app/api/wopi/files/[fileId]/route.ts": {
    group: "signature",
    check: "authorizeWopi",
  },
  "POST app/api/wopi/files/[fileId]/route.ts": {
    group: "signature",
    check: "authorizeWopi",
  },
  "GET app/f/[token]/route.ts": {
    group: "own",
    reason: "signed file link token",
  },
  "HEAD app/f/[token]/route.ts": {
    group: "own",
    reason: "signed file link token",
  },
  "POST app/f/[token]/route.ts": {
    group: "own",
    reason: "signed file link token",
  },
  "GET app/indexnow-key.txt/route.ts": {
    group: "open",
    reason: "public IndexNow key file",
  },
  "GET app/llms.txt/route.ts": {
    group: "open",
    reason: "public description for language models",
  },
  "POST app/mcp/route.ts": {
    group: "own",
    reason: "assistant bearer token checked before the server runs",
  },
  "OPTIONS app/mcp/route.ts": {
    group: "open",
    reason: "cross-origin preflight answer",
  },
  "GET app/mcp/route.ts": { group: "open", reason: "method not allowed" },
  "GET app/openapi.json/route.ts": {
    group: "open",
    reason: "public API description",
  },
  "GET app/outlook-addin/manifest.xml/route.ts": {
    group: "open",
    reason: "public Outlook add-in manifest",
  },
  "GET app/outlook-addin/pane/route.ts": {
    group: "open",
    reason: "public Outlook add-in page",
  },
  "GET app/outlook-addin/script/route.ts": {
    group: "open",
    reason: "public Outlook add-in script",
  },
  "GET app/t/[token]/route.ts": {
    group: "own",
    reason: "signed sent-message open token",
  },
  "HEAD app/t/[token]/route.ts": {
    group: "own",
    reason: "signed sent-message open token",
  },
};

import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { sendInboxHealthEmailBody } from "../validation";

export const maxDuration = 60;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "resend/inbox-health/queue",
    schema: sendInboxHealthEmailBody,
    path: "/api/resend/inbox-health",
    invalidPayloadMessage: "Invalid resend inbox health queue payload",
    visibilityTimeoutSeconds: 55,
    maxDeliveryAttempts: 5,
    getLoggerContext: (payload) => ({
      emailAccountId: payload.emailAccountId,
    }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

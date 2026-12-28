import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { sendSummaryEmailBody } from "../validation";

export const maxDuration = 300;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "resend/summary/queue",
    schema: sendSummaryEmailBody,
    path: "/api/resend/summary",
    invalidPayloadMessage: "Invalid resend summary queue payload",
    visibilityTimeoutSeconds: 295,
    getLoggerContext: (payload) => ({
      emailAccountId: payload.emailAccountId,
    }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

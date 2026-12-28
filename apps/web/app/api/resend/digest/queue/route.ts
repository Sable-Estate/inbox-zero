import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { sendDigestEmailBody } from "../validation";

export const maxDuration = 60;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "resend/digest/queue",
    schema: sendDigestEmailBody,
    path: "/api/resend/digest",
    invalidPayloadMessage: "Invalid resend digest queue payload",
    visibilityTimeoutSeconds: 55,
    getLoggerContext: (payload) => ({
      emailAccountId: payload.emailAccountId,
    }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { digestBody } from "../validation";

export const maxDuration = 60;

export const POST = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "ai/digest/queue",
    schema: digestBody,
    path: "/api/ai/digest",
    invalidPayloadMessage: "Invalid AI digest queue payload",
    visibilityTimeoutSeconds: 55,
    getLoggerContext: (payload) => ({
      emailAccountId: payload.emailAccountId,
      messageId: payload.message.id,
    }),
  }),
);

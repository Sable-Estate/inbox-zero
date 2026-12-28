import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { bulkInboxActionProcessBody } from "../validation";

// Forwarding waits for the chunk, which runs for minutes.
export const maxDuration = 300;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "bulk-inbox-action/process/queue",
    schema: bulkInboxActionProcessBody,
    path: "/api/bulk-inbox-action/process",
    invalidPayloadMessage: "Invalid bulk inbox action queue payload",
    visibilityTimeoutSeconds: 330,
    getLoggerContext: (payload) => ({ bulkInboxActionJobId: payload.jobId }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

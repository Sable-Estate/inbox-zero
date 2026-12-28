import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { meetingRecorderProcessBody } from "../validation";

export const maxDuration = 60;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "meeting-recorder/process/queue",
    schema: meetingRecorderProcessBody,
    path: "/api/meeting-recorder/process",
    invalidPayloadMessage: "Invalid meeting recorder process queue payload",
    visibilityTimeoutSeconds: 55,
    getLoggerContext: (payload) => ({ meetingId: payload.meetingId }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

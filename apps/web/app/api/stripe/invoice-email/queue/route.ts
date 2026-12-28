import { stripeInvoiceEmailBody } from "@/ee/billing/stripe/invoice-email";
import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";

export const maxDuration = 60;

const queueRoute = withVercelQueueHost(
  createForwardingQueueHandler({
    loggerScope: "stripe/invoice-email/queue",
    schema: stripeInvoiceEmailBody,
    path: "/api/stripe/invoice-email",
    invalidPayloadMessage: "Invalid Stripe invoice email queue payload",
    visibilityTimeoutSeconds: 55,
    getLoggerContext: ({ invoiceId }) => ({ invoiceId }),
  }),
);

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = queueRoute;

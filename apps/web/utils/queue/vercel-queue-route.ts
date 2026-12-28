import { isVercelQueueDispatchEnabled } from "@/utils/queue/vercel";

// A queue route is only an entry point where the Vercel queue delivers to it.
// Self-hosted deployments run the same work through dispatch.ts instead, so
// there the route answers as if it did not exist, before the queue library runs.
export function withVercelQueueHost(
  handler: (request: Request) => Promise<Response>,
) {
  return async (request: Request) => {
    if (!isVercelQueueDispatchEnabled())
      return new Response(null, { status: 404 });
    return handler(request);
  };
}

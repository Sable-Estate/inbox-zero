import { isVercelQueueDispatchEnabled } from "@/utils/queue/vercel";

// A queue route is only an entry point where the Vercel queue delivers to it.
// Self-hosted deployments run the same work through dispatch.ts instead, so
// there every method answers as if the route did not exist, before the queue
// library runs.
//
// On the queue host, a delivery is taken only in the form where the library
// fetches the message from the queue service by id. A delivery that carries its
// own receipt handle and body is run by the library without asking the service,
// so it is refused.
export function withVercelQueueHost(
  handler: (request: Request) => Promise<Response>,
) {
  const POST = async (request: Request) => {
    if (!isVercelQueueDispatchEnabled()) return notFound();
    if (request.headers.has("ce-vqsreceipthandle")) return notFound();
    return handler(request);
  };
  const other = async (_request: Request) => {
    if (!isVercelQueueDispatchEnabled()) return notFound();
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  };
  return {
    GET: other,
    HEAD: other,
    POST,
    PUT: other,
    PATCH: other,
    DELETE: other,
    OPTIONS: other,
  };
}

function notFound() {
  return new Response(null, { status: 404 });
}

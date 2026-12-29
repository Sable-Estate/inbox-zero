import { z } from "zod";
import { withAuth } from "@/utils/middleware";
import { isFullSearchDate } from "@/utils/search/search-words";
import {
  type SearchItem,
  type SearchSourceEvent,
  type SearchSourceKind,
  type SearchSourceStatus,
  type SearchTotals,
  searchEverything,
} from "@/utils/search/search-everything";

export type SearchStreamLine =
  | SearchSourceEvent
  | {
      type: "done";
      error?: true;
      items: SearchItem[];
      sources: SearchSourceStatus[];
      totals: SearchTotals;
    };

const searchSourceSchema = z.enum(["mail", "chats", "files", "events"]);

const isoDateStringSchema = z.string().trim().min(1).refine(isFullSearchDate, {
  message: "Must be a full day or full time (ISO 8601)",
});

const searchQuerySchema = z.object({
  text: z.string().optional(),
  person: z.string().optional(),
  from: isoDateStringSchema.optional(),
  to: isoDateStringSchema.optional(),
  sources: z.array(searchSourceSchema).optional(),
  limit: z.coerce.number().int().min(1).max(20).optional(),
  emailAccountIds: z.array(z.string().trim().min(1)).optional(),
  thread: z.string().trim().min(1).optional(),
});

export const GET = withAuth("search", async (request) => {
  const { userId } = request.auth;
  const params = parseSearchQueryParams(new URL(request.url).searchParams);
  const logger = request.logger;
  const encoder = new TextEncoder();

  let abortAndClose = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const abortController = new AbortController();

      const close = () => {
        if (closed) return;
        closed = true;
        request.signal.removeEventListener("abort", onRequestAbort);
        try {
          controller.close();
        } catch {
          // Reader may already have cancelled the stream.
        }
      };

      const onRequestAbort = () => {
        abortController.abort(request.signal.reason);
        close();
      };

      abortAndClose = () => {
        abortController.abort();
        close();
      };

      const sendLine = (line: SearchStreamLine) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        } catch {
          abortAndClose();
        }
      };

      request.signal.addEventListener("abort", onRequestAbort, { once: true });
      if (request.signal.aborted) {
        onRequestAbort();
        return;
      }

      searchEverything({
        userId,
        text: params.text,
        person: params.person,
        from: params.from,
        to: params.to,
        sources: params.sources,
        limit: params.limit,
        emailAccountIds: params.emailAccountIds,
        thread: params.thread,
        signal: abortController.signal,
        logger,
        onSourceResult: sendLine,
      })
        .then((result) => {
          sendLine({
            type: "done",
            items: result.items,
            sources: result.sources,
            totals: result.totals,
          });
        })
        .catch((error) => {
          if (abortController.signal.aborted) return;
          logger.warn("Search stream failed", {
            errorName: error instanceof Error ? error.name : "UnknownError",
          });
          sendLine({
            type: "done",
            error: true,
            items: [],
            sources: [],
            totals: {
              totalItems: 0,
              sourcesTotal: 0,
              sourcesDone: 0,
              sourcesOk: 0,
              hasMore: false,
            },
          });
        })
        .finally(close);
    },
    cancel() {
      abortAndClose();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
});

function parseSearchQueryParams(searchParams: URLSearchParams): {
  text?: string;
  person?: string;
  from?: string;
  to?: string;
  sources?: SearchSourceKind[];
  limit?: number;
  emailAccountIds?: string[];
  thread?: string;
} {
  const rawSources = parseListParam(searchParams.getAll("sources"));
  const rawAccountIds = parseListParam([
    ...searchParams.getAll("emailAccountId"),
    ...searchParams.getAll("emailAccountIds"),
  ]);

  return searchQuerySchema.parse({
    text: searchParams.get("text") ?? undefined,
    person: searchParams.get("person") ?? undefined,
    from: searchParams.get("from") ?? undefined,
    to: searchParams.get("to") ?? undefined,
    sources: rawSources,
    limit: searchParams.get("limit") ?? undefined,
    emailAccountIds: rawAccountIds,
    thread: searchParams.get("thread") ?? undefined,
  });
}

function parseListParam(values: string[]): string[] | undefined {
  if (values.length === 0) return;
  const items = values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

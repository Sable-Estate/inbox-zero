import { withAuth } from "@/utils/middleware";
import { readFileBytes } from "@/utils/projects/item";
import { outcome } from "@/utils/projects/outcome";

// Files are downloads, never shown in the page.
export const GET = withAuth("user/projects/file", async (request, context) => {
  const { projectId, shareId } = await context.params;
  const result = await outcome(() =>
    readFileBytes(request.auth.userId, projectId, shareId),
  );
  if (result.status === "unreachable")
    return new Response("Projects can't be reached right now", { status: 503 });
  if (result.status === "unavailable")
    return new Response("This page isn't available", { status: 404 });
  const { name, mime, size, stream } = result.data;
  return new Response(stream, {
    headers: {
      "content-type": mime,
      "content-length": String(size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
    },
  });
});

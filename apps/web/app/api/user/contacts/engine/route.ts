import { NextResponse } from "next/server";
import { z } from "zod";
import { suggestEngineContacts } from "@/utils/engine/contacts";
import { withEmailAccount } from "@/utils/middleware";

const query = z.object({ query: z.string().trim().max(200) });

export type EngineContactsResponse = {
  contacts: Awaited<ReturnType<typeof suggestEngineContacts>>;
};

export const GET = withEmailAccount("user/contacts/engine", async (request) => {
  const { query: text } = query.parse({
    query: new URL(request.url).searchParams.get("query") ?? "",
  });
  const contacts = await suggestEngineContacts({
    userId: request.auth.userId,
    query: text,
  });
  return NextResponse.json({ contacts } satisfies EngineContactsResponse);
});

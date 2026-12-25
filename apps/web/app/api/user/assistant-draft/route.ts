import { NextResponse } from "next/server";
import { withEmailProvider } from "@/utils/middleware";
import { getAssistantDraftMessageId } from "@/utils/reply-tracker/draft-tracking";

export type AssistantDraftResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailProvider(
  "user/assistant-draft",
  async (request) => {
    const threadId = request.nextUrl.searchParams.get("threadId");
    if (!threadId) {
      return NextResponse.json(
        { error: "Thread ID is required" },
        { status: 400 },
      );
    }

    return NextResponse.json(
      await getData({
        emailAccountId: request.auth.emailAccountId,
        threadId,
        provider: request.emailProvider,
      }),
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

async function getData(...args: Parameters<typeof getAssistantDraftMessageId>) {
  const draftMessageId = await getAssistantDraftMessageId(...args);
  return { draftMessageId };
}

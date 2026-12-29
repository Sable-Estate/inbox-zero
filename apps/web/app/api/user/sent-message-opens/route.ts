import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";
import { SENT_MESSAGE_OPEN_THREAD_ID_LIMIT } from "@/utils/email/sent-message-open/sent-message-open";

const threadIdSchema = z.string().min(1).max(512);

export type GetSentMessageOpensResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount(
  "user/sent-message-opens",
  async (request) => {
    const threadId = request.nextUrl.searchParams.get("threadId");
    const threadIdsParam = request.nextUrl.searchParams.get("threadIds");
    const threadIds = threadId
      ? [threadId]
      : (threadIdsParam?.split(",").filter(Boolean) ?? []);

    if (threadIds.length === 0) {
      return NextResponse.json(
        { error: "Thread ID is required" },
        { status: 400 },
      );
    }
    if (threadIds.length > SENT_MESSAGE_OPEN_THREAD_ID_LIMIT) {
      return NextResponse.json(
        { error: "Too many thread IDs" },
        { status: 400 },
      );
    }

    const parsed = z.array(threadIdSchema).safeParse(threadIds);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid thread ID" }, { status: 400 });
    }

    return NextResponse.json(
      await getData(request.auth.emailAccountId, parsed.data),
      { headers: { "Cache-Control": "no-store" } },
    );
  },
);

async function getData(emailAccountId: string, threadIds: string[]) {
  const rows = await prisma.sentMessageOpen.findMany({
    where: {
      emailAccountId,
      threadId: { in: threadIds },
      messageId: { not: null },
    },
    select: {
      messageId: true,
      threadId: true,
      firstOpenedAt: true,
      lastOpenedAt: true,
      openCount: true,
      autoLoadedAt: true,
      // Only this person's own links that still belong to one conversation.
      fileLinks: {
        where: {
          leftConversationAt: null,
          firstOpenedAt: { not: null },
          user: { emailAccounts: { some: { id: emailAccountId } } },
        },
        select: { firstOpenedAt: true, lastOpenedAt: true, openCount: true },
      },
    },
  });

  const opens: Record<
    string,
    {
      messageId: string;
      threadId: string | null;
      firstOpenedAt: string | null;
      lastOpenedAt: string | null;
      openCount: number;
      autoLoadedAt: string | null;
      fileFirstOpenedAt: string | null;
      fileLastOpenedAt: string | null;
      fileOpenCount: number;
    }
  > = {};

  for (const row of rows) {
    if (!row.messageId) continue;
    const files = row.fileLinks.filter((link) => link.firstOpenedAt);
    const fileFirst = minDate(files.map((link) => link.firstOpenedAt));
    const fileLast = maxDate(files.map((link) => link.lastOpenedAt));
    opens[row.messageId] = {
      messageId: row.messageId,
      threadId: row.threadId,
      firstOpenedAt: row.firstOpenedAt?.toISOString() ?? null,
      lastOpenedAt: row.lastOpenedAt?.toISOString() ?? null,
      openCount: row.openCount,
      autoLoadedAt: row.autoLoadedAt?.toISOString() ?? null,
      fileFirstOpenedAt: fileFirst?.toISOString() ?? null,
      fileLastOpenedAt: fileLast?.toISOString() ?? null,
      fileOpenCount: files.reduce((sum, link) => sum + link.openCount, 0),
    };
  }

  return { opens };
}

function minDate(dates: Array<Date | null>) {
  const present = dates.filter((date): date is Date => Boolean(date));
  return present.length
    ? new Date(Math.min(...present.map((date) => date.getTime())))
    : null;
}

function maxDate(dates: Array<Date | null>) {
  const present = dates.filter((date): date is Date => Boolean(date));
  return present.length
    ? new Date(Math.max(...present.map((date) => date.getTime())))
    : null;
}

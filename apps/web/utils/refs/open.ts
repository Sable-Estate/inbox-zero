import { env } from "@/env";
import prisma from "@/utils/prisma";
import { listMcpEmailAccounts } from "@/utils/mcp/account-selection";
import { getSavedOutput } from "@/utils/outputs/get-output";
import { prefixPath } from "@/utils/path";
import { readRefId } from "./read-ref";

export type OpenRefResult =
  | { status: "unknown" }
  | { status: "deleted" }
  | {
      status: "ok";
      kind: "output";
      ref: string;
      title: string;
      link?: string;
      date: string;
      text: string;
      appName: string | null;
      sources: NonNullable<
        Awaited<ReturnType<typeof getSavedOutput>>
      >["sources"];
    }
  | {
      status: "ok";
      kind: "rule";
      ref: string;
      title: string;
      link: string;
      date: string;
      id: string;
      emailAccountId: string;
    };

// Opens one thing by its short id, for the tool now and search later.
// Nobody sees another person's id: it answers exactly like an unknown one.
// A thing that is gone or soft-deleted answers as deleted, without title or
// text. Every lookup also requires the thing's current owner to be the asker.
export async function openByRef({
  userId,
  ref: typed,
}: {
  userId: string;
  ref: string;
}): Promise<OpenRefResult> {
  const ref = readRefId(typed);
  if (!ref) return { status: "unknown" };
  const row = await prisma.ref.findFirst({
    where: { userId, shortId: ref },
    select: { kind: true, targetId: true },
  });
  if (!row) return { status: "unknown" };

  if (row.kind === "output") {
    const output = await prisma.savedOutput.findFirst({
      where: { id: row.targetId },
      select: {
        userId: true,
        deletedAt: true,
        sources: {
          where: { emailAccountId: { not: null } },
          orderBy: { order: "asc" },
          take: 1,
          select: { emailAccountId: true },
        },
      },
    });
    if (!output) return { status: "deleted" };
    if (output.userId !== userId) return { status: "unknown" };
    if (output.deletedAt) return { status: "deleted" };
    const content = await getSavedOutput({ userId, outputId: row.targetId });
    if (!content) return { status: "deleted" };
    const emailAccountId =
      output.sources[0]?.emailAccountId ??
      (await listMcpEmailAccounts(userId))[0]?.id;
    return {
      status: "ok",
      kind: "output",
      ref,
      title: content.title,
      ...(emailAccountId && {
        link: `${env.NEXT_PUBLIC_BASE_URL}${prefixPath(emailAccountId, `/outputs/${row.targetId}`)}`,
      }),
      date: content.madeAt.toISOString(),
      text: content.text,
      appName: content.appName,
      sources: content.sources,
    };
  }

  const rule = await prisma.rule.findFirst({
    where: { id: row.targetId },
    select: {
      id: true,
      name: true,
      createdAt: true,
      emailAccountId: true,
      emailAccount: { select: { userId: true } },
    },
  });
  if (!rule) return { status: "deleted" };
  if (rule.emailAccount.userId !== userId) return { status: "unknown" };
  return {
    status: "ok",
    kind: "rule",
    ref,
    title: rule.name,
    // The rule page finds a rule only in its own mailbox.
    link: `${env.NEXT_PUBLIC_BASE_URL}${prefixPath(rule.emailAccountId, `/assistant/rule/${rule.id}`)}`,
    date: rule.createdAt.toISOString(),
    id: rule.id,
    emailAccountId: rule.emailAccountId,
  };
}

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";

vi.mock("@/utils/middleware", () => ({
  withAuth: (_scope: string, handler: unknown) => handler,
}));
vi.mock("@/utils/prisma");

import { GET } from "./route";

const routeContext = { params: Promise.resolve({}) };

function request(query: string) {
  const req = new NextRequest(
    `http://localhost/api/user/storage/source-message?${query}`,
  );
  (req as unknown as { auth: unknown }).auth = { userId: "user_1" };
  return req;
}

const ownRow = {
  from: "Tom Reyes <tom@example.com>",
  fromName: "Tom Reyes",
  date: new Date("2026-03-10T10:00:00.000Z"),
  threadId: "thread-1",
  messageId: "msg-1",
  emailAccountId: "acc_1",
  emailAccount: { email: "me@example.com", mailboxName: "Work" },
};

describe("GET /api/user/storage/source-message", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the sender, day and mailbox of the person's own message", async () => {
    prisma.emailMessage.findFirst.mockResolvedValue(ownRow as never);
    const res = await GET(
      request("messageId=msg-1&emailAccountId=acc_1"),
      routeContext,
    );
    const body = await res.json();
    expect(body.message).toMatchObject({
      sender: "Tom Reyes",
      threadId: "thread-1",
      emailAccountId: "acc_1",
      mailbox: "Work",
    });
    expect(prisma.emailMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          messageId: "msg-1",
          emailAccountId: "acc_1",
          emailAccount: { userId: "user_1" },
        },
      }),
    );
  });

  it("returns null when the message row is not found", async () => {
    prisma.emailMessage.findFirst.mockResolvedValue(null as never);
    const res = await GET(
      request("messageId=missing&emailAccountId=acc_1"),
      routeContext,
    );
    expect((await res.json()).message).toBeNull();
  });

  it("never reads another person's message: the query is pinned to the user", async () => {
    prisma.emailMessage.findFirst.mockResolvedValue(null as never);
    await GET(
      request("messageId=their-msg&emailAccountId=acc_other"),
      routeContext,
    );
    expect(prisma.emailMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ emailAccount: { userId: "user_1" } }),
      }),
    );
  });

  it("returns null when the messageId or mailbox is missing", async () => {
    const res = await GET(request("messageId=msg-1"), routeContext);
    expect((await res.json()).message).toBeNull();
    expect(prisma.emailMessage.findFirst).not.toHaveBeenCalled();
  });
});

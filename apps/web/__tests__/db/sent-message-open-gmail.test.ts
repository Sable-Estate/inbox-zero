import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/prisma";
import { auth } from "@/utils/auth";
import { POST } from "@/app/api/mail-add-ins/gmail/token/route";
import { isSentMessageOpenTokenOfMailbox } from "@/utils/email/sent-message-open/sent-message-open.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));

const people = {
  a: {
    userId: "gmail-user-a",
    mailbox: "gmail-mailbox-a",
    email: "gmail-a@example.com",
  },
  b: {
    userId: "gmail-user-b",
    mailbox: "gmail-mailbox-b",
    email: "gmail-b@example.com",
  },
};

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "Gmail extension token route (real database)",
  { timeout: 60_000 },
  () => {
    beforeEach(async () => {
      await cleanup();
      for (const person of Object.values(people)) {
        await prisma.user.create({
          data: { id: person.userId, email: `owner-${person.email}` },
        });
        const account = await prisma.account.create({
          data: {
            userId: person.userId,
            provider: "google",
            providerAccountId: `provider-${person.userId}`,
          },
        });
        await prisma.emailAccount.create({
          data: {
            id: person.mailbox,
            accountId: account.id,
            userId: person.userId,
            email: person.email,
            sentMessageOpenTrackingChoice: true,
          },
        });
      }
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    it("gives a person a picture address for their own mailbox, and saves nothing", async () => {
      signedInAs("a");
      const response = await ask(people.a.email);
      expect(response.status).toBe(200);
      const token = (await response.text()).split("/t/")[1];
      expect(isSentMessageOpenTokenOfMailbox(token, people.a.mailbox)).toBe(
        true,
      );
      expect(await prisma.sentMessageOpen.count()).toBe(0);
    });

    it("gives B nothing when B's sign-in names A's address", async () => {
      signedInAs("b");
      const response = await ask(people.a.email);
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
    });

    it("gives nothing without a sign-in", async () => {
      vi.mocked(auth).mockResolvedValue(null as never);
      expect((await ask(people.a.email)).status).toBe(204);
    });

    it("gives nothing when read status is off", async () => {
      await prisma.emailAccount.update({
        where: { id: people.a.mailbox },
        data: { sentMessageOpenTrackingChoice: false },
      });
      signedInAs("a");
      expect((await ask(people.a.email)).status).toBe(204);
    });
  },
);

function signedInAs(name: "a" | "b") {
  vi.mocked(auth).mockResolvedValue({
    user: { id: people[name].userId },
  } as never);
}

function ask(emailAddress: string) {
  return POST(
    new Request("https://app.example.com/api/mail-add-ins/gmail/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ emailAddress }),
    }),
  );
}

async function cleanup() {
  const mailboxes = Object.values(people).map((p) => p.mailbox);
  const users = Object.values(people).map((p) => p.userId);
  await prisma.sentMessageOpen.deleteMany({
    where: { emailAccountId: { in: mailboxes } },
  });
  await prisma.emailAccount.deleteMany({ where: { id: { in: mailboxes } } });
  await prisma.account.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}

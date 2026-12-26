import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

vi.mock("server-only", () => ({}));

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;
const emails = {
  home: "sent-from-home@example.com",
  own: "sent-from-own@example.com",
  other: "sent-from-other@example.com",
};

describe.skipIf(!RUN_DB_TESTS)(
  "scheduled lists name the mailbox a letter leaves from (real database)",
  { timeout: 60_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let service: typeof import("@/utils/scheduled-email/service");
    let ids: { home: string; own: string; other: string };

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      service = await import("@/utils/scheduled-email/service");
    });

    beforeEach(async () => {
      await cleanup();
      ids = {
        home: await seedAccount(emails.home, "u-home"),
        own: await seedAccount(emails.own, "u-home", true),
        other: await seedAccount(emails.other, "u-other"),
      };
    });

    afterAll(async () => {
      await cleanup();
      await prisma.$disconnect();
    });

    test("names the person's own other mailbox, for a chosen and a stored sender", async () => {
      const chosen = await schedule({
        email: { sendFrom: { emailAccountId: ids.own } },
      });
      const stored = await schedule({ sentFrom: { emailAccountId: ids.own } });
      const plain = await schedule({});

      const { scheduledEmails } = await service.listUpcomingScheduledEmails(
        ids.home,
      );
      const byId = new Map(
        scheduledEmails.map((row) => [row.id, row.sentFrom]),
      );

      expect(byId.get(chosen)).toEqual({
        emailAccountId: ids.own,
        email: emails.own,
      });
      expect(byId.get(stored)).toEqual({
        emailAccountId: ids.own,
        email: emails.own,
      });
      expect(byId.get(plain)).toBeNull();
    });

    test("never names another person's mailbox", async () => {
      const row = await schedule({
        email: { sendFrom: { emailAccountId: ids.other } },
      });

      const { scheduledEmails } = await service.listUpcomingScheduledEmails(
        ids.home,
      );

      expect(
        scheduledEmails.find((item) => item.id === row)?.sentFrom,
      ).toBeNull();
    });

    async function schedule(extra: Record<string, unknown>) {
      const { email, ...rest } = extra as { email?: object };
      const created = await prisma.scheduledEmail.create({
        data: {
          emailAccountId: ids.home,
          clientMutationId: crypto.randomUUID(),
          payloadHash: "hash",
          sendAt: new Date(Date.now() + 3_600_000),
          payload: {
            email: { to: "ann@example.com", subject: "Plan", ...email },
            ...rest,
          },
        },
      });
      return created.id;
    }

    async function seedAccount(
      email: string,
      userKey: string,
      sameUser = false,
    ) {
      const userEmail = sameUser ? emails.home : email;
      const user =
        (await prisma.user.findUnique({ where: { email: userEmail } })) ??
        (await prisma.user.create({ data: { email: userEmail } }));
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: `provider-${email}-${userKey}`,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: { accountId: account.id, email, userId: user.id },
      });
      return emailAccount.id;
    }

    async function cleanup() {
      await prisma.user.deleteMany({
        where: { email: { in: [emails.home, emails.other] } },
      });
    }
  },
);

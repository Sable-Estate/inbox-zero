import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { auth } from "@/utils/auth";
import {
  actionClient,
  actionClientUser,
  adminActionClient,
} from "@/utils/actions/safe-action";

const ADMIN_EMAIL = "boss@admins.example";

vi.hoisted(() => {
  process.env.ADMINS = "boss@admins.example";
});

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => import("@/__tests__/mocks/sentry-nextjs.mock"));
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("@/utils/prisma", () => ({ default: createFakePrisma() }));

const alice = { id: "user-alice", email: "alice@mail.example" };
const bob = { id: "user-bob", email: "bob@mail.example" };
const boss = { id: "user-boss", email: ADMIN_EMAIL };

describe("safe action clients", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("signed-out person", () => {
    beforeEach(() => {
      vi.mocked(auth).mockResolvedValue(null as never);
    });

    it("is refused by actionClientUser", async () => {
      const body = vi.fn(async () => ({ ok: true }));
      const action = actionClientUser
        .metadata({ name: "test-user" })
        .action(body);

      const result = await action();

      expect(result.serverError).toBe("Unauthorized");
      expect(result.data).toBeUndefined();
      expect(body).not.toHaveBeenCalled();
    });

    it("is refused by actionClient even for a real mailbox", async () => {
      const body = vi.fn(async () => ({ ok: true }));
      const action = actionClient
        .metadata({ name: "test-account" })
        .action(body)
        .bind(null, "ea-alice");

      const result = await action();

      expect(result.serverError).toBe("Unauthorized");
      expect(body).not.toHaveBeenCalled();
    });

    it("is refused by adminActionClient", async () => {
      const body = vi.fn(async () => ({ ok: true }));
      const action = adminActionClient
        .metadata({ name: "test-admin" })
        .action(body);

      const result = await action();

      expect(result.serverError).toBe("Unauthorized");
      expect(body).not.toHaveBeenCalled();
    });
  });

  it("actionClient refuses another person's mailbox", async () => {
    signIn(alice);
    const body = vi.fn(async () => ({ ok: true }));
    const action = actionClient
      .metadata({ name: "test-account" })
      .action(body)
      .bind(null, "ea-bob");

    const result = await action();

    expect(result.serverError).toBe("Unauthorized");
    expect(result.data).toBeUndefined();
    expect(body).not.toHaveBeenCalled();
  });

  it("actionClient refuses a mailbox that does not exist", async () => {
    signIn(alice);
    const body = vi.fn(async () => ({ ok: true }));
    const action = actionClient
      .metadata({ name: "test-account" })
      .action(body)
      .bind(null, "ea-missing");

    const result = await action();

    expect(result.serverError).toBe("Unauthorized");
    expect(body).not.toHaveBeenCalled();
  });

  it("adminActionClient refuses a signed-in non-administrator", async () => {
    signIn(alice);
    const body = vi.fn(async () => ({ ok: true }));
    const action = adminActionClient
      .metadata({ name: "test-admin" })
      .action(body);

    const result = await action();

    expect(result.serverError).toBe("Unauthorized");
    expect(body).not.toHaveBeenCalled();
  });

  it("actionClientUser lets a signed-in person through", async () => {
    signIn(bob);
    const body = vi.fn(async ({ ctx }: { ctx: { userId: string } }) => ({
      userId: ctx.userId,
    }));
    const action = actionClientUser
      .metadata({ name: "test-user" })
      .action(body);

    const result = await action();

    expect(result.serverError).toBeUndefined();
    expect(result.data).toEqual({ userId: bob.id });
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("actionClient lets the owner use their own mailbox", async () => {
    signIn(alice);
    const body = vi.fn(
      async ({
        ctx,
        parsedInput,
      }: {
        ctx: { userId: string; emailAccountId: string; provider: string };
        parsedInput: { label: string };
      }) => ({
        userId: ctx.userId,
        emailAccountId: ctx.emailAccountId,
        provider: ctx.provider,
        label: parsedInput.label,
      }),
    );
    const action = actionClient
      .metadata({ name: "test-account" })
      .inputSchema(z.object({ label: z.string() }))
      .action(body)
      .bind(null, "ea-alice");

    const result = await action({ label: "Receipts" });

    expect(result.serverError).toBeUndefined();
    expect(result.data).toEqual({
      userId: alice.id,
      emailAccountId: "ea-alice",
      provider: "google",
      label: "Receipts",
    });
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("adminActionClient lets an administrator through", async () => {
    signIn({ ...boss, email: "  BOSS@Admins.Example " });
    const body = vi.fn(async () => ({ ok: true }));
    const action = adminActionClient
      .metadata({ name: "test-admin" })
      .action(body);

    const result = await action();

    expect(result.serverError).toBeUndefined();
    expect(result.data).toEqual({ ok: true });
    expect(body).toHaveBeenCalledTimes(1);
  });
});

function signIn(user: { id: string; email: string }) {
  vi.mocked(auth).mockResolvedValue({ user, session: {} } as never);
}

type Row = Record<string, unknown>;

function createFakePrisma() {
  const tables: Record<string, Row[]> = {
    user: [
      { id: "user-alice", email: "alice@mail.example" },
      { id: "user-bob", email: "bob@mail.example" },
      { id: "user-boss", email: "boss@admins.example" },
    ],
    account: [
      { id: "acc-alice", userId: "user-alice", provider: "google" },
      { id: "acc-bob", userId: "user-bob", provider: "microsoft" },
    ],
    emailAccount: [
      {
        id: "ea-alice",
        email: "alice@mail.example",
        userId: "user-alice",
        accountId: "acc-alice",
      },
      {
        id: "ea-bob",
        email: "bob@mail.example",
        userId: "user-bob",
        accountId: "acc-bob",
      },
    ],
  };
  const relations: Record<string, Record<string, [string, string]>> = {
    emailAccount: {
      account: ["account", "accountId"],
      user: ["user", "userId"],
    },
    account: { user: ["user", "userId"] },
  };

  function matches(table: string, row: Row, where: Row): boolean {
    return Object.entries(where).every(([key, condition]) => {
      if (!(key in row)) {
        throw new Error(`Fake prisma: unsupported where key ${table}.${key}`);
      }
      if (condition !== null && typeof condition === "object") {
        const ops = Object.keys(condition);
        if (ops.length !== 1 || ops[0] !== "equals") {
          throw new Error(
            `Fake prisma: unsupported operator(s) ${ops.join(",")} on ${table}.${key}`,
          );
        }
        return row[key] === (condition as { equals: unknown }).equals;
      }
      return row[key] === condition;
    });
  }

  function project(table: string, row: Row, select?: Row): Row {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [key, value] of Object.entries(select)) {
      if (!value) continue;
      const relation = relations[table]?.[key];
      if (relation) {
        const [target, foreignKey] = relation;
        const related = tables[target].find((r) => r.id === row[foreignKey]);
        const nested =
          typeof value === "object"
            ? (value as { select?: Row }).select
            : undefined;
        out[key] = related ? project(target, related, nested) : null;
      } else if (key in row) {
        out[key] = row[key];
      } else {
        throw new Error(`Fake prisma: unknown select ${table}.${key}`);
      }
    }
    return out;
  }

  function model(table: string) {
    const findMany = ({ where = {}, select }: { where?: Row; select?: Row }) =>
      tables[table]
        .filter((row) => matches(table, row, where))
        .map((row) => project(table, row, select));
    return {
      findUnique: vi.fn(async (args: { where: Row; select?: Row }) => {
        if (!args?.where || Object.keys(args.where).length === 0) {
          throw new Error(`Fake prisma: findUnique on ${table} needs a where`);
        }
        const rows = findMany(args);
        if (rows.length > 1) {
          throw new Error(`Fake prisma: findUnique on ${table} not unique`);
        }
        return rows[0] ?? null;
      }),
      findFirst: vi.fn(
        async (args: { where?: Row; select?: Row } = {}) =>
          findMany(args)[0] ?? null,
      ),
      findMany: vi.fn(async (args: { where?: Row; select?: Row } = {}) =>
        findMany(args),
      ),
    };
  }

  return {
    user: model("user"),
    account: model("account"),
    emailAccount: model("emailAccount"),
  };
}

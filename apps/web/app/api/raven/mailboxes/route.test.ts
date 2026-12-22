import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getConnectedEmailAccounts } from "@/utils/email/connected-accounts";
import { GET } from "./route";

vi.mock("@/utils/prisma");
vi.mock("@/utils/email/connected-accounts");
vi.mock("@/utils/middleware", () => ({
  withAuth:
    (_scope: string, handler: (req: unknown) => Promise<Response>) =>
    (req: NextRequest) => {
      (req as unknown as { auth: { userId: string } }).auth = {
        userId: "user_1",
      };
      return handler(req);
    },
}));

const call = () =>
  GET(new NextRequest("http://localhost/api/raven/mailboxes"), {
    params: Promise.resolve({}),
  });
const account = (n: number, provider = "google") => ({
  id: `ea_${n}`,
  email: `m${n}@example.test`,
  name: null,
  image: null,
  provider,
});

describe("GET /api/raven/mailboxes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses (404) when the user has no SharedPersonLink", async () => {
    prisma.sharedPersonLink.findUnique.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(404);
    expect(getConnectedEmailAccounts).not.toHaveBeenCalled();
  });

  it("returns seven mixed-provider mailboxes with no credential fields", async () => {
    prisma.sharedPersonLink.findUnique.mockResolvedValue({
      ravenPersonId: "rp_1",
    } as never);
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue([
      ...[1, 2, 3, 4].map((n) => account(n)),
      ...[5, 6, 7].map((n) => account(n, "microsoft")),
    ] as never);
    const body = await (await call()).json();
    expect(body.truncated).toBe(false);
    expect(body.mailboxes).toHaveLength(7);
    expect(body.mailboxes[0]).toEqual({
      emailAccountId: "ea_1",
      email: "m1@example.test",
      provider: "google",
    });
    expect(Object.keys(body.mailboxes[0]).sort()).toEqual([
      "email",
      "emailAccountId",
      "provider",
    ]);
    expect(getConnectedEmailAccounts).toHaveBeenCalledWith({
      userId: "user_1",
    });
  });

  it("clips beyond 50 and reports truncated", async () => {
    prisma.sharedPersonLink.findUnique.mockResolvedValue({
      ravenPersonId: "rp_1",
    } as never);
    vi.mocked(getConnectedEmailAccounts).mockResolvedValue(
      Array.from({ length: 51 }, (_, i) => account(i)) as never,
    );
    const body = await (await call()).json();
    expect(body.mailboxes).toHaveLength(50);
    expect(body.truncated).toBe(true);
  });
});

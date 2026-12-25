import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";
import prisma from "@/utils/__mocks__/prisma";
import { tryStoreDriveId } from "@/utils/mcp/drive-id-sweep";
import { checkDriveAccountMatch } from "@/utils/mcp/drive-link";

vi.mock("@/utils/prisma");
vi.mock("@/utils/mcp/drive-link", () => ({
  checkDriveAccountMatch: vi.fn(),
}));

const adminConfig = {
  domainId: "gfm",
  accessKeyId: "kid",
  accessKeySecret: "secret",
  parentFileId: "root",
  endpoint: "https://gfm.example.com",
  shareBaseUrl: "https://drive.example.com/s/",
};
const person = { id: "u1", emailAccounts: [{ email: "ana@x.com" }] };
const fetchFn = vi.fn(async () =>
  Response.json({ items: [{ user_id: "pu1", email: "ana@x.com" }] }),
) as unknown as typeof fetch;

beforeEach(() => vi.clearAllMocks());

describe("tryStoreDriveId", () => {
  it("lists an unverified address with the reason and stores nothing", async () => {
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({
      ok: false,
      reason: "address not verified for this person",
    });
    const held = new Set<string | null>();
    const reason = await tryStoreDriveId({
      person,
      adminConfig,
      held,
      apply: true,
      fetchFn,
    });
    expect(reason).toBe("address not verified for this person");
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(held.size).toBe(0);
  });

  it("stores the drive id when the check passes, and only with --apply", async () => {
    vi.mocked(checkDriveAccountMatch).mockResolvedValue({ ok: true });
    expect(
      await tryStoreDriveId({
        person,
        adminConfig,
        held: new Set(),
        apply: false,
        fetchFn,
      }),
    ).toBeNull();
    expect(prisma.user.update).not.toHaveBeenCalled();

    await tryStoreDriveId({
      person,
      adminConfig,
      held: new Set(),
      apply: true,
      fetchFn,
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { pdsUserId: "pu1" },
    });
  });

  it("the dry run and the real run list the same people", async () => {
    const { checkDriveAccountMatch: realCheck } = await vi.importActual<
      typeof import("@/utils/mcp/drive-link")
    >("@/utils/mcp/drive-link");
    vi.mocked(checkDriveAccountMatch).mockImplementation(realCheck);
    const idToken = await googleToken();

    // A dry run reads the mailbox as it is stored today, capitals and all.
    fakeMailbox("Ana@contoso.com", idToken);
    const dryRun = await tryStoreDriveId({
      person: { id: "u1", emailAccounts: [{ email: "Ana@contoso.com" }] },
      adminConfig,
      held: new Set(),
      apply: false,
      fetchFn: contosoFetch,
    });

    // A real run has already stored the address in lower case.
    fakeMailbox("ana@contoso.com", idToken);
    const realRun = await tryStoreDriveId({
      person: { id: "u1", emailAccounts: [{ email: "ana@contoso.com" }] },
      adminConfig,
      held: new Set(),
      apply: true,
      fetchFn: contosoFetch,
    });

    expect(dryRun).toBeNull();
    expect(realRun).toBeNull();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: { pdsUserId: "pu1" },
    });
  });
});

const contosoFetch = vi.fn(async () =>
  Response.json({ items: [{ user_id: "pu1", email: "ana@contoso.com" }] }),
) as unknown as typeof fetch;

/** A mailbox table that answers the verification lookup the way the database would. */
function fakeMailbox(storedEmail: string, idToken: string) {
  prisma.account.findMany.mockImplementation((async (args: MailboxQuery) =>
    matchesAddress(storedEmail, args?.where?.emailAccount?.email)
      ? [{ provider: "google", id_token: idToken }]
      : []) as never);
  prisma.user.findUnique.mockResolvedValue(null);
  prisma.user.findFirst.mockResolvedValue(null);
}

function googleToken() {
  return new SignJWT({ email_verified: true })
    .setProtectedHeader({ alg: "HS256" })
    .sign(new TextEncoder().encode("test-secret-test-secret-test-secret"));
}

type MailboxQuery = {
  where?: { emailAccount?: { email?: string | MailboxCondition } };
};

type MailboxCondition = { equals?: string; mode?: string };

function matchesAddress(stored: string, condition: unknown) {
  if (typeof condition === "string") return stored === condition;
  const { equals, mode } = (condition ?? {}) as MailboxCondition;
  if (typeof equals !== "string") return false;
  return mode === "insensitive"
    ? stored.toLowerCase() === equals.toLowerCase()
    : stored === equals;
}

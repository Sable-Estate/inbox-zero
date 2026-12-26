import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import prisma from "@/utils/__mocks__/prisma";
import { verifyOutlookAddInToken } from "@/utils/mail-add-ins/outlook-token";
import { issueSentMessageOpenAddress } from "@/utils/email/sent-message-open/sent-message-open-address.server";

const settings = vi.hoisted(() => ({
  MICROSOFT_ADDIN_CLIENT_ID: "11111111-2222-3333-4444-555555555555" as
    | string
    | undefined,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  return {
    ...original,
    env: new Proxy(original.env, {
      get: (target, key) =>
        key in settings
          ? settings[key as keyof typeof settings]
          : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/utils/mail-add-ins/outlook-token", () => ({
  verifyOutlookAddInToken: vi.fn(),
}));
vi.mock(
  "@/utils/email/sent-message-open/sent-message-open-address.server",
  () => ({ issueSentMessageOpenAddress: vi.fn() }),
);

const ADDRESS = "https://app.example.com/t/abcdefghijklmnopqrstuvwxyz012345";

describe("Outlook add-in token route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settings.MICROSOFT_ADDIN_CLIENT_ID = "11111111-2222-3333-4444-555555555555";
    vi.mocked(verifyOutlookAddInToken).mockResolvedValue({ oid: "oid-1" });
    prisma.account.findUnique.mockResolvedValue({
      emailAccount: { id: "mailbox-a" },
    } as never);
    vi.mocked(issueSentMessageOpenAddress).mockResolvedValue(ADDRESS);
  });

  it("answers the picture address for a known person", async () => {
    const response = await post("Bearer good");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ADDRESS);
    expect(prisma.account.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_providerAccountId: {
            provider: "microsoft",
            providerAccountId: "oid-1",
          },
        },
      }),
    );
    expect(issueSentMessageOpenAddress).toHaveBeenCalledWith("mailbox-a");
  });

  it("answers 404 when the add-in is not configured", async () => {
    settings.MICROSOFT_ADDIN_CLIENT_ID = undefined;
    expect((await post("Bearer good")).status).toBe(404);
  });

  it.each([
    ["no header", null],
    ["not a bearer header", "Basic abc"],
  ])("answers nothing with %s", async (_name, header) => {
    await expectEmpty(await post(header));
    expect(verifyOutlookAddInToken).not.toHaveBeenCalled();
  });

  it("answers nothing for a token that does not verify", async () => {
    vi.mocked(verifyOutlookAddInToken).mockResolvedValue(null);
    await expectEmpty(await post("Bearer bad"));
    expect(prisma.account.findUnique).not.toHaveBeenCalled();
  });

  it("answers nothing for an unknown person", async () => {
    prisma.account.findUnique.mockResolvedValue(null);
    await expectEmpty(await post("Bearer good"));
  });

  it("answers nothing when read status is off", async () => {
    vi.mocked(issueSentMessageOpenAddress).mockResolvedValue(null);
    await expectEmpty(await post("Bearer good"));
  });

  it("answers nothing when the database fails", async () => {
    prisma.account.findUnique.mockRejectedValue(new Error("down"));
    await expectEmpty(await post("Bearer good"));
  });
});

function post(authorization: string | null) {
  return POST(
    new Request("https://app.example.com/api/mail-add-ins/outlook/token", {
      method: "POST",
      headers: authorization ? { authorization } : {},
    }),
  );
}

async function expectEmpty(response: Response) {
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
}

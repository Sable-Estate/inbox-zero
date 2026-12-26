import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import prisma from "@/utils/__mocks__/prisma";
import { auth } from "@/utils/auth";
import { issueSentMessageOpenAddress } from "@/utils/email/sent-message-open/sent-message-open-address.server";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock(
  "@/utils/email/sent-message-open/sent-message-open-address.server",
  () => ({ issueSentMessageOpenAddress: vi.fn() }),
);

const ADDRESS = "https://app.example.com/t/abcdefghijklmnopqrstuvwxyz012345";

describe("Gmail extension token route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: "user-a" } } as never);
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "mailbox-a",
    } as never);
    vi.mocked(issueSentMessageOpenAddress).mockResolvedValue(ADDRESS);
  });

  it("answers the picture address for a mailbox of the signed-in person", async () => {
    const response = await post({ emailAddress: "Person.A@example.com " });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ADDRESS);
    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "user-a",
          email: "person.a@example.com",
        }),
      }),
    );
    expect(issueSentMessageOpenAddress).toHaveBeenCalledWith("mailbox-a");
  });

  it("reads the session without writing cookies", async () => {
    await post({ emailAddress: "a@example.com" });
    expect(auth).toHaveBeenCalledWith(expect.any(Headers), {
      writeCookies: false,
    });
  });

  it("answers nothing when nobody is signed in", async () => {
    vi.mocked(auth).mockResolvedValue(null as never);
    await expectEmpty(await post({ emailAddress: "a@example.com" }));
    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();
  });

  it("answers nothing for a mailbox that is not the signed-in person's", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    await expectEmpty(await post({ emailAddress: "someone-else@example.com" }));
    expect(issueSentMessageOpenAddress).not.toHaveBeenCalled();
  });

  it("answers nothing when read status is off", async () => {
    vi.mocked(issueSentMessageOpenAddress).mockResolvedValue(null);
    await expectEmpty(await post({ emailAddress: "a@example.com" }));
  });

  it.each([
    ["a missing address", {}],
    ["a number", { emailAddress: 5 }],
    [
      "an address that is too long",
      { emailAddress: `${"a".repeat(400)}@x.com` },
    ],
  ])("answers nothing for %s", async (_name, body) => {
    await expectEmpty(await post(body));
  });

  it("answers nothing for a body that is not JSON or a wrong content type", async () => {
    await expectEmpty(await post("not json", "application/json"));
    await expectEmpty(
      await post({ emailAddress: "a@example.com" }, "text/plain"),
    );
  });

  it("logs nothing, on success or failure", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {}),
    );
    await post({ emailAddress: "a@example.com" });
    prisma.emailAccount.findFirst.mockRejectedValue(
      new Error("failed for a@example.com"),
    );
    await post({ emailAddress: "a@example.com" });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("answers nothing when the database fails", async () => {
    prisma.emailAccount.findFirst.mockRejectedValue(new Error("down"));
    await expectEmpty(await post({ emailAddress: "a@example.com" }));
  });
});

function post(body: unknown, contentType = "application/json") {
  return POST(
    new Request("https://app.example.com/api/mail-add-ins/gmail/token", {
      method: "POST",
      headers: { "content-type": contentType },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

async function expectEmpty(response: Response) {
  expect(response.status).toBe(204);
  expect(await response.text()).toBe("");
}

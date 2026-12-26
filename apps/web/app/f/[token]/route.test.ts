import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, HEAD, POST } from "./route";
import { auth } from "@/utils/auth";
import {
  createSentFileLinkToken,
  recordSentFileOpening,
} from "@/utils/email/sent-file-link/sent-file-link.server";

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  suppressTracing: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("@/utils/i18n/server", async () => {
  const { setupI18n } = await import("@lingui/core");
  return {
    getI18nForLocale: (locale: string) =>
      setupI18n({ locale, messages: { [locale]: {} } }),
  };
});
vi.mock(
  "@/utils/email/sent-file-link/sent-file-link.server",
  async (original) => {
    const actual =
      await original<
        typeof import("@/utils/email/sent-file-link/sent-file-link.server")
      >();
    return { ...actual, recordSentFileOpening: vi.fn() };
  },
);

const token = createSentFileLinkToken("share1");
const context = (value = token) => ({
  params: Promise.resolve({ token: value }),
});
const url = (value = token) => `https://app.example.com/f/${value}`;

describe("file link route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(null as never);
  });

  it("GET shows a tiny page, counts nothing, and links straight to the provider", async () => {
    const response = await GET(new Request(url()), context());
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain(
      '<a class="button" href="https://drive.gfmwy.com/s/share1"',
    );
    expect(html).toContain("navigator.sendBeacon");
    expect(html).toContain("location.replace");
    expect(html).toContain("navigator.webdriver!==true");
    expect(recordSentFileOpening).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
  });

  it("HEAD answers without a body and counts nothing", async () => {
    const response = await HEAD(
      new Request(url(), { method: "HEAD" }),
      context(),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(recordSentFileOpening).not.toHaveBeenCalled();
  });

  it("answers in the visitor's browser language, else English", async () => {
    const german = await GET(
      new Request(url(), { headers: { "accept-language": "de-AT,de;q=0.9" } }),
      context(),
    );
    expect(german.headers.get("content-type")).toContain("text/html");
    expect(await german.text()).toContain('<html lang="de">');
    const other = await GET(
      new Request(url(), { headers: { "accept-language": "xx" } }),
      context(),
    );
    expect(await other.text()).toContain('<html lang="en">');
  });

  it.each([
    ["a changed signature", `share1.${"A".repeat(16)}`],
    ["a changed share id", token.replace("share1", "share2")],
    ["a foreign address", "https%3A%2F%2Fevil.example.com"],
    ["extra parameters", `${token}&to=https://evil.example.com`],
  ])("shows a plain error page for %s, never a redirect", async (_name, bad) => {
    const response = await GET(new Request(url(bad)), context(bad));
    const html = await response.text();
    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(html).not.toContain("location.replace");
    expect(html).not.toContain("evil.example.com");
    expect(html).toContain("This link doesn&#39;t work");
  });

  it("ignores query parameters on the way to the provider", async () => {
    const response = await GET(
      new Request(`${url()}?to=https://evil.example.com`),
      context(),
    );
    const html = await response.text();
    expect(html).not.toContain("evil.example.com");
    expect(html).toContain("https://drive.gfmwy.com/s/share1");
  });

  it("POST reports the opening with its time and the signed-in user", async () => {
    vi.mocked(auth).mockResolvedValue({ user: { id: "user-1" } } as never);
    const response = await POST(
      new Request(url(), {
        method: "POST",
        headers: { "user-agent": "Agent/1.0" },
      }),
      context(),
    );
    expect(response.status).toBe(204);
    await vi.waitFor(() => expect(recordSentFileOpening).toHaveBeenCalled());
    expect(recordSentFileOpening).toHaveBeenCalledWith({
      token,
      userAgent: "Agent/1.0",
      loadedAt: expect.any(Date),
      signedInUserId: "user-1",
    });
  });

  it("POST answers even when the report fails", async () => {
    vi.mocked(recordSentFileOpening).mockRejectedValue(new Error("down"));
    vi.mocked(auth).mockRejectedValue(new Error("down"));
    const response = await POST(
      new Request(url(), { method: "POST" }),
      context(),
    );
    expect(response.status).toBe(204);
  });
});

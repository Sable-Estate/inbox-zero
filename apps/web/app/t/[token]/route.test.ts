import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, HEAD } from "./route";
import { suppressTracing } from "@sentry/nextjs";
import { recordSentMessageOpen } from "@/utils/email/sent-message-open/sent-message-open.server";

vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({
  suppressTracing: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));
vi.mock("@/utils/email/sent-message-open/sent-message-open.server", () => ({
  isAuthenticSentMessageOpenToken: () => true,
  recordSentMessageOpen: vi.fn(),
}));

const token = "abcdefghijklmnopqrstuvwxyz012345";
const context = { params: Promise.resolve({ token }) };

describe("tracking picture route", () => {
  beforeEach(() => vi.clearAllMocks());

  it("passes the method and user agent on, and always answers with the picture", async () => {
    const response = await GET(
      new Request(`https://app.example.com/t/${token}`, {
        headers: { "user-agent": "Mozilla/5.0" },
      }),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/gif");
    expect(recordSentMessageOpen).toHaveBeenCalledWith(token, {
      method: "GET",
      userAgent: "Mozilla/5.0",
      loadedAt: expect.any(Date),
    });
  });

  it("records the load with tracing suppressed", async () => {
    await GET(new Request(`https://app.example.com/t/${token}`), context);

    expect(suppressTracing).toHaveBeenCalledOnce();
  });

  it("hands HEAD on as HEAD, with no body", async () => {
    const response = await HEAD(
      new Request(`https://app.example.com/t/${token}`, { method: "HEAD" }),
      context,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(recordSentMessageOpen).toHaveBeenCalledWith(token, {
      method: "HEAD",
      userAgent: null,
      loadedAt: expect.any(Date),
    });
  });

  it("does not record own views from inside the app", async () => {
    await GET(
      new Request(`https://app.example.com/t/${token}`, {
        headers: { referer: "https://app.example.com/mail" },
      }),
      context,
    );

    expect(recordSentMessageOpen).not.toHaveBeenCalled();
  });
});

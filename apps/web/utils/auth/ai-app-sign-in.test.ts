import { describe, expect, it, vi } from "vitest";
import { leadsToAiAppConnection } from "@/utils/auth/ai-app-sign-in";

const { origin } = vi.hoisted(() => {
  const origin = "https://app.example.com";
  process.env.NEXT_PUBLIC_BASE_URL = origin;
  return { origin };
});

const websiteCallback = "/welcome";

describe("leadsToAiAppConnection", () => {
  const authorize = "/api/auth/oauth2/authorize?client_id=client";

  it.each([
    authorize,
    "/mcp/login?client_id=client",
    "/mcp/consent?client_id=client",
    `${origin}/mcp/consent`,
    nest(authorize, 1),
    nest(authorize, 5),
  ])("recognizes %s", (callbackURL) => {
    expect(leadsToAiAppConnection(callbackURL)).toBe(true);
  });

  it.each([
    undefined,
    websiteCallback,
    "/mcp/consent-help",
    "https://other.example.com/mcp/login",
    "//other.example.com/mcp/login",
    `/connect-mailbox?next=${encodeURIComponent("https://other.example.com/mcp/login")}`,
    "http://[",
    nest(authorize, 6),
  ])("does not recognize %s", (callbackURL) => {
    expect(leadsToAiAppConnection(callbackURL)).toBe(false);
  });
});

function nest(path: string, levels: number) {
  let nested = path;
  for (let level = 0; level < levels; level++) {
    nested = `/connect-mailbox?next=${encodeURIComponent(nested)}`;
  }
  return nested;
}

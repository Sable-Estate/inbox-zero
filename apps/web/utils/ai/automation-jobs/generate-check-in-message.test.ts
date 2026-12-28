import { describe, expect, it, vi } from "vitest";
import { getEmailAccount } from "@/__tests__/helpers";
import { buildAutomationPrompt } from "./generate-check-in-message";

vi.mock("server-only", () => ({}));

describe("buildAutomationPrompt", () => {
  const emailAccount = {
    ...getEmailAccount({ email: "user@example.com" }),
    name: "Made-up Person",
  };

  it("gives both counts when the server gave them", () => {
    const prompt = buildAutomationPrompt({
      prompt: "Only urgent mail.",
      unreadCount: 3,
      totalInboxCount: 12,
      inboxMessages: [],
      emailAccount,
    });

    expect(prompt).toContain("<unread>3</unread>");
    expect(prompt).toContain("<total>12</total>");
  });

  it("leaves out a count the server did not give, rather than showing 0", () => {
    const prompt = buildAutomationPrompt({
      prompt: "Only urgent mail.",
      unreadCount: undefined,
      totalInboxCount: 12,
      inboxMessages: [],
      emailAccount,
    });

    expect(prompt).not.toContain("<unread>");
    expect(prompt).toContain("<total>12</total>");
    expect(prompt).not.toContain("undefined");
  });
});

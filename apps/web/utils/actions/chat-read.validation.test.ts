import { describe, expect, it } from "vitest";
import { chatReadProviderBody } from "@/utils/actions/chat-read.validation";

describe("chatReadProviderBody", () => {
  it("accepts the providers in the ChatReadProvider enum", () => {
    expect(chatReadProviderBody.safeParse({ provider: "SLACK" }).success).toBe(
      true,
    );
    expect(chatReadProviderBody.safeParse({ provider: "TEAMS" }).success).toBe(
      true,
    );
  });

  it("rejects names outside the enum, including other messaging providers", () => {
    for (const provider of ["TELEGRAM", "slack", "", "toString", 1]) {
      expect(chatReadProviderBody.safeParse({ provider }).success).toBe(false);
    }
  });
});

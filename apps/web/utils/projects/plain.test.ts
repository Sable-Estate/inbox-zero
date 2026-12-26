import { describe, expect, it } from "vitest";
import { ProjectRefusedError } from "@/utils/projects/access";
import { plain } from "@/utils/projects/plain";

describe("plain", () => {
  it("tells a person that their mailbox is busy, in those words", async () => {
    await expect(
      plain(async () => {
        throw new ProjectRefusedError(
          "mailbox_busy",
          "Your mailbox is busy. Try again in a moment.",
        );
      }),
    ).rejects.toThrow("Your mailbox is busy. Try again in a moment.");
  });

  it("keeps the other refusals as they were", async () => {
    await expect(
      plain(async () => {
        throw new ProjectRefusedError("other_organization");
      }),
    ).rejects.toThrow("Only colleagues of this organization can be added.");
    await expect(
      plain(async () => {
        throw new ProjectRefusedError("something_else", "internal words");
      }),
    ).rejects.toThrow("The change was not accepted.");
  });
});

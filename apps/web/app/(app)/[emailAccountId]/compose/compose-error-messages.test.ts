import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import { getComposeErrorMessage } from "./compose-error-messages";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("getComposeErrorMessage for the server's send-from lines", () => {
  it.each([
    "Sign in to other@example.com again to send from it.",
    "This email may have been sent. Check Sent in other@example.com before sending again.",
    "Could not read report.pdf. Nothing was sent.",
    "Reload your other tabs, then send again.",
    "The draft this letter was written in is gone. Nothing was sent.",
  ])("keeps the sentence and its address or file name: %s", (line) => {
    expect(getComposeErrorMessage(new Error(line), i18n)).toBe(line);
  });

  it("passes unknown lines through", () => {
    expect(getComposeErrorMessage("Something else", i18n)).toBe(
      "Something else",
    );
  });
});

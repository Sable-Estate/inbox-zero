import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  renderSentFileLinkErrorPage,
  renderSentFileLinkPage,
} from "./sent-file-link-page";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

describe("file link page", () => {
  it("has a real link to the file that works without script, and no file details", () => {
    const html = renderSentFileLinkPage({
      i18n,
      language: "en",
      targetUrl: "https://drive.example.com/s/abc",
      reportPath: "/f/abc.def",
    });
    expect(html).toContain('href="https://drive.example.com/s/abc"');
    expect(html).toContain("Open file");
    expect(html).toContain('name="referrer" content="no-referrer"');
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain('name="viewport"');
  });

  it("keeps a hostile address out of the markup and the script", () => {
    const html = renderSentFileLinkPage({
      i18n,
      language: "en",
      targetUrl: `https://x.example.com/"></script><script>alert(1)</script>`,
      reportPath: "/f/abc.def",
    });
    expect(html).not.toContain("</script><script>alert(1)");
    expect(html).not.toContain('"></script>');
  });

  it("has no script and no link on the error page", () => {
    const html = renderSentFileLinkErrorPage({ i18n, language: "en" });
    expect(html).toContain("This link doesn&#39;t work");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<a ");
  });
});

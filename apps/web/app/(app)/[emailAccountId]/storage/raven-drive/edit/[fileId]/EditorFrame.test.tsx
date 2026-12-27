import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EditorFrame } from "./EditorFrame";

describe("EditorFrame", () => {
  it("sandboxes the editor frame without letting it navigate the page", () => {
    const i18n = setupI18n({ locale: "en", messages: { en: {} } });
    const html = renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <EditorFrame
          fileName="plan.docx"
          actionUrl="https://editor.example.test/edit"
          accessToken="t"
          accessTokenExpiresAt={1}
          editorOrigin="https://editor.example.test"
          backHref="/a"
          shareHref="/b"
          canWrite
        />
      </I18nProvider>,
    );
    const sandbox = /<iframe[^>]*sandbox="([^"]*)"/.exec(html)?.[1];
    expect(sandbox?.split(" ").sort()).toEqual(
      [
        "allow-scripts",
        "allow-same-origin",
        "allow-forms",
        "allow-modals",
        "allow-downloads",
        "allow-popups",
        "allow-popups-to-escape-sandbox",
      ].sort(),
    );
    expect(sandbox).not.toContain("allow-top-navigation");
    expect(html).toContain('allow="clipboard-read; clipboard-write"');
  });
});

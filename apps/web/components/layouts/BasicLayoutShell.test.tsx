import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BasicLayoutShell } from "@/components/layouts/BasicLayoutShell";

const branding = vi.hoisted(() => ({
  BRAND_NAME: "Made-Up Brand",
  BRAND_LOGO_URL: undefined as string | undefined,
  SUPPORT_EMAIL: undefined as string | undefined,
  OPEN_SOURCE_NOTICES_URL: "https://source.example.test/notices",
}));

vi.mock("@/utils/branding", () => ({
  // Getters, so a test can change a setting after the module is loaded.
  get BRAND_NAME() {
    return branding.BRAND_NAME;
  },
  get BRAND_LOGO_URL() {
    return branding.BRAND_LOGO_URL;
  },
  get SUPPORT_EMAIL() {
    return branding.SUPPORT_EMAIL;
  },
  get OPEN_SOURCE_NOTICES_URL() {
    return branding.OPEN_SOURCE_NOTICES_URL;
  },
  HAS_BRAND_KIT: false,
}));

function render() {
  return renderToStaticMarkup(
    <BasicLayoutShell>
      <p>Page body</p>
    </BasicLayoutShell>,
  );
}

describe("BasicLayoutShell", () => {
  beforeEach(() => {
    branding.SUPPORT_EMAIL = undefined;
  });

  it("puts the logo on top, linking home, above the page", () => {
    const html = render();
    expect(html).toMatch(
      /<header[^>]*>[\s\S]*<a[^>]*href="\/"[^>]*>[\s\S]*Made-Up Brand/,
    );
    expect(html.indexOf("Made-Up Brand")).toBeLessThan(
      html.indexOf("Page body"),
    );
  });

  it("leaves the line with the notices to the layout around it", () => {
    expect(render()).not.toContain("Open source notices");
  });
});

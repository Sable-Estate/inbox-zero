import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BasicFooterLine } from "@/components/layouts/BasicFooterLine";

const branding = vi.hoisted(() => ({
  BRAND_NAME: "Made-Up Brand",
  SUPPORT_EMAIL: undefined as string | undefined,
  OPEN_SOURCE_NOTICES_URL: "https://source.example.test/notices",
}));

vi.mock("@/utils/branding", () => ({
  // Getters, so a test can change a setting after the module is loaded.
  get BRAND_NAME() {
    return branding.BRAND_NAME;
  },
  get SUPPORT_EMAIL() {
    return branding.SUPPORT_EMAIL;
  },
  get OPEN_SOURCE_NOTICES_URL() {
    return branding.OPEN_SOURCE_NOTICES_URL;
  },
}));

const render = () => renderToStaticMarkup(<BasicFooterLine />);

describe("BasicFooterLine", () => {
  beforeEach(() => {
    branding.SUPPORT_EMAIL = undefined;
  });

  it("shows one quiet line with the year, the notices link and no marketing", () => {
    const html = render();
    const year = new Date().getFullYear();
    expect(html).toContain(`© ${year} Made-Up Brand`);
    expect(html).toContain('href="https://source.example.test/notices"');
    expect(html).toContain("Open source notices");
    expect(html).not.toContain("Contact us");
    expect(html).not.toContain("Get started free");
    expect(html).not.toContain("Powered by");
    expect(html).not.toContain("<nav");
  });

  it("offers contact only when a support address is set", () => {
    branding.SUPPORT_EMAIL = "help@example.test";
    const html = render();
    expect(html).toContain("Contact us");
    expect(html).toContain("mailto:help@example.test");
  });
});

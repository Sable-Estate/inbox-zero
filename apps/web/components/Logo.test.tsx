import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Logo } from "@/components/Logo";

const branding = vi.hoisted(() => ({
  BRAND_NAME: "Made-Up Brand",
  BRAND_LOGO_URL: undefined as string | undefined,
}));

vi.mock("@/utils/branding", () => ({
  // Getters, so a test can change a setting after the module is loaded.
  get BRAND_NAME() {
    return branding.BRAND_NAME;
  },
  get BRAND_LOGO_URL() {
    return branding.BRAND_LOGO_URL;
  },
}));

describe("Logo", () => {
  beforeEach(() => {
    branding.BRAND_LOGO_URL = undefined;
  });

  it("shows the name as text in the title font and the caller's colour", () => {
    const html = renderToStaticMarkup(
      <Logo className="text-xl text-primary" imageClassName="h-5 w-auto" />,
    );
    expect(html).toContain("Made-Up Brand");
    expect(html).toContain("font-title");
    expect(html).toContain("text-primary");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<img");
  });

  it("shows the configured picture when a logo address is set", () => {
    branding.BRAND_LOGO_URL = "https://logo.example.test/mark.svg";
    const html = renderToStaticMarkup(
      <Logo className="text-xl text-primary" imageClassName="h-5 w-auto" />,
    );
    expect(html).toContain("<img");
    expect(html).toContain("logo.example.test");
    expect(html).toContain("h-5 w-auto");
    expect(html).not.toContain("font-title");
  });
});

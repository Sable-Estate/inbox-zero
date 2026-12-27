import { describe, expect, it, vi } from "vitest";

vi.mock("@/utils/i18n/server", async () => {
  const { i18n } = await import("@lingui/core");
  i18n.loadAndActivate({ locale: "en", messages: {} });
  return { initLingui: async () => i18n };
});

const pages = {
  search: "Search",
  automation: "Rules and assistant",
  today: "Today",
  contacts: "Contacts",
  calendars: "Calendars",
  "bulk-archive": "Bulk Archive",
  "bulk-unsubscribe": "Bulk Unsubscribe",
  "cold-email-blocker": "Cold Email Blocker",
  "quick-bulk-archive": "Quick Bulk Archive",
} as const;

describe("browser titles", () => {
  it.each(Object.entries(pages))(
    "%s has its own title",
    async (folder, name) => {
      const page = (await import(`./${folder}/page`)) as {
        generateMetadata?: () => Promise<{ title: string }>;
      };
      expect(page.generateMetadata).toBeTypeOf("function");
      const metadata = await page.generateMetadata?.();
      expect(metadata?.title).toMatch(new RegExp(`\\| ${name}$`));
    },
    30_000,
  );
});

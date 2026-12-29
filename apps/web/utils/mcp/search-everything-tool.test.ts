import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";

vi.mock("@/utils/search/search-everything", async (importActual) => {
  const actual =
    await importActual<typeof import("@/utils/search/search-everything")>();
  return {
    ...actual,
    searchEverything: vi.fn(),
  };
});

import { searchEverything } from "@/utils/search/search-everything";
import {
  searchEverythingForMcp,
  searchEverythingInputShape,
} from "./search-everything-tool";

const logger = createTestLogger();

describe("searchEverythingForMcp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("forwards parameters for the authenticated user and returns items, sources, and totals", async () => {
    const searchResult = {
      items: [
        {
          kind: "email" as const,
          id: "msg-1",
          account: "work@acme.example",
          accounts: ["work@acme.example", "home@outlook.example"],
          title: "Harbor lease",
          people: ["Alice <alice@example.com>"],
          date: "2026-03-10T10:00:00.000Z",
          snippet: "Lease renewal attached.",
          threadId: "thread-1",
          open: {
            kind: "email" as const,
            emailAccountId: "acc_work",
            messageId: "msg-1",
            threadId: "thread-1",
            locations: [
              {
                emailAccountId: "acc_work",
                account: "work@acme.example",
                messageId: "msg-1",
                threadId: "thread-1",
              },
              {
                emailAccountId: "acc_home",
                account: "home@outlook.example",
                messageId: "msg-2",
                threadId: "thread-2",
              },
            ],
          },
        },
      ],
      sources: [
        {
          id: "mail:acc_work",
          kind: "mail" as const,
          label: "work@acme.example",
          emailAccountId: "acc_work",
          provider: "google",
          state: "ok" as const,
          count: 1,
          hasMore: false,
        },
        {
          id: "chats",
          kind: "chats" as const,
          label: "Chats",
          state: "switched_off" as const,
          count: 0,
          hasMore: false,
        },
      ],
      totals: {
        totalItems: 1,
        sourcesTotal: 2,
        sourcesDone: 2,
        sourcesOk: 1,
        hasMore: false,
      },
    };
    vi.mocked(searchEverything).mockResolvedValue(searchResult);

    const result = await searchEverythingForMcp({
      userId: "user_1",
      text: "harbor lease",
      person: "Alice",
      from: "2026-03-01",
      to: "2026-03-15",
      sources: ["mail", "chats"],
      limit: 5,
      logger,
    });

    expect(searchEverything).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user_1",
        text: "harbor lease",
        person: "Alice",
        from: "2026-03-01",
        to: "2026-03-15",
        sources: ["mail", "chats"],
        limit: 5,
        logger,
        createProvider: expect.any(Function),
      }),
    );
    expect(result).toEqual(searchResult);
  });

  it("explains date-only UTC day bounds vs explicit timestamps in one sentence", () => {
    const toDescription = searchEverythingInputShape.to.description ?? "";
    expect(toDescription).toMatch(/UTC/i);
    expect(toDescription).toMatch(/whole|entire|full/i);
    expect(toDescription).toMatch(/time/i);
  });

  it("reports that search is not available right now when searchEverything fails", async () => {
    vi.mocked(searchEverything).mockRejectedValue(
      new Error("Database offline"),
    );

    await expect(
      searchEverythingForMcp({
        userId: "user_1",
        text: "harbor",
        logger,
      }),
    ).rejects.toThrow("Search isn't available right now.");
  });
});

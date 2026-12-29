import { describe, expect, it, vi } from "vitest";
import { createTeamsChatReadClient } from "./teams-client";

function fetchSpy(body: unknown) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
  ) as unknown as typeof fetch;
}

describe("createTeamsChatReadClient createSubscription", () => {
  it("asks Graph for created, updated and deleted together, so an edit or a deletion is never missed", async () => {
    const fetchImpl = fetchSpy({
      id: "sub-1",
      expirationDateTime: "2026-12-25T02:00:00.000Z",
    });
    const client = createTeamsChatReadClient({
      getAccessToken: async () => "token",
      fetchImpl,
    });

    await client.createSubscription({
      chatId: "19:chat@thread.v2",
      notificationUrl: "https://example.com/api/chat-read/teams/notifications",
      clientState: "secret",
      expirationDateTime: "2026-12-25T02:00:00.000Z",
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetchImpl).mock.calls[0];
    const body = JSON.parse(String(init?.body));
    expect(body.changeType).toBe("created,updated,deleted");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createScopedLogger } from "@/utils/logger";
import { releaseTeamsSubscription } from "./release-mailbox";

vi.mock("@/utils/prisma");
vi.mock("@/utils/messaging/chat-read/teams-token", () => ({
  createTeamsClientForConnection: vi.fn(),
}));

import { createTeamsClientForConnection } from "@/utils/messaging/chat-read/teams-token";

const logger = createScopedLogger("release-mailbox-test");
const deleteSubscription = vi.fn();

describe("releaseTeamsSubscription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createTeamsClientForConnection).mockResolvedValue({
      deleteSubscription,
    } as never);
    prisma.chatReadConnection.findFirst.mockResolvedValue({
      id: "connection-1",
      subscriptionId: "subscription-1",
    } as never);
  });

  it("ends a Teams subscription once", async () => {
    await releaseTeamsSubscription({ emailAccountId: "account-1", logger });

    expect(createTeamsClientForConnection).toHaveBeenCalledTimes(1);
    expect(deleteSubscription).toHaveBeenCalledExactlyOnceWith(
      "subscription-1",
    );
  });

  it("does not create a client without a connection or subscription", async () => {
    prisma.chatReadConnection.findFirst.mockResolvedValue(null);
    await releaseTeamsSubscription({ emailAccountId: "account-1", logger });

    prisma.chatReadConnection.findFirst.mockResolvedValue({
      id: "connection-1",
      subscriptionId: null,
    } as never);
    await releaseTeamsSubscription({ emailAccountId: "account-1", logger });

    expect(createTeamsClientForConnection).not.toHaveBeenCalled();
    expect(deleteSubscription).not.toHaveBeenCalled();
  });

  it("does not call Graph when Teams reading is not configured", async () => {
    vi.mocked(createTeamsClientForConnection).mockResolvedValue(null);

    await releaseTeamsSubscription({ emailAccountId: "account-1", logger });

    expect(deleteSubscription).not.toHaveBeenCalled();
  });

  it("treats a 404 as released", async () => {
    deleteSubscription.mockRejectedValue(
      new Error("Graph DELETE /subscriptions/subscription-1 returned 404"),
    );

    await expect(
      releaseTeamsSubscription({ emailAccountId: "account-1", logger }),
    ).resolves.toBeUndefined();
  });

  it("bounds a hanging Graph call to five seconds", async () => {
    vi.useFakeTimers();
    deleteSubscription.mockReturnValue(new Promise(() => {}));

    const release = releaseTeamsSubscription({
      emailAccountId: "account-1",
      logger,
    });
    await vi.advanceTimersByTimeAsync(5000);

    await expect(release).resolves.toBeUndefined();
    vi.useRealTimers();
  });

  it("bounds a hanging client creation to five seconds", async () => {
    vi.useFakeTimers();
    vi.mocked(createTeamsClientForConnection).mockReturnValue(
      new Promise(() => {}),
    );

    const release = releaseTeamsSubscription({
      emailAccountId: "account-1",
      logger,
    });
    await vi.advanceTimersByTimeAsync(5000);

    await expect(release).resolves.toBeUndefined();
    vi.useRealTimers();
  });

  it("logs and resolves when Graph fails", async () => {
    deleteSubscription.mockRejectedValue(new Error("fixture Graph failure"));

    await expect(
      releaseTeamsSubscription({ emailAccountId: "account-1", logger }),
    ).resolves.toBeUndefined();
  });
});

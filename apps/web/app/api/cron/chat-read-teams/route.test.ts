import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  order: [] as string[],
  purge: vi.fn(),
  teams: vi.fn(),
  slack: vi.fn(),
  capture: vi.fn(),
}));

vi.mock("@/utils/middleware", () => ({
  withError:
    (_scope: string, handler: (request: Request) => Promise<Response>) =>
    (request: Request) =>
      handler(
        Object.assign(request, {
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        }),
      ),
}));
vi.mock("@/utils/cron", () => ({
  hasCronSecret: () => true,
  hasPostCronSecret: async () => true,
}));
vi.mock("@/utils/error", () => ({ captureException: mocks.capture }));
vi.mock("@/utils/messaging/chat-read/config", () => ({
  isChatReadEnabled: () => mocks.enabled,
}));
vi.mock("@/utils/messaging/chat-read/store", () => ({
  purgeExpiredChatMessages: mocks.purge,
}));
vi.mock("@/utils/messaging/chat-read/connect", () => ({
  maintainTeamsChatRead: mocks.teams,
  maintainSlackChatRead: mocks.slack,
}));

import { GET } from "./route";

describe("chat read cron: the 30-day clean-up", () => {
  beforeEach(() => {
    mocks.enabled = true;
    mocks.order = [];
    mocks.purge.mockReset().mockImplementation(async () => {
      mocks.order.push("purge");
      return { messages: 0, conversations: 0, complete: true };
    });
    mocks.teams.mockReset().mockImplementation(async () => {
      mocks.order.push("teams");
      return { renewed: 0, polled: 0 };
    });
    mocks.slack.mockReset().mockImplementation(async () => {
      mocks.order.push("slack");
      return { started: 0, stopped: 0, failed: 0 };
    });
    mocks.capture.mockReset();
  });

  const call = () =>
    GET(new Request("http://localhost/api") as never, {} as never);

  it("runs after the reads and gets the run's deadline", async () => {
    await call();
    expect(mocks.order).toEqual(["teams", "slack", "purge"]);
    const { deadlineAt } = mocks.purge.mock.calls[0][0];
    expect(mocks.teams.mock.calls[0][0].deadlineAt).toBe(deadlineAt);
    expect(deadlineAt).toBeGreaterThan(Date.now());
  });

  it("runs with reading switched off", async () => {
    mocks.enabled = false;
    await call();
    expect(mocks.order).toEqual(["purge"]);
  });

  it("its error is reported and leaves the reads done", async () => {
    mocks.purge.mockRejectedValue(new Error("database gone"));
    const response = await call();
    expect(response.status).toBe(200);
    expect(mocks.order).toEqual(["teams", "slack"]);
    expect(mocks.capture).toHaveBeenCalledOnce();
  });
});

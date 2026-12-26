import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRow } from "@/utils/devices/overview";

const mocks = vi.hoisted(() => ({
  calendar: vi.fn(),
  drive: vi.fn(),
  storage: vi.fn(),
  chat: vi.fn(),
  channel: vi.fn(),
  tool: vi.fn(),
}));

vi.mock("@/utils/actions/calendar", () => ({
  disconnectCalendarAction: mocks.calendar,
}));
vi.mock("@/utils/actions/drive", () => ({
  disconnectDriveAction: mocks.drive,
}));
vi.mock("@/utils/actions/storage", () => ({
  disconnectStorageAction: mocks.storage,
}));
vi.mock("@/utils/actions/chat-read", () => ({
  disconnectChatReadAction: mocks.chat,
}));
vi.mock("@/utils/actions/messaging-channels", () => ({
  disconnectChannelAction: mocks.channel,
}));
vi.mock("@/utils/actions/mcp", () => ({
  disconnectMcpConnectionAction: mocks.tool,
}));

import { disconnectConnection } from "@/app/(app)/settings/devices/disconnect-connection";

const secondMailbox = {
  emailAccountId: "mailbox-2",
  mailboxEmail: "second@example.com",
  isPrimaryMailbox: false,
  name: "x",
  address: null,
  status: "connected",
  reconnectPath: null,
} as const;

function row(partial: Partial<ConnectionRow>): ConnectionRow {
  return {
    ...secondMailbox,
    kind: "calendar",
    id: "row-1",
    provider: null,
    ...partial,
  } as ConnectionRow;
}

describe("disconnectConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of Object.values(mocks)) mock.mockResolvedValue({});
  });

  it("row of the second mailbox uses that mailbox's id", async () => {
    await disconnectConnection(row({ kind: "calendar" }));
    await disconnectConnection(row({ kind: "drive" }));
    await disconnectConnection(row({ kind: "channel" }));
    await disconnectConnection(row({ kind: "tool" }));
    await disconnectConnection(row({ kind: "chat", provider: "SLACK" }));
    await disconnectConnection(row({ kind: "storage", provider: "box" }));

    expect(mocks.calendar).toHaveBeenCalledWith("mailbox-2", {
      connectionId: "row-1",
    });
    expect(mocks.drive).toHaveBeenCalledWith("mailbox-2", {
      connectionId: "row-1",
    });
    expect(mocks.channel).toHaveBeenCalledWith("mailbox-2", {
      channelId: "row-1",
    });
    expect(mocks.tool).toHaveBeenCalledWith("mailbox-2", {
      connectionId: "row-1",
    });
    expect(mocks.chat).toHaveBeenCalledWith("mailbox-2", { provider: "SLACK" });
    expect(mocks.storage).toHaveBeenCalledWith("mailbox-2", {
      provider: "box",
    });
  });

  it("reports a failed action as not done", async () => {
    mocks.calendar.mockResolvedValue({ serverError: "nope" });

    expect(await disconnectConnection(row({ kind: "calendar" }))).toBe(false);
  });

  it("reports a thrown action as not done", async () => {
    mocks.drive.mockRejectedValue(new Error("network"));

    expect(await disconnectConnection(row({ kind: "drive" }))).toBe(false);
  });

  it("reports a clean action as done", async () => {
    expect(await disconnectConnection(row({ kind: "calendar" }))).toBe(true);
  });
});

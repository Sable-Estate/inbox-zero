import { beforeEach, describe, expect, it, vi } from "vitest";
import { syncImapMailboxNowAction } from "./imap";
import { runImapSync } from "@/utils/imap/run-sync";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";

const afterTasks = vi.hoisted(() => [] as (() => unknown)[]);

vi.mock("server-only", () => ({}));
vi.mock("next/server", async () => ({
  ...(await vi.importActual("next/server")),
  after: (task: () => unknown) => {
    afterTasks.push(task);
  },
}));
vi.mock("@/utils/actions/safe-action", () => {
  const client = {
    metadata: () => client,
    inputSchema: () => client,
    action: (run: (args: unknown) => unknown) => () =>
      run({
        ctx: {
          emailAccountId: "account-1",
          logger: createScopedLogger("imap-action-test"),
        },
        parsedInput: {},
      }),
  };
  return { actionClient: client, actionClientUser: client };
});
vi.mock("@/utils/imap/run-sync", () => ({ runImapSync: vi.fn() }));
vi.mock("@/utils/imap/connection-store", () => ({}));
vi.mock("@/utils/imap/discovery", () => ({}));
vi.mock("@/utils/imap/link-mailbox", () => ({}));
vi.mock("@/utils/premium/seats", () => ({}));
vi.mock("@/utils/error-messages", () => ({}));

describe("syncImapMailboxNowAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    afterTasks.length = 0;
  });

  it("answers while the run with rules is still an after task", async () => {
    vi.mocked(runImapSync).mockResolvedValue({
      status: "synced",
      newMessageIds: ["m1"],
      changedMessageIds: [],
      removedMessageIds: [],
      foldersReset: [],
      failedFolders: [],
    });

    const result = await (
      syncImapMailboxNowAction as unknown as () => Promise<unknown>
    )();

    expect(result).toEqual({ status: "synced" });
    expect(runImapSync).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runImapSync).mock.calls[0][0]).toMatchObject({
      deferRules: true,
    });
    expect(afterTasks).toHaveLength(1);

    await afterTasks[0]();
    expect(runImapSync).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runImapSync).mock.calls[1][0].deferRules).toBeUndefined();
  });

  it("starts no after task without new mail", async () => {
    vi.mocked(runImapSync).mockResolvedValue({
      status: "synced",
      newMessageIds: [],
      changedMessageIds: ["m1"],
      removedMessageIds: [],
      foldersReset: [],
      failedFolders: [],
    });
    await (syncImapMailboxNowAction as unknown as () => Promise<unknown>)();
    expect(afterTasks).toHaveLength(0);
  });

  it("starts no after task when the mailbox is busy", async () => {
    vi.mocked(runImapSync).mockResolvedValue({ status: "busy" });
    await (syncImapMailboxNowAction as unknown as () => Promise<unknown>)();
    expect(afterTasks).toHaveLength(0);
  });

  it("starts the rules for what was read, then fails when a folder could not be read", async () => {
    vi.mocked(runImapSync).mockResolvedValue({
      status: "synced",
      newMessageIds: ["m1"],
      changedMessageIds: [],
      removedMessageIds: [],
      foldersReset: [],
      failedFolders: ["Sent"],
    });
    await expect(
      (syncImapMailboxNowAction as unknown as () => Promise<unknown>)(),
    ).rejects.toBeInstanceOf(SafeError);
    expect(afterTasks).toHaveLength(1);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestMailbox, rawMessage } from "@/utils/imap/test-helpers";
import { imapAdapter } from "@/utils/engine/mail/imap-adapter";
import type { Commit, PassTools } from "@/utils/engine/mail/pass-types";
import { decodeMessageId, encodeMessageId } from "@/utils/imap/ids";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

describe("imap adapter changes", () => {
  it("hands every new message to the engine once, over several pages", async () => {
    server = await startFakeMailServer();
    const test = createTestMailbox(server);
    closers.push(test.source);
    const now = new Date();
    for (let i = 0; i < 250; i += 1) {
      server.addMessage(
        "INBOX",
        rawMessage({
          subject: `Mail ${i}`,
          messageId: `<m${i}@x>`,
        }),
        { date: now },
      );
    }

    const commits: Commit[] = [];
    const start = String(now.getTime() - 60_000);
    const pass = {
      state: { changeCursor: start },
      clock: { now: () => now },
      bcc: false,
      bulk: false,
      keepLease: async () => {},
      commit: async (change: Commit) => {
        commits.push(change);
      },
    } as unknown as PassTools;

    await imapAdapter(pass, test.mailbox).changes();

    const ids = commits.flatMap((c) => c.due?.flatMap((d) => d.ids) ?? []);
    expect(ids).toHaveLength(250);
    expect(new Set(ids).size).toBe(250);
    const withCursor = commits.filter((c) => c.reader?.changeCursor);
    expect(withCursor).toHaveLength(1);
    expect(commits.at(-1)?.reader?.changeCursor).toBeDefined();
  });
});

describe("imap adapter with a folder that refuses", () => {
  async function setup() {
    server = await startFakeMailServer();
    const test = createTestMailbox(server);
    closers.push(test.source);
    const now = new Date();
    const commits: Commit[] = [];
    const pass = {
      state: { changeCursor: String(now.getTime() - 60_000) },
      clock: { now: () => now },
      bcc: false,
      bulk: false,
      keepLease: async () => {},
      commit: async (change: Commit) => {
        commits.push(change);
      },
      applyMessages: async (
        _adapter: unknown,
        _messages: unknown,
        save: Commit,
      ) => {
        commits.push(save);
      },
    } as unknown as PassTools;
    const handed = () =>
      commits.flatMap((c) => c.due?.flatMap((d) => d.ids) ?? []);
    return { server, test, now, commits, pass, handed };
  }

  it("hands over the later folders' mail and leaves the cursor where it was", async () => {
    const { server: s, test, now, commits, pass, handed } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "In", messageId: "<i@x>" }), {
      date: now,
    });
    s.addMessage("Sent", rawMessage({ subject: "Out", messageId: "<o@x>" }), {
      date: now,
    });
    s.addFault({
      command: "SEARCH",
      action: "refuse",
      folder: "INBOX",
      when: "always",
    });
    const before = pass.state.changeCursor;

    await imapAdapter(pass, test.mailbox).changes();

    expect(handed()).toHaveLength(1);
    expect(decodeMessageId(handed()[0] ?? "")?.folder).toBe("Sent");
    expect(commits.filter((c) => c.reader?.changeCursor)).toEqual([]);
    expect(pass.state.changeCursor).toBe(before);
  });

  it("saves the change cursor before the first catch-up page, so a refusal there does not stop changes", async () => {
    const { server: s, test, now, commits, pass, handed } = await setup();
    pass.state.changeCursor = null;
    s.addFault({ command: "SELECT", action: "refuse", folder: "INBOX" });
    const adapter = imapAdapter(pass, test.mailbox);

    await expect(adapter.catchUpPage()).rejects.toThrow();
    expect(commits.some((c) => c.reader?.changeCursor)).toBe(true);
    expect(pass.state.changeCursor).toBeDefined();

    s.addMessage("Sent", rawMessage({ subject: "Out", messageId: "<o@x>" }), {
      date: now,
    });
    await adapter.changes();
    expect(handed().some((id) => decodeMessageId(id)?.folder === "Sent")).toBe(
      true,
    );
  });

  it.each([
    ["a refused FETCH", { command: "FETCH", action: "refuse" }],
    [
      "a connection dropped during STATUS",
      { command: "STATUS", action: "drop" },
    ],
  ] as const)("in read, %s is a failure, not gone", async (_name, fault) => {
    const { server: s, test, pass } = await setup();
    s.addMessage("INBOX", rawMessage({ subject: "In", messageId: "<i@x>" }));
    const [found] = await test.mailbox.searchUids("INBOX", {});
    const id = encodeMessageId({
      folder: "INBOX",
      uidValidity: s.folders.get("INBOX")?.uidValidity ?? 0,
      uid: found ?? 0,
    });
    s.addFault({ ...fault, folder: "INBOX" });
    const [row] = await imapAdapter(pass, test.mailbox).read(
      [{ messageId: id }] as never,
      "current",
    );
    expect(row).toMatchObject({ id, gone: false, failed: { network: true } });
  });
});

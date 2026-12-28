import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestMailbox, rawMessage } from "@/utils/imap/test-helpers";
import { imapAdapter } from "@/utils/engine/mail/imap-adapter";
import type { Commit, PassTools } from "@/utils/engine/mail/pass-types";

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

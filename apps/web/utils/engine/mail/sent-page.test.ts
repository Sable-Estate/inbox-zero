import { describe, expect, it, vi } from "vitest";

vi.mock("@/utils/prisma", () => ({ default: {} }));
vi.mock("@/utils/redis", () => ({
  redis: { get: async () => null, set: async () => "OK" },
}));
vi.mock("@/utils/email/local-mail-sync-budget", () => ({
  gmailMailSyncCosts: { list: 1 },
  withLocalMailSyncBudget: async (
    _budget: unknown,
    run: (signal: AbortSignal) => unknown,
  ) => run(new AbortController().signal),
}));

import type { gmail_v1 } from "@googleapis/gmail";
import type { OutlookClient } from "@/utils/outlook/client-types";
import { gmailAdapter } from "@/utils/engine/mail/gmail-adapter";
import { outlookAdapter } from "@/utils/engine/mail/outlook-adapter";
import type { Commit, PassTools } from "@/utils/engine/mail/pass-types";

const after = new Date("2026-01-01T00:00:00.000Z");
const sent = [
  { id: "new-1", at: new Date("2026-03-01T00:00:00.000Z") },
  { id: "new-2", at: new Date("2026-01-02T00:00:00.000Z") },
  { id: "old-1", at: new Date("2025-06-01T00:00:00.000Z") },
  { id: "old-2", at: new Date("2024-01-01T00:00:00.000Z") },
];

describe("the one-time read of old sent mail for Bcc", () => {
  it("does not read a Gmail message older than the window again", async () => {
    const list = vi.fn(async (params: { q?: string }) => {
      const seconds = Number(/^after:(\d+)$/.exec(params.q ?? "")?.[1] ?? 0);
      return {
        data: {
          messages: sent
            .filter((m) => m.at.getTime() >= seconds * 1000)
            .map((m) => ({ id: m.id })),
        },
      };
    });
    const gmail = {
      users: { messages: { list } },
    } as unknown as gmail_v1.Gmail;
    const { pass, commits } = fakePass();

    await gmailAdapter(pass, gmail).sentPage?.();

    expect(dueIds(commits)).toEqual(["new-1", "new-2"]);
  });

  it("does not read an Outlook message older than the window again", async () => {
    const filters: string[] = [];
    const client = {
      getClient: () => ({
        api: () => {
          const builder = {
            header: () => builder,
            select: () => builder,
            top: () => builder,
            options: () => builder,
            middlewareOptions: () => builder,
            filter: (value: string) => {
              filters.push(value);
              return builder;
            },
            get: async () => {
              const from = /receivedDateTime ge (\S+)/.exec(
                filters[0] ?? "",
              )?.[1];
              return {
                value: sent
                  .filter((m) => from && m.at >= new Date(from))
                  .map((m) => ({ id: m.id })),
              };
            },
          };
          return builder;
        },
      }),
    } as unknown as OutlookClient;
    const { pass, commits } = fakePass();

    await outlookAdapter(pass, client).sentPage?.();

    expect(dueIds(commits)).toEqual(["new-1", "new-2"]);
  });
});

function dueIds(commits: Commit[]) {
  return commits.flatMap((c) => c.due ?? []).flatMap((d) => d.ids);
}

function fakePass() {
  const commits: Commit[] = [];
  const pass = {
    connectionId: "connection-1",
    emailAccountId: "account-1",
    clock: { now: () => new Date("2026-06-01T00:00:00.000Z") },
    state: { after, bccCursor: null, bccDone: false },
    bcc: true,
    commit: async (change: Commit) => {
      commits.push(change);
    },
    keepLease: async () => {},
    versionNow: () => 1,
  } as unknown as PassTools;
  return { pass, commits };
}

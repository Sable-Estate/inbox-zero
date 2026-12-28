import { afterEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import {
  type ImapAccountSettings,
  testMailboxConnection,
} from "@/utils/imap/connection";
import { ImapConnectionError } from "@/utils/imap/errors";
import { openImapClient } from "@/utils/imap/connection";
import { resolvePublicAddress } from "@/utils/imap/network";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";

let server: FakeMailServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

const network = (s: FakeMailServer) => ({
  resolve: async () => [{ address: "127.0.0.1", family: 4 as const }],
  allowPrivateAddresses: true,
  allowAnyPort: true,
  tlsCa: s.ca,
});

function settings(
  s: FakeMailServer,
  overrides: Partial<ImapAccountSettings> = {},
): ImapAccountSettings {
  return {
    username: s.user,
    password: s.password,
    imap: { host: "localhost", port: s.imapPort, security: "tls" },
    smtp: { host: "localhost", port: s.smtpPort, security: "tls" },
    ...overrides,
  };
}

describe("addresses", () => {
  it.each([
    ["127.0.0.1"],
    ["10.1.2.3"],
    ["192.168.0.9"],
    ["169.254.169.254"],
    ["::1"],
  ])("refuses a private or loopback address %s", async (address) => {
    const family = address.includes(":") ? (6 as const) : (4 as const);
    await expect(
      resolvePublicAddress("mail.example.test", {
        resolve: async () => [{ address, family }],
      }),
    ).rejects.toMatchObject({ kind: "server_not_reached", reason: "address" });
  });

  it("refuses a name that resolves to a private address among public ones", async () => {
    await expect(
      resolvePublicAddress("mail.example.test", {
        resolve: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
      }),
    ).rejects.toBeInstanceOf(ImapConnectionError);
  });

  it("connects to the address it checked, even when the name changes its address afterwards", async () => {
    let calls = 0;
    const dialed: string[] = [];
    const resolve = async () => {
      calls += 1;
      return [
        calls === 1
          ? { address: "93.184.216.34", family: 4 as const }
          : { address: "127.0.0.1", family: 4 as const },
      ];
    };
    await expect(
      openImapClient(
        {
          username: "a@example.test",
          password: "made-up-password-1",
          imap: { host: "mail.example.test", port: 993, security: "tls" },
          smtp: { host: "mail.example.test", port: 465, security: "tls" },
        },
        {
          network: { resolve },
          createClient: (clientOptions) => {
            dialed.push(String(clientOptions.host));
            return {
              connect: async () => {
                throw new Error("stop");
              },
              close: async () => {},
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(ImapConnectionError);
    expect(dialed).toEqual(["93.184.216.34"]);
    expect(calls).toBe(1);
  });

  it("refuses a plain connection and unusual ports", async () => {
    await expect(
      openImapClient(
        {
          username: "a@example.test",
          password: "made-up-password-1",
          imap: {
            host: "mail.example.test",
            port: 143,
            security: "none" as never,
          },
          smtp: { host: "mail.example.test", port: 465, security: "tls" },
        },
        {
          network: {
            resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        },
      ),
    ).rejects.toMatchObject({ kind: "server_not_reached" });
  });
});

describe("testing a mailbox before saving", () => {
  it("accepts good settings after trying both servers", async () => {
    server = await startFakeMailServer();
    const result = await testMailboxConnection(settings(server), {
      network: network(server),
    });
    expect(result).toEqual({ ok: true });
    expect(server.commands).toContain("AUTHENTICATE");
    expect(server.wire.some((line) => line.startsWith("SMTP AUTH"))).toBe(true);
  });

  it("names a refused password", async () => {
    server = await startFakeMailServer();
    const result = await testMailboxConnection(
      settings(server, { password: "wrong-made-up-pass" }),
      { network: network(server) },
    );
    expect(result).toMatchObject({ ok: false, failed: "password_refused" });
  });

  it("names IMAP switched off", async () => {
    server = await startFakeMailServer({ switches: { imapDisabled: true } });
    const result = await testMailboxConnection(settings(server), {
      network: network(server),
    });
    expect(result).toMatchObject({ ok: false, failed: "imap_disabled" });
  });

  it("names a refused send", async () => {
    server = await startFakeMailServer({ switches: { smtpRefuses: true } });
    const result = await testMailboxConnection(settings(server), {
      network: network(server),
    });
    expect(result).toMatchObject({ ok: false, failed: "sending_refused" });
  });

  it("names a server that is not reached", async () => {
    server = await startFakeMailServer();
    const result = await testMailboxConnection(
      settings(server, {
        imap: { host: "localhost", port: 1, security: "tls" },
      }),
      { network: network(server) },
    );
    expect(result).toMatchObject({ ok: false, failed: "server_not_reached" });
  });

  it("does not trust a certificate it cannot verify", async () => {
    server = await startFakeMailServer();
    const result = await testMailboxConnection(settings(server), {
      network: { ...network(server), tlsCa: undefined },
    });
    expect(result).toMatchObject({ ok: false, failed: "server_not_reached" });
  });

  it("requires STARTTLS to be offered when asked for", async () => {
    server = await startFakeMailServer({
      imapSecurity: "plain",
      smtpSecurity: "plain",
    });
    const result = await testMailboxConnection(
      settings(server, {
        imap: {
          host: "localhost",
          port: server.imapPort,
          security: "starttls",
        },
      }),
      { network: network(server) },
    );
    expect(result).toMatchObject({ ok: false, failed: "server_not_reached" });
  });

  it("works with STARTTLS", async () => {
    server = await startFakeMailServer({
      imapSecurity: "starttls",
      smtpSecurity: "starttls",
    });
    const result = await testMailboxConnection(
      settings(server, {
        imap: {
          host: "localhost",
          port: server.imapPort,
          security: "starttls",
        },
        smtp: {
          host: "localhost",
          port: server.smtpPort,
          security: "starttls",
        },
      }),
      { network: network(server) },
    );
    expect(result).toEqual({ ok: true });
  });

  it("names a server that asks to slow down", async () => {
    server = await startFakeMailServer({ switches: { slowDown: true } });
    const result = await testMailboxConnection(settings(server), {
      network: network(server),
    });
    expect(result).toMatchObject({ ok: false, failed: "throttled" });
  });
});

describe("the password", () => {
  it("is in no log line, error or server wire log", async () => {
    server = await startFakeMailServer();
    const output: string[] = [];
    for (const method of ["log", "error", "warn", "info", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(String).join(" "));
      });
    }
    const logger = createScopedLogger("imap-test");
    const wrong = "wrong-made-up-pass";
    const result = await testMailboxConnection(
      settings(server, { password: wrong }),
      { network: network(server), logger },
    );
    const good = await testMailboxConnection(settings(server), {
      network: network(server),
      logger,
    });
    expect(good).toEqual({ ok: true });
    const everything = [JSON.stringify(result), ...output, ...server.wire].join(
      "\n",
    );
    expect(everything).not.toContain(wrong);
    expect(everything).not.toContain(server.password);
  });
});

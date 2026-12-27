import { describe, expect, it } from "vitest";
import { discoverMailServers } from "@/utils/imap/discovery";
import { testAndResolveMailbox } from "@/utils/imap/link-mailbox";
import { createScopedLogger } from "@/utils/logger";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { networkFor } from "@/utils/imap/test-helpers";

const none = {
  resolveMx: async () => [],
  resolveSrv: async () => [],
};

describe("finding the servers", () => {
  it("knows 263 by domain, with the servers outside China as the second choice", async () => {
    const result = await discoverMailServers("someone@263.net", none);
    expect(result.source).toBe("known");
    expect(
      result.candidates.map((c) => [
        c.imap.host,
        c.imap.port,
        c.smtp.host,
        c.smtp.port,
      ]),
    ).toEqual([
      ["imap.263.net", 993, "smtp.263.net", 465],
      ["imapw.263.net", 993, "smtpw.263.net", 465],
    ]);
  });

  it("knows Yahoo by its rocketmail.com domain and by its MX names", async () => {
    const byDomain = await discoverMailServers("someone@rocketmail.com", none);
    expect(byDomain).toMatchObject({ source: "known", provider: "yahoo" });
    const byMx = await discoverMailServers("someone@company.example", {
      ...none,
      resolveMx: async () => [
        { exchange: "mta5.am0.yahoodns.net.", priority: 1 },
      ],
    });
    expect(byMx).toMatchObject({ source: "mx", provider: "yahoo" });
    expect(byMx.candidates[0]?.imap.host).toBe("imap.mail.yahoo.com");
  });

  it("recognises a company domain on 263 by its MX record", async () => {
    const result = await discoverMailServers("someone@company.example", {
      ...none,
      resolveMx: async () => [{ exchange: "mx1.263xmail.com.", priority: 10 }],
    });
    expect(result).toMatchObject({ source: "mx", provider: "263" });
    expect(result.candidates[0]?.imap.host).toBe("imap.263.net");
  });

  it("recognises Alibaba Mail by its MX record and lists its regions", async () => {
    const result = await discoverMailServers("someone@company.example", {
      ...none,
      resolveMx: async () => [{ exchange: "mxw.mxhichina.com", priority: 5 }],
    });
    expect(result.provider).toBe("alibaba");
    expect(result.candidates.length).toBeGreaterThan(1);
    expect(result.candidates[0]?.imap.host).toBe("imap.qiye.aliyun.com");
  });

  it("falls back to the SRV records", async () => {
    const result = await discoverMailServers("someone@company.example", {
      ...none,
      resolveSrv: async (name) =>
        name.startsWith("_imaps")
          ? [
              {
                name: "mail.company.example.",
                port: 993,
                priority: 0,
                weight: 1,
              },
            ]
          : [
              {
                name: "smtp.company.example.",
                port: 465,
                priority: 0,
                weight: 1,
              },
            ],
    });
    expect(result.source).toBe("srv");
    expect(result.candidates[0]).toEqual({
      imap: { host: "mail.company.example", port: 993, security: "tls" },
      smtp: { host: "smtp.company.example", port: 465, security: "tls" },
    });
  });

  it("asks for settings when nothing is found", async () => {
    expect(await discoverMailServers("someone@company.example", none)).toEqual({
      candidates: [],
      source: "none",
    });
  });

  it("says in one word what a provider needs", async () => {
    expect((await discoverMailServers("a@qq.com", none)).note).toBe(
      "authorization_code",
    );
    expect((await discoverMailServers("a@icloud.com", none)).note).toBe(
      "app_password",
    );
  });
});

describe("linking", () => {
  let server: FakeMailServer | undefined;

  it("tries the next set of servers when the first does not answer", async () => {
    server = await startFakeMailServer();
    try {
      const result = await testAndResolveMailbox({
        email: server.user,
        password: server.password,
        logger: createScopedLogger("imap-test"),
        network: networkFor(server),
        discover: async () => ({
          source: "known",
          candidates: [
            {
              imap: { host: "localhost", port: 1, security: "tls" },
              smtp: { host: "localhost", port: 1, security: "tls" },
            },
            {
              imap: {
                host: "localhost",
                port: server?.imapPort ?? 0,
                security: "tls",
              },
              smtp: {
                host: "localhost",
                port: server?.smtpPort ?? 0,
                security: "tls",
              },
            },
          ],
        }),
      });
      expect(result.ok).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("asks for server settings when the domain is unknown", async () => {
    const result = await testAndResolveMailbox({
      email: "a@company.example",
      password: "made-up-password-1",
      logger: createScopedLogger("imap-test"),
      discover: async () => ({ candidates: [], source: "none" }),
    });
    expect(result).toMatchObject({ ok: false, failed: "settings_needed" });
  });

  it("names a refused password without saving anything", async () => {
    server = await startFakeMailServer();
    try {
      const result = await testAndResolveMailbox({
        email: server.user,
        password: "wrong-made-up-pass",
        logger: createScopedLogger("imap-test"),
        network: networkFor(server),
        discover: async () => ({
          source: "known",
          candidates: [
            {
              imap: {
                host: "localhost",
                port: server?.imapPort ?? 0,
                security: "tls",
              },
              smtp: {
                host: "localhost",
                port: server?.smtpPort ?? 0,
                security: "tls",
              },
            },
          ],
        }),
      });
      expect(result).toMatchObject({
        ok: false,
        failed: "password_refused",
        server: "imap",
      });
    } finally {
      await server.close();
    }
  });
});

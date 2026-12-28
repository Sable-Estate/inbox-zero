import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeMailServer,
  startFakeMailServer,
} from "@/utils/imap/fake-mail-server";
import { createTestProvider } from "@/utils/imap/test-helpers";

let server: FakeMailServer | undefined;
let closers: Array<{ close(): Promise<void> }> = [];
const sink = "sink@example.test";

afterEach(async () => {
  delete process.env.EMAIL_TEST_SINK;
  await Promise.all(closers.map((c) => c.close()));
  closers = [];
  await server?.close();
  server = undefined;
});

async function setup() {
  server = await startFakeMailServer();
  const test = createTestProvider(server);
  closers.push(test.source);
  return { server, ...test };
}

describe("the test sink", () => {
  it("takes to, cc and bcc of a new mail when set", async () => {
    process.env.EMAIL_TEST_SINK = sink;
    const { server: s, provider } = await setup();
    await provider.sendEmail({
      to: "ann@example.test",
      cc: "bob@example.test",
      bcc: "cy@example.test",
      subject: "Hi",
      messageText: "Hello",
    });
    expect(s.deliveries).toHaveLength(1);
    expect(s.deliveries[0]?.to).toEqual([sink]);
    const source = s.deliveries[0]?.source.toString("utf8") ?? "";
    expect(source).toMatch(/^To: sink@example\.test/m);
    expect(source).not.toMatch(/^(Cc|Bcc):/im);
  });

  it("keeps the recipients when not set", async () => {
    const { server: s, provider } = await setup();
    await provider.sendEmail({
      to: "ann@example.test",
      cc: "bob@example.test",
      bcc: "cy@example.test",
      subject: "Hi",
      messageText: "Hello",
    });
    expect(s.deliveries[0]?.to.sort()).toEqual([
      "ann@example.test",
      "bob@example.test",
      "cy@example.test",
    ]);
  });

  it("takes a stored draft and leaves the body bytes alone", async () => {
    const { server: s, provider } = await setup();
    const draft = await provider.createDraft({
      to: "ann@example.test",
      cc: "bob@example.test",
      subject: "Plan",
      messageHtml: "<p>Grüße, café</p>",
    });
    process.env.EMAIL_TEST_SINK = sink;
    await provider.sendDraft(draft.id);
    expect(s.deliveries).toHaveLength(1);
    expect(s.deliveries[0]?.to).toEqual([sink]);
    const source = s.deliveries[0]?.source ?? Buffer.alloc(0);
    expect(source.toString("utf8")).toMatch(/^To: sink@example\.test/m);
    expect(source.toString("utf8")).not.toMatch(/^(Cc|Bcc):/im);
    expect(source.toString("latin1")).toContain("Gr=C3=BC=C3=9Fe, caf=C3=A9");
  });

  it("sends a stored draft to its recipients when not set", async () => {
    const { server: s, provider } = await setup();
    const draft = await provider.createDraft({
      to: "ann@example.test",
      subject: "Plan",
      messageHtml: "<p>Hi</p>",
    });
    await provider.sendDraft(draft.id);
    expect(s.deliveries[0]?.to).toEqual(["ann@example.test"]);
  });
});

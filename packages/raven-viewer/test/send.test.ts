import { describe, expect, it } from "vitest";
import { HostError } from "../src/host";
import { sendTwoCall } from "../src/send";
import { fakeHost, ok } from "./fake-host";

const payload = {
  emailAccountId: "acct-1",
  to: "sam@example.test",
  subject: "Lunch",
  body: "Noon works.",
  mutationId: "11111111-1111-4111-8111-111111111111",
};

/** The server of send_mail: a preview first, then one send per mutationId. */
function mailServer(options: { loseConfirmedAnswers?: number } = {}) {
  let lost = options.loseConfirmedAnswers ?? 0;
  const sentFor = new Set<string>();
  const state = { sends: 0 };
  const handler = (args: Record<string, unknown>) => {
    if (!args.confirmationId)
      return ok({ sent: false, confirmationId: "conf-1", preview: {} });
    const mutationId = String(args.mutationId);
    const repeat = sentFor.has(mutationId);
    if (!repeat) {
      sentFor.add(mutationId);
      state.sends += 1;
    }
    if (lost > 0) {
      lost -= 1;
      return new HostError("timeout", "no answer");
    }
    return ok({ sent: true, repeat, confirmationId: "conf-1" });
  };
  return { handler, state };
}

describe("two-call send", () => {
  it("previews, then confirms with the same mutationId", async () => {
    const server = mailServer();
    const host = fakeHost({ send_mail: server.handler });
    const outcome = await sendTwoCall(host, payload);
    expect(outcome).toEqual({ phase: "sent" });
    expect(host.calls).toHaveLength(2);
    expect(host.calls[0].args.confirmationId).toBeUndefined();
    expect(host.calls[1].args).toMatchObject({
      confirmationId: "conf-1",
      mutationId: payload.mutationId,
    });
    expect(server.state.sends).toBe(1);
  });

  it("sends once when the first answer to the confirmed call is lost", async () => {
    const server = mailServer({ loseConfirmedAnswers: 1 });
    const host = fakeHost({ send_mail: server.handler });
    const outcome = await sendTwoCall(host, payload);
    expect(outcome).toEqual({ phase: "sent" });
    expect(server.state.sends).toBe(1);
    expect(host.count("send_mail")).toBe(3);
  });

  it("says it is unclear when no answer comes, and a check sends nothing new", async () => {
    const server = mailServer({ loseConfirmedAnswers: 2 });
    const host = fakeHost({ send_mail: server.handler });
    const outcome = await sendTwoCall(host, payload);
    expect(outcome).toEqual({ phase: "unclear", confirmationId: "conf-1" });
    const before = host.count("send_mail");
    const again = await sendTwoCall(host, payload, {
      confirmationId: "conf-1",
    });
    expect(again).toEqual({ phase: "sent" });
    expect(
      host.calls
        .slice(before)
        .every((call) => call.args.confirmationId === "conf-1"),
    ).toBe(true);
    expect(server.state.sends).toBe(1);
  });

  it("fails plainly when the preview fails, and makes no second call", async () => {
    const host = fakeHost({
      send_mail: () => new Error("Missing required permission: mcp:send"),
    });
    const outcome = await sendTwoCall(host, payload);
    expect(outcome.phase).toBe("failed");
    expect(host.count("send_mail")).toBe(1);
  });

  it("reports a mail that was already sent without sending again", async () => {
    const host = fakeHost({
      send_mail: () =>
        ok({
          sent: false,
          confirmationId: "conf-2",
          alreadySentAt: "2026-12-27T10:00:00Z",
        }),
    });
    expect(await sendTwoCall(host, payload)).toEqual({
      phase: "sent",
      alreadySent: true,
    });
    expect(host.count("send_mail")).toBe(1);
  });
});

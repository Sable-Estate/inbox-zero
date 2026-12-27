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

  it("does not say Sent when the server reports a send that failed or is not decided", async () => {
    const failed = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({
              sent: true,
              status: "failed",
              message: "The mailbox refused it.",
            })
          : ok({ sent: false, confirmationId: "c" }),
    });
    expect(await sendTwoCall(failed, payload)).toEqual({
      phase: "failed",
      message: "The mailbox refused it.",
    });

    const uncertain = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? ok({ sent: true, status: "uncertain", message: "Check Sent." })
          : ok({ sent: false, confirmationId: "c" }),
    });
    expect(await sendTwoCall(uncertain, payload)).toMatchObject({
      phase: "unclear",
      message: "Check Sent.",
    });

    for (const status of ["sent", "sending", "held", "scheduled"]) {
      const accepted = fakeHost({
        send_mail: (args) =>
          args.confirmationId
            ? ok({ sent: true, status })
            : ok({ sent: false, confirmationId: "c" }),
      });
      expect(await sendTwoCall(accepted, payload), status).toEqual({
        phase: "sent",
      });
    }
  });

  it("is plain failure, not unclear, when the server refuses the confirmed call", async () => {
    const host = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? new Error("The mailbox is not available.")
          : ok({ sent: false, confirmationId: "c" }),
    });
    expect(await sendTwoCall(host, payload)).toEqual({
      phase: "failed",
      message: "The mailbox is not available.",
    });
    expect(host.count("send_mail")).toBe(2);
  });

  it("confirms again with the new confirmation when the first one ran out, still with the same mutationId", async () => {
    let previews = 0;
    const host = fakeHost({
      send_mail: (args) => {
        if (!args.confirmationId)
          return ok({ sent: false, confirmationId: "c1" });
        if (args.confirmationId === "c1")
          return ok({
            sent: false,
            confirmationId: "c2",
            message: "The confirmation expired.",
          });
        previews += 1;
        return ok({ sent: true, status: "sent" });
      },
    });
    expect(await sendTwoCall(host, payload, { confirmationId: "c1" })).toEqual({
      phase: "sent",
    });
    expect(previews).toBe(1);
    expect(
      host.calls.every((call) => call.args.mutationId === payload.mutationId),
    ).toBe(true);
  });

  it("stops at an earlier send of the same mail that waits for a sign-in", async () => {
    const host = fakeHost({
      send_mail: () =>
        ok({
          sent: false,
          confirmationId: "c",
          alreadyQueuedAt: "2026-12-27T10:00:00Z",
          message: "Waiting for a sign-in.",
        }),
    });
    expect(await sendTwoCall(host, payload)).toEqual({
      phase: "unclear",
      confirmationId: null,
      message: "Waiting for a sign-in.",
    });
    expect(host.count("send_mail")).toBe(1);
  });

  it("counts every error of the confirming call that is not a clear refusal as unclear", async () => {
    for (const failure of [
      new HostError("rpc", "Gateway error"),
      new HostError("closed", "channel closed"),
    ]) {
      const host = fakeHost({
        send_mail: (args) =>
          args.confirmationId
            ? failure
            : ok({ sent: false, confirmationId: "c" }),
      });
      expect(await sendTwoCall(host, payload)).toEqual({
        phase: "unclear",
        confirmationId: "c",
      });
    }
    const unreadable = fakeHost({
      send_mail: (args) =>
        args.confirmationId
          ? { content: [{ type: "text", text: "<html>bad gateway" }] }
          : ok({ sent: false, confirmationId: "c" }),
    });
    expect((await sendTwoCall(unreadable, payload)).phase).toBe("unclear");
  });

  it("does not call a refusal 'nothing was sent' after an earlier call went unanswered", async () => {
    let confirmed = 0;
    const host = fakeHost({
      send_mail: (args) => {
        if (!args.confirmationId)
          return ok({ sent: false, confirmationId: "c" });
        confirmed += 1;
        return confirmed === 1
          ? new HostError("timeout", "no answer")
          : new Error("The mailbox could not be read.");
      },
    });
    const outcome = await sendTwoCall(host, payload);
    expect(outcome.phase).toBe("unclear");
    // A check after a lost answer is unclear too when the server refuses it.
    const check = await sendTwoCall(host, payload, { confirmationId: "c" });
    expect(check.phase).toBe("unclear");
  });

  it("keeps a check without a confirmation unclear when even the preview fails", async () => {
    const host = fakeHost({ send_mail: () => new HostError("closed", "gone") });
    expect(
      (await sendTwoCall(host, payload, { confirmationId: null })).phase,
    ).toBe("unclear");
    const refused = fakeHost({ send_mail: () => new Error("offline") });
    expect(
      (await sendTwoCall(refused, payload, { confirmationId: null })).phase,
    ).toBe("unclear");
  });
});

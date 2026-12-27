// @vitest-environment node
import { describe, expect, it } from "vitest";
// @ts-expect-error the demo's made-up server has no types of its own
import { createMock } from "../demo/mock.js";

type Answer = { structuredContent: Record<string, unknown> } | "__lost__";
type Mock = {
  state: { sends: number };
  call: (name: string, args: Record<string, unknown>) => Answer;
};

const mail = {
  emailAccountId: "acct-work",
  to: "sam@example.test",
  subject: "Lunch",
  body: "Noon works.",
  mutationId: "11111111-1111-4111-8111-111111111111",
};

function server(options = {}) {
  const mock = createMock(options) as Mock;
  return {
    mock,
    send: (args: Record<string, unknown>) =>
      (mock.call("send_mail", { ...mail, ...args }) as Exclude<Answer, string>)
        .structuredContent,
  };
}

describe("the made-up mail server answers like the real confirmation", () => {
  it("sends nothing on the first call and binds the confirmation to the content", () => {
    const { mock, send } = server();
    const preview = send({});
    expect(preview.sent).toBe(false);
    expect(mock.state.sends).toBe(0);
    // Changed content does not use the confirmation: a new preview comes back.
    const changed = send({
      confirmationId: preview.confirmationId,
      body: "Changed.",
    });
    expect(changed.sent).toBe(false);
    expect(changed.confirmationId).not.toBe(preview.confirmationId);
    expect(mock.state.sends).toBe(0);
  });

  it("uses a confirmation once; a repeat gets the state of the send and starts nothing", () => {
    const { mock, send } = server();
    const { confirmationId } = send({});
    const first = send({ confirmationId });
    expect(first).toMatchObject({ sent: true, repeat: false, status: "held" });
    const again = send({ confirmationId });
    expect(again).toMatchObject({ sent: true, repeat: true });
    expect(mock.state.sends).toBe(1);
  });

  it("marks sent content: a new preview of the same mail says it was sent", () => {
    const { send } = server();
    const { confirmationId } = send({});
    send({ confirmationId });
    const next = send({ mutationId: "22222222-2222-4222-8222-222222222222" });
    expect(next.sent).toBe(false);
    expect(next.alreadySentAt).toBeTruthy();
  });

  it("sends once per mutationId even through a second confirmation", () => {
    const { mock, send } = server();
    const one = send({}).confirmationId;
    send({ confirmationId: one });
    const two = send({}).confirmationId;
    send({ confirmationId: two });
    expect(mock.state.sends).toBe(1);
  });

  it("loses the answer after the mail went out when asked to", () => {
    const { mock, send } = server({ dropConfirmedSends: 1 });
    const { confirmationId } = send({});
    expect(mock.call("send_mail", { ...mail, confirmationId })).toBe(
      "__lost__",
    );
    expect(mock.state.sends).toBe(1);
    expect(send({ confirmationId })).toMatchObject({
      sent: true,
      repeat: true,
    });
    expect(mock.state.sends).toBe(1);
  });
});

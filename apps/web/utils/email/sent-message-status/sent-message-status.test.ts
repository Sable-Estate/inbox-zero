import { describe, expect, it } from "vitest";
import {
  pickSentMessageStatus,
  type SentMessageStatusInput,
  type SentSign,
} from "./sent-message-status";

const T = "2026-12-26T12:00:00.000Z";
const none = { firstOpenedAt: null, lastOpenedAt: null, openCount: 0 };

const facts: Record<SentSign, SentMessageStatusInput> = {
  notDelivered: { notDeliveredAt: T },
  replied: { repliedAt: T },
  fileOpened: { open: { ...none, fileFirstOpenedAt: T, fileOpenCount: 1 } },
  opened: { open: { ...none, firstOpenedAt: T, openCount: 1 } },
  delivered: { open: { ...none, autoLoadedAt: T } },
  noOpenSeen: { open: none },
};
const order = Object.keys(facts) as SentSign[];

function combine(...inputs: SentMessageStatusInput[]): SentMessageStatusInput {
  const combined: SentMessageStatusInput = {};
  let open: Record<string, unknown> | undefined;
  for (const input of inputs) {
    Object.assign(combined, input);
    if (input.open) open = { ...none, ...open, ...definedOnly(input.open) };
  }
  return { ...combined, open: open as never };
}

describe("pickSentMessageStatus", () => {
  it.each(order)("shows %s alone", (sign) => {
    expect(pickSentMessageStatus(facts[sign])?.sign).toBe(sign);
  });

  it("shows nothing without a picture row, a notice or an answer", () => {
    expect(pickSentMessageStatus({})).toBeNull();
    expect(pickSentMessageStatus({ open: null })).toBeNull();
  });

  const pairs = order.flatMap((stronger, index) =>
    order.slice(index + 1).map((weaker) => [stronger, weaker] as const),
  );
  it.each(pairs)("%s beats %s", (stronger, weaker) => {
    // A row with an opening is not also "no open seen".
    if (weaker === "noOpenSeen" && facts[stronger].open) return;
    const result = pickSentMessageStatus(
      combine(facts[weaker], facts[stronger]),
    );
    expect(result?.sign).toBe(stronger);
    expect(
      pickSentMessageStatus(combine(facts[stronger], facts[weaker]))?.sign,
    ).toBe(stronger);
  });

  it("never lists 'delivered' beside a stronger sign, even when a scanner loaded the picture", () => {
    const result = pickSentMessageStatus({
      open: { ...none, firstOpenedAt: T, openCount: 1, autoLoadedAt: T },
    });
    expect(result).toEqual({ sign: "opened", others: [] });
  });

  it("lists the other known signs with their times, but never 'no open seen'", () => {
    const result = pickSentMessageStatus(
      combine(facts.notDelivered, facts.replied, {
        open: {
          ...none,
          firstOpenedAt: "2026-12-26T13:00:00.000Z",
          openCount: 1,
        },
      }),
    );
    expect(result).toEqual({
      sign: "notDelivered",
      others: [
        { sign: "replied", at: T },
        { sign: "opened", at: "2026-12-26T13:00:00.000Z" },
      ],
    });
    expect(
      pickSentMessageStatus(combine(facts.replied, facts.noOpenSeen))?.others,
    ).toEqual([]);
  });
});

function definedOnly(value: object | null | undefined) {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([, v]) => v !== null && v !== 0),
  );
}

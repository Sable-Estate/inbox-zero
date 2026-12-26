import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  OPEN_TRACKING_DEFAULT_ON_USERS: undefined as string | undefined,
}));
vi.mock("@/env", () => ({ env: settings }));

import { isSentMessageOpenTrackingOn } from "./sent-message-open-tracking";

const named = "person-a@example.com";

describe("isSentMessageOpenTrackingOn", () => {
  beforeEach(() => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = `${named}, person-b@example.com`;
  });

  it("never chosen: off", () => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = undefined;
    expect(
      isSentMessageOpenTrackingOn({
        chosen: null,
        userEmail: "other@example.com",
      }),
    ).toBe(false);
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = `${named}`;
    expect(
      isSentMessageOpenTrackingOn({
        chosen: null,
        userEmail: "other@example.com",
      }),
    ).toBe(false);
  });

  it("never chosen, user named: on, in each of their mailboxes", () => {
    for (const mailboxes of [2, 3]) {
      for (let i = 0; i < mailboxes; i++) {
        expect(
          isSentMessageOpenTrackingOn({ chosen: null, userEmail: named }),
        ).toBe(true);
      }
    }
  });

  it("a mailbox address in the list, but another user's: off", () => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = "mailbox-x@example.com";
    expect(
      isSentMessageOpenTrackingOn({
        chosen: null,
        userEmail: "owner-y@example.com",
      }),
    ).toBe(false);
  });

  it("chosen off, user named: off", () => {
    expect(
      isSentMessageOpenTrackingOn({ chosen: false, userEmail: named }),
    ).toBe(false);
  });

  it("chosen on, user not named: on", () => {
    expect(
      isSentMessageOpenTrackingOn({
        chosen: true,
        userEmail: "other@example.com",
      }),
    ).toBe(true);
  });

  it("spaces, capitals, an empty entry and a trailing comma", () => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS =
      "  , Person-A@Example.COM ,, other@example.com,";
    expect(
      isSentMessageOpenTrackingOn({
        chosen: null,
        userEmail: " person-a@example.com ",
      }),
    ).toBe(true);
    expect(isSentMessageOpenTrackingOn({ chosen: null, userEmail: "" })).toBe(
      false,
    );
    expect(
      isSentMessageOpenTrackingOn({
        chosen: null,
        userEmail: "third@example.com",
      }),
    ).toBe(false);
  });

  it("setting missing", () => {
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = undefined;
    expect(
      isSentMessageOpenTrackingOn({ chosen: null, userEmail: named }),
    ).toBe(false);
    settings.OPEN_TRACKING_DEFAULT_ON_USERS = "";
    expect(
      isSentMessageOpenTrackingOn({ chosen: null, userEmail: named }),
    ).toBe(false);
    expect(
      isSentMessageOpenTrackingOn({ chosen: true, userEmail: named }),
    ).toBe(true);
  });
});

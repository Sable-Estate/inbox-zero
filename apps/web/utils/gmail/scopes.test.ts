import { beforeEach, describe, expect, it, vi } from "vitest";

const envMock = vi.hoisted(() => ({
  NEXT_PUBLIC_CONTACTS_ENABLED: true,
  NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED: true,
}));

vi.mock("@/env", () => ({
  env: envMock,
}));

const SAVED = "https://www.googleapis.com/auth/contacts.readonly";
const OTHER = "https://www.googleapis.com/auth/contacts.other.readonly";
const OLD = "https://www.googleapis.com/auth/contacts";

describe("Gmail scopes", () => {
  beforeEach(() => {
    envMock.NEXT_PUBLIC_CONTACTS_ENABLED = true;
    envMock.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED = true;
    vi.resetModules();
  });

  it("no setting touched: consent asks for contacts, the book comes in", async () => {
    const { REQUIRED_SCOPES, SCOPES } = await import("./scopes");

    expect(SCOPES).toContain(SAVED);
    expect(SCOPES).toContain(OTHER);
    expect(SCOPES).not.toContain(OLD);
    expect(REQUIRED_SCOPES).not.toContain(SAVED);
    expect(REQUIRED_SCOPES).not.toContain(OTHER);
  });

  it("old Google grant counts", async () => {
    const { getGoogleContactsGrant } = await import("./scopes");

    expect(getGoogleContactsGrant(`email ${OLD}`)).toEqual({
      saved: true,
      other: false,
    });
    expect(getGoogleContactsGrant(`${SAVED},${OTHER}`)).toEqual({
      saved: true,
      other: true,
    });
    expect(getGoogleContactsGrant("email profile")).toEqual({
      saved: false,
      other: false,
    });
    expect(getGoogleContactsGrant(null)).toEqual({
      saved: false,
      other: false,
    });
  });

  it("asks for no contacts when the setting is switched off", async () => {
    envMock.NEXT_PUBLIC_CONTACTS_ENABLED = false;
    const { SCOPES } = await import("./scopes");

    expect(SCOPES).not.toContain(SAVED);
    expect(SCOPES).not.toContain(OTHER);
  });

  it("does not ask for Other Contacts when only that setting is off", async () => {
    envMock.NEXT_PUBLIC_GMAIL_OTHER_CONTACTS_ENABLED = false;
    const { SCOPES } = await import("./scopes");

    expect(SCOPES).toContain(SAVED);
    expect(SCOPES).not.toContain(OTHER);
  });
});

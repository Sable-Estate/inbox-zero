import { describe, expect, it, vi } from "vitest";
import {
  classifyGoogleBookError,
  googleBookSource,
} from "@/utils/engine/address-books/google";

function people(list: ReturnType<typeof vi.fn>, other = vi.fn()) {
  return {
    people: { connections: { list } },
    otherContacts: { list: other },
  } as never;
}
const source = (list: ReturnType<typeof vi.fn>, other = vi.fn()) =>
  googleBookSource({
    people: people(list, other),
    grantedScope: "https://www.googleapis.com/auth/contacts",
    otherEnabled: true,
  });

describe("Google book source", () => {
  it("asks for names, addresses, web pages and metadata only, a page of 1,000, with a sync token", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        connections: [
          {
            resourceName: "people/c1",
            names: [{ displayName: "Made Up" }],
            emailAddresses: [
              { value: "Made@Example.invalid" },
              { value: "made@example.invalid" },
            ],
            urls: [
              { value: "https://example.invalid" },
              { value: "https://de.linkedin.com/in/Made-Up?x=1" },
            ],
          },
          { resourceName: "people/c2", names: [{ displayName: "No Mail" }] },
        ],
        nextSyncToken: "tok",
      },
    });
    const page = await source(list).readPage({
      book: { book: "saved", kind: "saved" },
      mode: "full",
      syncToken: null,
      cursor: null,
    });
    expect(list).toHaveBeenCalledWith({
      resourceName: "people/me",
      personFields: "names,emailAddresses,urls,metadata",
      pageSize: 1000,
      pageToken: undefined,
      requestSyncToken: true,
      syncToken: undefined,
    });
    expect(page).toEqual({
      entries: [
        {
          entry_id: "people/c1",
          name: "Made Up",
          addresses: ["Made@Example.invalid"],
          linkedin: "https://www.linkedin.com/in/made-up",
        },
      ],
      removed: [],
      nextCursor: null,
      token: "tok",
    });
  });

  it("other contacts read names, addresses and metadata only", async () => {
    const other = vi.fn().mockResolvedValue({
      data: { otherContacts: [], nextPageToken: "next" },
    });
    const page = await source(vi.fn(), other).readPage({
      book: { book: "other", kind: "other" },
      mode: "changes",
      syncToken: "old",
      cursor: "p2",
    });
    expect(other).toHaveBeenCalledWith({
      readMask: "names,emailAddresses,metadata",
      pageSize: 1000,
      pageToken: "p2",
      requestSyncToken: true,
      syncToken: "old",
    });
    expect(page.nextCursor).toBe("next");
    expect(page.token).toBeNull();
  });

  it("a deleted person, or one left without an address, is removed in a change run", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        connections: [
          { resourceName: "people/c1", metadata: { deleted: true } },
          { resourceName: "people/c2", emailAddresses: [] },
          {
            resourceName: "people/c3",
            emailAddresses: [{ value: "a@example.invalid" }],
          },
        ],
        nextSyncToken: "t2",
      },
    });
    const page = await source(list).readPage({
      book: { book: "saved", kind: "saved" },
      mode: "changes",
      syncToken: "t1",
      cursor: null,
    });
    expect(page.removed).toEqual(["people/c1", "people/c2"]);
    expect(page.entries.map((e) => e.entry_id)).toEqual(["people/c3"]);
  });

  it("old grant of contacts counts; nothing granted is denied", async () => {
    const none = googleBookSource({
      people: people(vi.fn()),
      grantedScope: "email",
      otherEnabled: true,
    });
    expect(await none.discover([])).toEqual({
      books: [],
      denied: ["saved", "other"],
    });
    expect(await source(vi.fn()).discover([])).toEqual({
      books: [{ book: "saved", kind: "saved" }],
      denied: ["other"],
    });
  });

  it("EXPIRED_SYNC_TOKEN is found before the limits", () => {
    const error = Object.assign(new Error("Sync token is expired"), {
      status: 400,
      response: {
        status: 400,
        data: {
          error: {
            code: 400,
            status: "FAILED_PRECONDITION",
            details: [{ reason: "EXPIRED_SYNC_TOKEN" }],
          },
        },
      },
    });
    expect(classifyGoogleBookError(error)).toMatchObject({
      failure: { kind: "expired_token" },
    });
    const limited = Object.assign(new Error("EXPIRED_SYNC_TOKEN soon"), {
      status: 429,
    });
    expect(classifyGoogleBookError(limited)).toMatchObject({
      failure: { kind: "expired_token" },
    });
  });

  it("limits wait as long as Google says; the service not enabled is no missing permission", () => {
    const limited = Object.assign(new Error("slow down"), {
      status: 429,
      response: { status: 429, headers: { "retry-after": "120" } },
    });
    expect(classifyGoogleBookError(limited)).toMatchObject({
      failure: { kind: "limit", waitMs: 120_000 },
    });
    const off = Object.assign(
      new Error(
        "Google People API has not been used in project 1 before or it is disabled.",
      ),
      {
        status: 403,
        response: {
          status: 403,
          data: {
            error: {
              code: 403,
              status: "PERMISSION_DENIED",
              details: [{ reason: "SERVICE_DISABLED" }],
            },
          },
        },
      },
    );
    expect(classifyGoogleBookError(off)).toMatchObject({
      failure: { kind: "service_off" },
    });
    // a plain 403 that does not say it is a permission is not one
    const forbidden = Object.assign(new Error("Forbidden"), {
      status: 403,
      response: { status: 403, data: { error: { code: 403 } } },
    });
    expect(classifyGoogleBookError(forbidden)).toBe(forbidden);
    const denied = Object.assign(
      new Error("Request had insufficient authentication scopes."),
      {
        status: 403,
        response: {
          status: 403,
          data: { error: { code: 403, status: "PERMISSION_DENIED" } },
        },
      },
    );
    expect(classifyGoogleBookError(denied)).toMatchObject({
      failure: { kind: "denied" },
    });
  });

  it("the rest of a book ends when the person links again: the grant key follows the refresh token", () => {
    const make = (secret: string) =>
      googleBookSource({
        people: people(vi.fn()),
        grantedScope: "https://www.googleapis.com/auth/contacts.readonly",
        grantSecret: secret,
        otherEnabled: true,
      });
    expect(make("a").grantKey("saved")).toBe(make("a").grantKey("saved"));
    expect(make("a").grantKey("saved")).not.toBe(make("b").grantKey("saved"));
  });

  it("the book of other contacts comes back when its setting does", () => {
    const make = (otherEnabled: boolean) =>
      googleBookSource({
        people: people(vi.fn()),
        grantedScope:
          "https://www.googleapis.com/auth/contacts.readonly https://www.googleapis.com/auth/contacts.other.readonly",
        otherEnabled,
      });
    expect(make(true).grantKey("other")).not.toBe(
      make(false).grantKey("other"),
    );
    expect(make(true).grantKey("saved")).toBe(make(false).grantKey("saved"));
  });
});

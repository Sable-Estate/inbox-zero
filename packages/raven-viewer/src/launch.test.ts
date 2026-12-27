import { describe, expect, it } from "vitest";
import { launchFrom } from "./launch";

describe("launchFrom", () => {
  it("follows open_raven", () => {
    expect(
      launchFrom(
        {
          structuredContent: {
            place: "files",
            query: "lease",
            itemId: null,
            emailAccountId: "a1",
          },
        },
        undefined,
      ),
    ).toMatchObject({
      place: "files",
      query: "lease",
      itemId: null,
      accountId: "a1",
    });
  });

  it("shows mail for open_mail and the list tools, with the search words of the call", () => {
    expect(
      launchFrom({ structuredContent: {} }, undefined, "open_mail").place,
    ).toBe("emails");
    expect(
      launchFrom(
        { structuredContent: { threads: [] } },
        { arguments: { query: "invoice" } },
        "search_inbox",
      ),
    ).toMatchObject({ place: "emails", query: "invoice" });
    expect(
      launchFrom(
        { structuredContent: { items: [{}], nextMarker: "x" } },
        undefined,
        "list_drive_files",
      ).place,
    ).toBe("files");
    expect(
      launchFrom(
        { structuredContent: { sources: [], items: [] } },
        { arguments: { text: "plan" } },
        "search_everything",
      ),
    ).toMatchObject({ place: "emails", query: "plan" });
  });

  it("carries the folder, label, space and file of the call, so the card shows what the text answered", () => {
    expect(
      launchFrom(
        { structuredContent: { threads: [] } },
        { arguments: { folder: "sent", labelId: "L1", emailAccountId: "a2" } },
        "list_threads",
      ),
    ).toMatchObject({
      place: "emails",
      folder: "sent",
      labelId: "L1",
      accountId: "a2",
    });
    expect(
      launchFrom(
        { structuredContent: { items: [{}] } },
        { arguments: { spaceId: "s1", folderId: "d1" } },
        "list_drive_files",
      ),
    ).toMatchObject({ place: "files", spaceId: "s1", folderId: "d1" });
    expect(
      launchFrom(
        {
          structuredContent: {
            place: "files",
            itemId: "f9",
            emailAccountId: "a1",
          },
        },
        undefined,
      ),
    ).toMatchObject({ place: "files", itemId: "f9", accountId: "a1" });
  });

  it("falls back to the shape of the data, then to Today", () => {
    expect(
      launchFrom({ structuredContent: { files: [] } }, undefined).place,
    ).toBe("files");
    expect(launchFrom({}, undefined).place).toBe("today");
  });
});

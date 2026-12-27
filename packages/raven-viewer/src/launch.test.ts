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
    ).toEqual({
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

  it("falls back to the shape of the data, then to Today", () => {
    expect(
      launchFrom({ structuredContent: { files: [] } }, undefined).place,
    ).toBe("files");
    expect(launchFrom({}, undefined).place).toBe("today");
  });
});

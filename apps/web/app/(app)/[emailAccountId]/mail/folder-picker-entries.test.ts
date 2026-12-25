import { describe, expect, it } from "vitest";
import { getFolderPickerEntries } from "./folder-picker-entries";

const i18n = { _: (m: { message?: string }) => m.message ?? "" };
const base = {
  isGoogle: true,
  isOutlook: false,
  labels: [],
  folders: [],
  countsById: new Map(),
  i18n,
};

describe("getFolderPickerEntries", () => {
  it("nests a label with a slash under its parent, with the last part as its name", () => {
    const entries = getFolderPickerEntries({
      ...base,
      labels: [
        { id: "L1", name: "Clients" },
        { id: "L2", name: "Clients/Acme" },
      ],
    });
    const labels = entries.filter((e) => e.kind === "label");
    expect(labels.map((e) => [e.name, e.depth])).toEqual([
      ["Clients", 0],
      ["Acme", 1],
    ]);
    expect(labels[1].path).toBe("/mail?type=label&labelId=L2");
  });

  it("leaves out a hidden label, and a label shown only if unread with no unread mail", () => {
    const entries = getFolderPickerEntries({
      ...base,
      labels: [
        { id: "L1", name: "Shown" },
        { id: "L2", name: "Hidden", labelListVisibility: "labelHide" },
        {
          id: "L3",
          name: "IfUnread",
          labelListVisibility: "labelShowIfUnread",
        },
      ],
      countsById: new Map([
        [
          "L3",
          { id: "L3", name: "IfUnread", kind: "label", total: 4, unread: 0 },
        ],
      ]),
    });
    expect(
      entries.filter((e) => e.kind === "label").map((e) => e.name),
    ).toEqual(["Shown"]);
  });

  it("lists Gmail categories and no folders", () => {
    const entries = getFolderPickerEntries(base);
    expect(entries.filter((e) => e.kind === "category").length).toBeGreaterThan(
      0,
    );
    expect(entries.some((e) => e.kind === "folder")).toBe(false);
  });

  it("lists Outlook folders with their levels, skipping system folders, and their categories as labels", () => {
    const entries = getFolderPickerEntries({
      ...base,
      isGoogle: false,
      isOutlook: true,
      labels: [{ id: "C1", name: "Red/Team" }],
      folders: [
        {
          id: "f1",
          displayName: "Projects",
          childFolders: [{ id: "f2", displayName: "2026", childFolders: [] }],
        },
        {
          id: "sys",
          displayName: "Inbox",
          systemType: "inbox",
          childFolders: [],
        },
      ],
    });
    expect(
      entries
        .filter((e) => e.kind === "folder")
        .map((e) => [e.name, e.depth, e.path]),
    ).toEqual([
      ["Projects", 0, "/mail?type=folder&folderId=f1"],
      ["2026", 1, "/mail?type=folder&folderId=f2"],
    ]);
    expect(entries.find((e) => e.kind === "label")?.name).toBe("Red/Team");
  });
});

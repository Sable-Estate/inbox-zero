import { describe, expect, it } from "vitest";
import { getThreadParticipantRoles } from "./thread-participant-roles";

describe("getThreadParticipantRoles", () => {
  it("marks a person only ever in Cc as Cc only", () => {
    const rows = roles([
      message({
        from: "a@example.com",
        to: "b@example.com",
        cc: "c@example.com",
      }),
      message({
        from: "b@example.com",
        to: "a@example.com",
        cc: "C@example.com",
      }),
    ]);
    expect(rows.find((row) => row.address === "c@example.com")?.role).toBe(
      "cc",
    );
  });

  it("treats Cc on one message and To on another as To", () => {
    const rows = roles([
      message({
        from: "a@example.com",
        to: "b@example.com",
        cc: "c@example.com",
      }),
      message({ from: "a@example.com", to: "c@example.com" }),
    ]);
    expect(rows.find((row) => row.address === "c@example.com")?.role).toBe(
      "to",
    );
  });

  it("lets wrote beat To and Cc once seen in From on any message", () => {
    const rows = roles([
      message({
        from: "a@example.com",
        to: "b@example.com",
        cc: "c@example.com",
      }),
      message({ from: "C@Example.com", to: "a@example.com" }),
    ]);
    expect(rows.map((row) => [row.address, row.role])).toEqual([
      ["a@example.com", "wrote"],
      ["c@example.com", "wrote"],
      ["b@example.com", "to"],
    ]);
  });

  it("de-dupes case-insensitively and collects every name seen", () => {
    const rows = roles([
      message({ from: "Bah <bah@example.com>", to: "x@example.com" }),
      message({ from: "Bah Updated <BAH@example.com>", to: "x@example.com" }),
    ]);
    expect(
      rows.find((row) => row.address === "bah@example.com")?.names,
    ).toEqual(["Bah", "Bah Updated"]);
  });

  it("labels the account owner with the me label and flags them", () => {
    const rows = roles([
      message({ from: "Owner Name <OWNER@example.com>", to: "a@example.com" }),
    ]);
    const owner = rows.find((row) => row.address === "owner@example.com");
    expect(owner).toMatchObject({ names: ["me"], isMe: true });
  });

  it("ignores drafts and keeps rows without an address as unaddressable", () => {
    const rows = roles([
      message({ from: "a@example.com", to: "undisclosed-recipients:;" }),
      message({
        from: "draft@example.com",
        to: "d@example.com",
        labelIds: ["DRAFT"],
      }),
    ]);
    expect(rows.some((row) => row.address === "draft@example.com")).toBe(false);
    const hidden = rows.find((row) => row.address === "");
    expect(hidden).toMatchObject({
      role: "to",
      names: ["undisclosed-recipients:;"],
    });
  });
});

function roles(messages: ReturnType<typeof message>[]) {
  return getThreadParticipantRoles(messages, "owner@example.com", "me");
}

function message({
  from,
  to,
  cc,
  labelIds,
}: {
  from: string;
  to: string;
  cc?: string;
  labelIds?: string[];
}) {
  return { headers: { from, to, cc }, labelIds };
}

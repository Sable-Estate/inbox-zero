import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAdmin } from "@/utils/admin";

const { env } = vi.hoisted(() => ({
  env: { ADMINS: undefined as string[] | undefined },
}));

vi.mock("@/env", () => ({ env }));

describe("isAdmin", () => {
  beforeEach(() => {
    env.ADMINS = ["admin@example.com", " Another@Admin.com "];
  });

  it.each([
    "admin@example.com",
    "Admin@Example.COM",
    "  admin@example.com ",
    "another@admin.com",
  ])("accepts %j", (email) => {
    expect(isAdmin({ email })).toBe(true);
  });

  it.each([
    "user@example.com",
    "min@example.com",
    "admin@example.com.example.net",
    "admin@example.com, another@admin.com",
    "",
    " ",
    null,
    undefined,
  ])("rejects %j", (email) => {
    expect(isAdmin({ email })).toBe(false);
  });

  it.each([
    [undefined],
    [[]],
    [[""]],
    [[" "]],
  ])("has no administrators when ADMINS is %j", (admins) => {
    env.ADMINS = admins;
    for (const email of ["admin@example.com", "", " "]) {
      expect(isAdmin({ email })).toBe(false);
    }
  });
});

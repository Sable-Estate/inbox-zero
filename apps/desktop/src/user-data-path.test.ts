import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { keepLegacyUserDataFolder } from "./user-data-path";

function fakeApp() {
  return {
    getPath: vi.fn((name: string) => {
      if (name === "appData") return path.join("/home", "person", "appdata");
      throw new Error(`unexpected path ${name}`);
    }),
    setPath: vi.fn(),
  };
}

describe("keepLegacyUserDataFolder", () => {
  it("keeps the folder named Inbox Zero, so nobody loses their sign-in", () => {
    const app = fakeApp();
    keepLegacyUserDataFolder(app, ["electron", "."]);
    expect(app.setPath).toHaveBeenCalledWith(
      "userData",
      path.join("/home", "person", "appdata", "Inbox Zero"),
    );
  });

  it.each([
    ["--user-data-dir=/tmp/made-up"],
    ["--user-data-dir", "/tmp/made-up"],
  ])("leaves the folder alone when %s is given", (...argv) => {
    const app = fakeApp();
    keepLegacyUserDataFolder(app, ["electron", ".", ...argv]);
    expect(app.setPath).not.toHaveBeenCalled();
  });
});

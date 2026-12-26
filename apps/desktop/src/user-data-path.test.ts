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

  it("leaves the folder alone when --user-data-dir is given", () => {
    const app = fakeApp();
    keepLegacyUserDataFolder(app, [
      "electron",
      ".",
      "--user-data-dir=/tmp/made-up",
    ]);
    expect(app.setPath).not.toHaveBeenCalled();
  });
});

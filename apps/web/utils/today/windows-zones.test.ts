import { describe, expect, it } from "vitest";
import { toIanaZone } from "@/utils/today/windows-zones";

describe("toIanaZone", () => {
  it("knows zones Windows added later", () => {
    expect(toIanaZone("Jordan Standard Time")).toBe("Asia/Amman");
    expect(toIanaZone("Aleutian Standard Time")).toBe("America/Adak");
  });

  it("reads UTC with an offset in either direction", () => {
    expect(toIanaZone("UTC-05:00")).toBe("Etc/GMT+5");
    expect(toIanaZone("UTC+02:00")).toBe("Etc/GMT-2");
    expect(toIanaZone("UTC-11")).toBe("Etc/GMT+11");
    expect(toIanaZone("UTC+00:00")).toBe("UTC");
    expect(toIanaZone("UTC")).toBe("UTC");
  });

  it("takes a name Intl already knows as it is", () => {
    expect(toIanaZone("Europe/Paris")).toBe("Europe/Paris");
  });

  it("leaves an unknown name to the viewer's zone", () => {
    expect(toIanaZone("Nowhere Standard Time")).toBeUndefined();
    expect(toIanaZone("UTC+99:00")).toBeUndefined();
    expect(toIanaZone("")).toBeUndefined();
  });
});

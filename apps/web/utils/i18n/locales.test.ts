import { describe, expect, it } from "vitest";
import { localeFromAcceptLanguage } from "./locales";

describe("localeFromAcceptLanguage", () => {
  it.each([
    [null, "en"],
    ["", "en"],
    ["de-AT,de;q=0.9,en;q=0.8", "de"],
    ["pt-PT", "pt-BR"],
    ["pt-br", "pt-BR"],
    ["zh-TW", "en"],
    ["zh-Hans-CN", "zh-CN"],
    ["xx, fr;q=0.5, es;q=0.7", "es"],
    ["*", "en"],
  ])("%s gives %s", (header, expected) => {
    expect(localeFromAcceptLanguage(header)).toBe(expected);
  });
});

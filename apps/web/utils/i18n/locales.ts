export const LOCALES = [
  "en",
  "es",
  "fr",
  "de",
  "pt-BR",
  "it",
  "nl",
  "pl",
  "tr",
  "ja",
  "ko",
  "zh-CN",
] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export const LOCALE_COOKIE = "locale";

// Each language named in itself, so people can find their own in the picker.
export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
  "pt-BR": "Português (Brasil)",
  it: "Italiano",
  nl: "Nederlands",
  pl: "Polski",
  tr: "Türkçe",
  ja: "日本語",
  ko: "한국어",
  "zh-CN": "简体中文",
};

export function toLocale(value: string | null | undefined): Locale {
  return LOCALES.find((locale) => locale === value) ?? DEFAULT_LOCALE;
}

/**
 * The best supported language of an Accept-Language header, or English. A
 * region we have no catalog for falls back to its language ("pt-PT" to
 * "pt-BR"), except Traditional Chinese, which must not get Simplified.
 */
export function localeFromAcceptLanguage(header: string | null | undefined) {
  if (!header) return DEFAULT_LOCALE;
  const wanted = header
    .split(",")
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params
        .map((param) => param.trim().match(/^q=([0-9.]+)$/i)?.[1])
        .find(Boolean);
      return { tag: tag.trim().toLowerCase(), q: q ? Number(q) : 1, index };
    })
    .filter(({ tag, q }) => tag && tag !== "*" && q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);

  for (const { tag } of wanted) {
    const exact = LOCALES.find((locale) => locale.toLowerCase() === tag);
    if (exact) return exact;
    const [language, ...rest] = tag.split("-");
    if (language === "zh") {
      if (rest.length === 0 || rest.includes("hans")) return "zh-CN";
      continue;
    }
    const sameLanguage = LOCALES.find(
      (locale) => locale.toLowerCase().split("-")[0] === language,
    );
    if (sameLanguage) return sameLanguage;
  }
  return DEFAULT_LOCALE;
}

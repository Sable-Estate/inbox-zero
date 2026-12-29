export function senderName(from: string) {
  const named = from.match(/^\s*"?([^"<]*?)"?\s*<[^>]*>\s*$/);
  const name = named?.[1]?.trim();
  if (name) return name;
  return from.replace(/[<>]/g, "").trim();
}

export function addressOf(from: string) {
  const angle = from.match(/<([^>]+)>/);
  return (angle?.[1] ?? from).trim();
}

export function formatWhen(
  value: string | null | undefined,
  locale: string,
  timeZone?: string,
  now = new Date(),
) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const zone = timeZone ? { timeZone } : {};
  const sameDay =
    date.toLocaleDateString(locale, zone) ===
    now.toLocaleDateString(locale, zone);
  if (sameDay)
    return date.toLocaleTimeString(locale, {
      hour: "numeric",
      minute: "2-digit",
      ...zone,
    });
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    ...zone,
  });
}

export function formatDay(value: string, locale: string) {
  const date = new Date(value.length === 10 ? `${value}T12:00:00Z` : value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function formatSize(bytes: number | null | undefined) {
  if (bytes === null || bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function initialsOf(name: string) {
  const parts = name.split(/\s+/).filter(Boolean);
  const letters = (parts[0]?.[0] ?? "?") + (parts[1]?.[0] ?? "");
  return letters.toUpperCase();
}

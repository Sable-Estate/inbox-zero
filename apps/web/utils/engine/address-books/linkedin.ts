const FORM = /^https:\/\/www\.linkedin\.com\/in\/[a-z0-9%_.~-]{1,200}$/;
const HOST = /^(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com$/;

// The one form of a person's LinkedIn address that is stored and shown. Query,
// fragment and everything after the name go; anything else is left out.
export function normalizeLinkedinUrl(raw: string | null | undefined) {
  const text = (raw ?? "").trim();
  if (!text || text.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!HOST.test(url.hostname.toLowerCase())) return null;
  const [root, name] = url.pathname.split("/").filter(Boolean);
  if (root?.toLowerCase() !== "in" || !name) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return null;
  }
  const encoded = encodeURIComponent(decoded.toLowerCase())
    .replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toLowerCase()}`,
    )
    .toLowerCase();
  const result = `https://www.linkedin.com/in/${encoded}`;
  return FORM.test(result) ? result : null;
}

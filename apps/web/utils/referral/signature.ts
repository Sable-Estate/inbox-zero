import { BRAND_NAME, LEGACY_BRAND_NAME } from "@/utils/branding";

const REFERRAL_SIGNATURE_PREFIX = "Drafted by";

/** Names a signature can carry: ours, and the one drafts were written under. */
const SIGNATURE_PRODUCTS = [...new Set([BRAND_NAME, LEGACY_BRAND_NAME])];

const REFERRAL_SIGNATURE_PATTERN = createSignaturePatterns(
  REFERRAL_SIGNATURE_PREFIX,
  SIGNATURE_PRODUCTS,
);
const SENT_WITH_SIGNATURE_PATTERN = createSignaturePatterns(
  "Sent with",
  SIGNATURE_PRODUCTS,
);

export function stripBrandingSignatures(value: string) {
  return stripReferralSignature(value)
    .replace(getSignaturePattern(value, SENT_WITH_SIGNATURE_PATTERN), "")
    .trim();
}

export function renderReferralSignatureHtml(referralLink: string) {
  return `${REFERRAL_SIGNATURE_PREFIX} <a href="${referralLink}">${BRAND_NAME}</a>.`;
}

export function hasReferralSignature(value: string) {
  return (
    value.search(getSignaturePattern(value, REFERRAL_SIGNATURE_PATTERN)) !== -1
  );
}

export function stripReferralSignature(value: string) {
  return value
    .replace(getSignaturePattern(value, REFERRAL_SIGNATURE_PATTERN), "")
    .trim();
}

function getSignaturePattern(
  value: string,
  patterns: { text: RegExp; html: RegExp },
) {
  return /<\/?(?:html|body|div|p|br|span|a)(?:\s[^<>]*|\/?)>/i.test(value)
    ? patterns.html
    : patterns.text;
}

function createSignaturePatterns(prefix: string, products: string[]) {
  const names = products.map(escapeRegExp).join("|");
  const signature = `${escapeRegExp(prefix)}\\s+(?:<a\\b[^<>]*>)?(?:${names})(?:</a>)?(?:\\s*\\[https?://[^\\]\\s]+\\])?\\.?`;
  return {
    text: new RegExp(
      `(?<=^|[\\r\\n])[^\\S\\r\\n]*${signature}(?=[^\\S\\r\\n]*(?:$|[\\r\\n]))`,
      "gi",
    ),
    // Leading line breaks go with the footer, or the body keeps a blank line
    // where it was. Matching only from the first break in a run keeps long
    // runs without a footer linear.
    html: new RegExp(
      `(?:(?<!<br\\s*\\/?>\\s*)(?:<br\\s*\\/?>\\s*)+|(?<=^|[\\r\\n>])[^\\S\\r\\n]*)${signature}(?=[^\\S\\r\\n]*(?:$|[\\r\\n<]))`,
      "gi",
    ),
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

import { describe, expect, it } from "vitest";
import {
  hasReferralSignature,
  renderReferralSignatureHtml,
  stripReferralSignature,
  stripBrandingSignatures,
} from "@/utils/referral/signature";
import { BRAND_NAME, LEGACY_BRAND_NAME } from "@/utils/branding";

describe("referral signatures", () => {
  it("removes drafted branding without altering reply links or personal signatures", () => {
    const body = '<p>See <a href="https://example.com">the update</a>.</p>';
    const signature = "<p>Best,<br>Sender</p>";
    const html = `${body}${signature}<div>Drafted by <a href="https://example.com/?ref=test">Inbox Zero</a>.</div>`;

    expect(stripReferralSignature(html)).toBe(`${body}${signature}<div></div>`);
    expect(hasReferralSignature(html)).toBe(true);
    // Repeated detection must not depend on the global regex lastIndex.
    expect(hasReferralSignature(html)).toBe(true);
    expect(hasReferralSignature(stripReferralSignature(html))).toBe(false);
  });

  it("writes the footer with the product name as text", () => {
    expect(renderReferralSignatureHtml("https://example.com/?ref=test")).toBe(
      `Drafted by <a href="https://example.com/?ref=test">${BRAND_NAME}</a>.`,
    );
  });

  it.each([
    ["the current name", BRAND_NAME],
    ["the name a draft was written under", LEGACY_BRAND_NAME],
  ])("recognises a reply signed with %s", (_label, name) => {
    const text = `Thanks for the update.\n\nDrafted by ${name} [https://example.com/?ref=test].`;
    const html = `<div>Thanks for the update.<br><br>Drafted by <a href="https://example.com/?ref=test">${name}</a>.</div>`;

    expect(hasReferralSignature(text)).toBe(true);
    expect(stripReferralSignature(text)).toBe("Thanks for the update.");
    expect(hasReferralSignature(html)).toBe(true);
    expect(stripReferralSignature(html)).toBe(
      "<div>Thanks for the update.</div>",
    );
    expect(stripBrandingSignatures(`Thanks!\n\nSent with ${name}`)).toBe(
      "Thanks!",
    );
  });
});

describe("branding signatures", () => {
  it.each([
    "The report was sent with Inbox Zero sync enabled.",
    "Drafted by Inbox Zero is the footer text.",
    "Drafted byInbox Zero",
    "Sent withInbox Zero",
    "Example > Sent with Inbox Zero",
    "Contact <sender@example.com> Sent with Inbox Zero",
    "Sent with Inbox Zero < example",
    "<p>The report was sent with Inbox Zero sync enabled.</p>",
  ])("preserves branding phrases within authored text: %s", (body) => {
    expect(stripBrandingSignatures(body)).toBe(body);
  });

  it("removes both HTML footers from a draft body", () => {
    const body = "<p>Thanks for the update.</p>";
    expect(
      stripBrandingSignatures(
        `${body}<div>Drafted by <a href="https://example.com">Inbox Zero</a>.</div><div>Sent with <a href="https://example.com">Inbox Zero</a></div>`,
      ),
    ).toBe(`${body}<div></div><div></div>`);
  });

  it("removes the line breaks that separated a footer from the body", () => {
    expect(
      stripBrandingSignatures(
        '<div dir="ltr">Thanks for the update.<br><br>Drafted by <a href="https://example.com">Inbox Zero</a>.</div>',
      ),
    ).toBe('<div dir="ltr">Thanks for the update.</div>');
  });

  it("does not consume later content through malformed links", () => {
    const fragments = "Drafted by Inbox Zero [https:// ".repeat(10_000);
    const anchorFragments = "Sent with <a href=broken ".repeat(10_000);
    const lineBreaks = `<div>${"<br>".repeat(50_000)}</div>`;
    expect(stripBrandingSignatures(fragments)).toBe(fragments.trim());
    expect(stripBrandingSignatures(anchorFragments)).toBe(
      anchorFragments.trim(),
    );
    expect(stripBrandingSignatures(lineBreaks)).toBe(lineBreaks);
  });
});

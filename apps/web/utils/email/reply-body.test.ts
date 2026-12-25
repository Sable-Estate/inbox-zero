import {
  combineEmailHtml,
  prepareEmailDraft,
} from "@inboxzero/email-editor/core";
import { describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { buildDraftReplyBody } from "./reply-body";

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BRAND_NAME: "Raven Elite",
    NEXT_PUBLIC_DISABLE_REFERRAL_SIGNATURE: false,
  },
}));
vi.mock("@/utils/referral/referral-code", () => ({
  getOrCreateReferralCode: vi.fn(async () => ({ code: "ref-code" })),
}));
vi.mock("@/utils/referral/referral-link", () => ({
  generateReferralLink: vi.fn(() => "https://example.com/?ref=ref-code"),
}));

describe("buildDraftReplyBody", () => {
  it("separates a provider-normalized HTML signature when reopening a draft", async () => {
    const signature =
      '<table role="presentation" cellspacing="0"><tbody><tr><td style="line-height:18px">Example Person</td></tr><tr><td>Senior Consultant</td></tr></tbody></table>';
    prisma.emailAccount.findUnique.mockResolvedValue({
      allowHiddenAiDraftLinks: false,
      includeReferralSignature: false,
      signature,
    } as never);

    const generatedBody = await buildDraftReplyBody({
      text: "Thanks for the update.",
      emailAccountId: "account",
      userId: "user",
    });
    const normalizedBody = generatedBody
      .replace('style="line-height:18px"', 'style="line-height: 18px"')
      .replace(' data-smartmail="gmail_signature"', "");
    const reopenedDraft = prepareEmailDraft({
      html: normalizedBody,
      signatureHtml: signature,
    });

    expect(reopenedDraft.editableHtml.trim()).toBe("Thanks for the update.");
    expect(reopenedDraft.signatureHtml).toContain("<table");
    expect(
      combineEmailHtml(reopenedDraft).match(/Example Person/gu),
    ).toHaveLength(1);
  });

  it("appends the referral footer with the product name as text", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      allowHiddenAiDraftLinks: false,
      includeReferralSignature: true,
      signature: null,
    } as never);

    const body = await buildDraftReplyBody({
      text: "Thanks for the update.",
      emailAccountId: "account",
      userId: "user",
    });

    expect(body).toBe(
      'Thanks for the update.\n\nDrafted by <a href="https://example.com/?ref=ref-code">Raven Elite</a>.',
    );
  });
});

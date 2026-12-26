import { describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { buildDraftReplyBody } from "./reply-body";

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BRAND_NAME: "Inbox Zero",
    NEXT_PUBLIC_DISABLE_REFERRAL_SIGNATURE: true,
  },
}));

const SIGNATURE_PICTURE =
  '<img src="https://signature.example/logo.png" alt="Logo">';

describe("buildDraftReplyBody pictures", () => {
  it("shows a picture of the written text as its alt text and keeps the signature picture", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      allowHiddenAiDraftLinks: false,
      includeReferralSignature: false,
      signature: `<p>Example Person</p>${SIGNATURE_PICTURE}`,
    } as never);

    const body = await buildDraftReplyBody({
      text: 'Thanks ![chart](https://pictures.example/a.png) and <img src="https://pictures.example/b.png" alt="graph">.',
      emailAccountId: "account",
      userId: "user",
    });

    expect(body).toContain("Thanks chart and graph.");
    expect(body).not.toContain("pictures.example");
    expect(body).toContain(SIGNATURE_PICTURE);
  });
});

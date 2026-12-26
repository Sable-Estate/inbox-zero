import { describe, expect, it } from "vitest";
import { BRAND_NAME } from "@/utils/branding";
import { buildSignInOtpEmail } from "@/utils/auth/email-otp";

describe("sign-in code email", () => {
  const email = buildSignInOtpEmail("123456");

  it("names the product in the subject", () => {
    expect(email.subject).toBe(`Your ${BRAND_NAME} sign-in code`);
    expect(email.subject).not.toMatch(/inbox zero/i);
  });

  it("names the product in both bodies and carries the code", () => {
    for (const body of [email.html, email.text]) {
      expect(body).toContain(BRAND_NAME);
      expect(body).toContain("123456");
      expect(body).not.toMatch(/inbox zero/i);
      expect(body).not.toMatch(/getinboxzero/i);
    }
  });
});

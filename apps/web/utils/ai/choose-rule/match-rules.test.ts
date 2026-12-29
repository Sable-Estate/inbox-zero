import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  evaluateRuleConditions,
  filterConversationStatusRules,
  filterMultipleSystemRules,
  AI_LABELS_OFF_REASON,
  findMatchingRules,
  matchesStaticRule,
} from "./match-rules";
import {
  GroupItemType,
  LogicalOperator,
  SystemType,
} from "@/generated/prisma/enums";
import type { GroupItem, Prisma } from "@/generated/prisma/client";
import type {
  RuleWithActions,
  ParsedMessage,
  ParsedMessageHeaders,
} from "@/utils/types";
import type { EmailProvider } from "@/utils/email/types";
import prisma from "@/utils/__mocks__/prisma";
import { aiChooseRule } from "@/utils/ai/choose-rule/ai-choose-rule";
import { getEmailAccount, createTestLogger } from "@/__tests__/helpers";
import { ConditionType } from "@/utils/config";
import {
  getColdEmailRule,
  isColdEmailRuleEnabled,
} from "@/utils/cold-email/cold-email-rule";
import { isColdEmail } from "@/utils/cold-email/is-cold-email";
import { decisionModelChooseRule } from "@/utils/decision-model/choose-rule";
import { getDecisionModelConfig } from "@/utils/decision-model/decision-model";
import { checkSenderReplyHistory } from "@/utils/reply-tracker/check-sender-reply-history";
import { CONVERSATION_TRACKING_META_RULE_ID } from "@/utils/reply-tracker/conversation-status-config";
import { getClassificationFeedback } from "@/utils/rule/classification-feedback";

const logger = createTestLogger();

const provider = getProvider();

vi.mock("@/utils/prisma");
vi.mock("@/utils/ai/choose-rule/ai-choose-rule", () => ({
  aiChooseRule: vi.fn(),
}));
vi.mock("@/utils/reply-tracker/check-sender-reply-history", () => ({
  checkSenderReplyHistory: vi.fn(),
}));
vi.mock("@/utils/cold-email/cold-email-rule", () => ({
  getColdEmailRule: vi.fn(),
  isColdEmailRuleEnabled: vi.fn(),
}));
vi.mock("@/utils/cold-email/is-cold-email", () => ({
  isColdEmail: vi.fn(),
}));
vi.mock("@/utils/rule/classification-feedback", () => ({
  getClassificationFeedback: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/utils/decision-model/decision-model", () => ({
  getDecisionModelConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/utils/decision-model/choose-rule", () => ({
  decisionModelChooseRule: vi.fn(),
}));

describe("findMatchingRules - AI labels off", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDecisionModelConfig).mockResolvedValue(null);
    vi.mocked(getColdEmailRule).mockResolvedValue(null);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(false);
    vi.mocked(aiChooseRule).mockRejectedValue(new Error("model must not run"));
  });

  const aiRule = {
    ...getRule({
      id: "ai-rule",
      from: null,
      to: null,
      subject: null,
      body: null,
    }),
    instructions: "Archive promotional emails",
  };

  it("never asks a model (aiChooseRule throws) and gives the reason when nothing else matched", async () => {
    const result = await findMatchingRules({
      rules: [aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount({ aiLabelsEnabled: false }),
      provider,
      modelType: "default",
      logger,
    });

    expect(aiChooseRule).not.toHaveBeenCalled();
    expect(decisionModelChooseRule).not.toHaveBeenCalled();
    expect(getDecisionModelConfig).not.toHaveBeenCalled();
    expect(result.matches).toEqual([]);
    expect(result.reasoning).toBe(AI_LABELS_OFF_REASON);
  });

  it("still matches a rule by its fixed condition", async () => {
    const fixedRule = getRule({
      id: "fixed-rule",
      from: "news@example.com",
      to: null,
      subject: null,
      body: null,
    });

    const result = await findMatchingRules({
      rules: [fixedRule, aiRule],
      message: getMessage({
        headers: getHeaders({ from: "news@example.com" }),
      }),
      emailAccount: getEmailAccount({ aiLabelsEnabled: false }),
      provider,
      modelType: "default",
      logger,
    });

    expect(aiChooseRule).not.toHaveBeenCalled();
    expect(result.matches.map((match) => match.rule.id)).toEqual([
      fixedRule.id,
    ]);
  });
});

describe("matchesStaticRule", () => {
  it("should match wildcard pattern at start of email", () => {
    const rule = getStaticRule({ from: "*@gmail.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@gmail.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should not match when wildcard pattern doesn't match domain", () => {
    const rule = getStaticRule({ from: "*@gmail.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@yahoo.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("should handle multiple wildcards in pattern", () => {
    const rule = getStaticRule({ subject: "*important*" });
    const message = getMessage({
      headers: getHeaders({ subject: "This is important message" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should handle invalid regex patterns gracefully", () => {
    const rule = getStaticRule({ from: "[invalid(regex" });
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("should return false when no conditions are provided", () => {
    const rule = getStaticRule({});
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("should match body content with wildcard", () => {
    const rule = getStaticRule({ body: "*unsubscribe*" });
    const message = getMessage({
      headers: getHeaders(),
      textPlain: "Click here to unsubscribe from our newsletter",
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  describe("body conditions on HTML-only emails", () => {
    // Outlook returns most bodies as HTML only, and many senders send no
    // text/plain part, so textPlain is empty for these messages.
    const newsletterHtml = `<html><head><style>.footer { font-family: Arial; }</style></head>
      <body><table><tr><td>
        <p>Your weekly product digest is here.</p>
        <p class="footer">You are receiving this email because you signed up for product updates and news from our team, so you can manage your email preferences or <a href="https://example.com/u/123">unsubscribe</a> at any time.</p>
      </td></tr></table></body></html>`;

    it("matches the visible text of an HTML-only email", () => {
      const rule = getStaticRule({ body: "*unsubscribe*" });
      const message = getMessage({
        headers: getHeaders(),
        textPlain: "",
        textHtml: newsletterHtml,
      });

      expect(matchesStaticRule(rule, message, logger)).toBe(true);
    });

    it("matches a phrase inside a long paragraph", () => {
      const rule = getStaticRule({ body: "*manage your email preferences*" });
      const message = getMessage({
        headers: getHeaders(),
        textPlain: "",
        textHtml: newsletterHtml,
      });

      expect(matchesStaticRule(rule, message, logger)).toBe(true);
    });

    it("matches a heading in the case the reader sees it", () => {
      const rule = getStaticRule({ body: "*Your Order Has Shipped*" });
      const message = getMessage({
        headers: getHeaders(),
        textPlain: "",
        textHtml:
          "<h1>Your Order Has Shipped</h1><p>It should arrive on Friday.</p>",
      });

      expect(matchesStaticRule(rule, message, logger)).toBe(true);
    });

    it("does not match HTML markup or styles that the reader never sees", () => {
      const rule = getStaticRule({ body: "*font-family*" });
      const message = getMessage({
        headers: getHeaders(),
        textPlain: "",
        textHtml: newsletterHtml,
      });

      expect(matchesStaticRule(rule, message, logger)).toBe(false);
    });

    it("uses the text part when the email has one", () => {
      const rule = getStaticRule({ body: "*unsubscribe*" });
      const message = getMessage({
        headers: getHeaders(),
        textPlain: "Your weekly product digest is here.",
        textHtml: newsletterHtml,
      });

      expect(matchesStaticRule(rule, message, logger)).toBe(false);
    });
  });

  it("should match @domain.com", () => {
    const rule = getStaticRule({ from: "@domain.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@domain.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("does not match @domain.com against a different domain with the same suffix", () => {
    const rule = getStaticRule({ from: "@example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@myexample.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("does not match a full-address pattern against a spoofed suffix domain", () => {
    const rule = getStaticRule({ from: "boss@company.com" });
    const message = getMessage({
      headers: getHeaders({ from: "boss@company.com.evil.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("does not match a full-address pattern against a prefixed local part", () => {
    const rule = getStaticRule({ from: "boss@company.com" });
    const message = getMessage({
      headers: getHeaders({ from: "xboss@company.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("does not match a domain pattern against a spoofed suffix domain", () => {
    const rule = getStaticRule({ from: "@company.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@company.com.evil.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("does not match a wildcard-local pattern against a spoofed suffix domain", () => {
    const rule = getStaticRule({ from: "*@gmail.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@gmail.com.evil.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("does not match a bare-domain pattern against a lookalike domain", () => {
    const rule = getStaticRule({ from: "example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@myexample.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("still matches a bare-domain pattern against an address at that domain", () => {
    const rule = getStaticRule({ from: "example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("still matches a bare-domain pattern against a subdomain of that domain", () => {
    const rule = getStaticRule({ from: "example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@mail.example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("treats the @domain form as an exact domain (no subdomain match)", () => {
    const rule = getStaticRule({ from: "@example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@mail.example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("matches from against the sender address, not the display name", () => {
    const rule = getStaticRule({ from: "@trusted.com" });
    const message = getMessage({
      headers: getHeaders({
        from: '"Trusted trusted@trusted.com" <attacker@evil.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("matches from display names when the pattern is name-only", () => {
    const rule = getStaticRule({ from: "Elie Steinbock" });
    const message = getMessage({
      headers: getHeaders({
        from: "Elie Steinbock <ele@gmail.com>",
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("matches wildcard from display names when the pattern is name-like", () => {
    const rule = getStaticRule({ from: "Team *" });
    const message = getMessage({
      headers: getHeaders({
        from: "Team Billing <billing@example.com>",
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("matches from domains regardless of casing or leading @", () => {
    const message = getMessage({
      headers: getHeaders({ from: "User@Example.com" }),
    });

    expect(
      matchesStaticRule(
        getStaticRule({ from: "@EXAMPLE.COM" }),
        message,
        logger,
      ),
    ).toBe(true);
    expect(
      matchesStaticRule(
        getStaticRule({ from: "EXAMPLE.COM" }),
        message,
        logger,
      ),
    ).toBe(true);
  });

  it("matches to against extracted recipient addresses across multiple recipients", () => {
    const rule = getStaticRule({ to: "team@company.com" });
    const message = getMessage({
      headers: getHeaders({
        to: '"VIP vip@vip.com" <actual@company.com>, Team <team@company.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("does not match to against email-like text in a display name", () => {
    const rule = getStaticRule({ to: "@vip.com" });
    const message = getMessage({
      headers: getHeaders({
        to: '"VIP vip@vip.com" <actual@company.com>, Team <team@company.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("matches to display names when the pattern is name-only", () => {
    const rule = getStaticRule({ to: "Elie Steinbock" });
    const message = getMessage({
      headers: getHeaders({
        to: '"Elie Steinbock" <ele@gmail.com>, Team <team@company.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("matches wildcard to display names when the pattern is name-like", () => {
    const rule = getStaticRule({ to: "Team *" });
    const message = getMessage({
      headers: getHeaders({
        to: '"Elie Steinbock" <ele@gmail.com>, Team Billing <team@company.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("matches to addresses regardless of casing", () => {
    const rule = getStaticRule({ to: "TEAM@COMPANY.COM" });
    const message = getMessage({
      headers: getHeaders({
        to: '"VIP vip@vip.com" <actual@company.com>, Team <team@company.com>',
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match Creator Message subject pattern", () => {
    const rule = getStaticRule({ subject: "[Creator Message]*" });
    const message = getMessage({
      headers: getHeaders({
        subject: "[Creator Message] Contact - new submission",
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match exact Creator Message subject", () => {
    const rule = getStaticRule({
      subject: "[Creator Message] Contact - new submission",
    });
    const message = getMessage({
      headers: getHeaders({
        subject: "[Creator Message] Contact - new submission",
      }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match parentheses in subject", () => {
    const rule = getStaticRule({ subject: "Invoice (PDF)" });
    const message = getMessage({
      headers: getHeaders({ subject: "Invoice (PDF)" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match plus sign in email address", () => {
    const rule = getStaticRule({ from: "user+tag@gmail.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user+tag@gmail.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match dots in subject", () => {
    const rule = getStaticRule({ subject: "Order #123.456" });
    const message = getMessage({
      headers: getHeaders({ subject: "Order #123.456" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match dollar signs in subject", () => {
    const rule = getStaticRule({ subject: "Payment $100" });
    const message = getMessage({
      headers: getHeaders({ subject: "Payment $100" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match curly braces in subject", () => {
    const rule = getStaticRule({ subject: "Template {name}" });
    const message = getMessage({
      headers: getHeaders({ subject: "Template {name}" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match pipe symbol in subject", () => {
    const rule = getStaticRule({ subject: "Alert | System" });
    const message = getMessage({
      headers: getHeaders({ subject: "Alert | System" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match question mark in subject", () => {
    const rule = getStaticRule({ subject: "Are you ready?" });
    const message = getMessage({
      headers: getHeaders({ subject: "Are you ready?" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match caret symbol in subject", () => {
    const rule = getStaticRule({ subject: "Version ^1.0" });
    const message = getMessage({
      headers: getHeaders({ subject: "Version ^1.0" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match wildcards with special characters", () => {
    const rule = getStaticRule({ subject: "*[Important]*" });
    const message = getMessage({
      headers: getHeaders({ subject: "URGENT [Important] Notice" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match common notification patterns", () => {
    const rule = getStaticRule({ from: "*notification*@*" });
    const message = getMessage({
      headers: getHeaders({ from: "noreply-notification@company.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match receipt patterns", () => {
    const rule = getStaticRule({ subject: "*receipt*" });
    const message = getMessage({
      headers: getHeaders({ subject: "Your receipt from store" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should be case sensitive", () => {
    const rule = getStaticRule({ subject: "URGENT" });
    const message = getMessage({
      headers: getHeaders({ subject: "urgent" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("should handle empty header values gracefully", () => {
    const rule = getStaticRule({ from: "test@example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(false);
  });

  it("should match backslash characters", () => {
    const rule = getStaticRule({ subject: "Path: C:\\Users\\Name" });
    const message = getMessage({
      headers: getHeaders({ subject: "Path: C:\\Users\\Name" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should match multiple domains separated by pipe characters", () => {
    const rule = getStaticRule({
      from: "@company-a.com|@company-b.org|@startup-x.io|@agency-y.net|@brand-z.co",
    });

    // Should match first domain
    const message1 = getMessage({
      headers: getHeaders({ from: "user@company-a.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match middle domain
    const message2 = getMessage({
      headers: getHeaders({ from: "contact@startup-x.io" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match last domain
    const message3 = getMessage({
      headers: getHeaders({ from: "info@brand-z.co" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match domain not in list
    const message4 = getMessage({
      headers: getHeaders({ from: "test@other-company.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should treat pipes as OR operator in 'to' field", () => {
    const rule = getStaticRule({
      to: "support@company.com|help@company.com|contact@company.com",
    });

    // Should match first email
    const message1 = getMessage({
      headers: getHeaders({ to: "support@company.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match second email
    const message2 = getMessage({
      headers: getHeaders({ to: "help@company.com" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match third email
    const message3 = getMessage({
      headers: getHeaders({ to: "contact@company.com" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match other email
    const message4 = getMessage({
      headers: getHeaders({ to: "sales@company.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should combine wildcards with pipe OR logic in from field", () => {
    const rule = getStaticRule({
      from: "*@newsletter.com|*@marketing.org|notifications@*",
    });

    // Should match wildcard + first domain
    const message1 = getMessage({
      headers: getHeaders({ from: "weekly@newsletter.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match wildcard + second domain
    const message2 = getMessage({
      headers: getHeaders({ from: "campaign@marketing.org" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match third pattern with wildcard
    const message3 = getMessage({
      headers: getHeaders({ from: "notifications@example.com" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match pattern not in list
    const message4 = getMessage({
      headers: getHeaders({ from: "test@other.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should treat pipes as literal characters in subject field", () => {
    const rule = getStaticRule({
      subject: "Status: Active | Pending | Completed",
    });
    const message = getMessage({
      headers: getHeaders({ subject: "Status: Active | Pending | Completed" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);

    // Should not match partial pipe patterns
    const message2 = getMessage({
      headers: getHeaders({ subject: "Status: Active" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(false);
  });

  it("should treat pipes as literal characters in body field", () => {
    const rule = getStaticRule({
      body: "choose option A | B | C from the menu",
    });
    const message = getMessage({
      headers: getHeaders(),
      textPlain: "Please choose option A | B | C from the menu to continue",
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);

    // Should not match partial pipe patterns
    const message2 = getMessage({
      headers: getHeaders(),
      textPlain: "Please choose option A to continue",
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(false);
  });

  it("should not treat a pipe in subject or body as an OR between words", () => {
    const subjectRule = getStaticRule({ subject: "Alert | System" });
    const bodyRule = getStaticRule({ body: "Alert | System" });

    const unrelated = getMessage({
      headers: getHeaders({ subject: "Monthly System update" }),
      textPlain: "Alert from your bank",
    });
    expect(matchesStaticRule(subjectRule, unrelated, logger)).toBe(false);
    expect(matchesStaticRule(bodyRule, unrelated, logger)).toBe(false);

    const pipeOnlyRule = getStaticRule({ subject: "|" });
    expect(matchesStaticRule(pipeOnlyRule, unrelated, logger)).toBe(false);
  });

  it("should handle empty patterns between pipes gracefully", () => {
    const rule = getStaticRule({ from: "@domain1.com||@domain2.com" });

    // Should still match valid domains
    const message1 = getMessage({
      headers: getHeaders({ from: "test@domain1.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    const message2 = getMessage({
      headers: getHeaders({ from: "test@domain2.com" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);
  });

  it("should handle single pattern without pipes in from field", () => {
    const rule = getStaticRule({ from: "@single-domain.com" });
    const message = getMessage({
      headers: getHeaders({ from: "user@single-domain.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
  });

  it("should handle pipes at beginning and end of from pattern", () => {
    const rule = getStaticRule({ from: "|@domain1.com|@domain2.com|" });

    // Should still match valid domains despite leading/trailing pipes
    const message1 = getMessage({
      headers: getHeaders({ from: "test@domain1.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    const message2 = getMessage({
      headers: getHeaders({ from: "test@domain2.com" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);
  });

  it("should handle mixed conditions with pipes in from and literal pipes in subject", () => {
    const rule = getStaticRule({
      from: "@company1.com|@company2.com",
      subject: "Alert | System Status",
    });

    // Should match when both conditions are met
    const message1 = getMessage({
      headers: getHeaders({
        from: "admin@company1.com",
        subject: "Alert | System Status",
      }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match with second domain
    const message2 = getMessage({
      headers: getHeaders({
        from: "admin@company2.com",
        subject: "Alert | System Status",
      }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should not match with wrong domain
    const message3 = getMessage({
      headers: getHeaders({
        from: "admin@company3.com",
        subject: "Alert | System Status",
      }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(false);

    // Should not match with partial subject
    const message4 = getMessage({
      headers: getHeaders({
        from: "admin@company1.com",
        subject: "Alert",
      }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should handle complex email patterns with pipes", () => {
    const rule = getStaticRule({
      from: "noreply@*|*-notifications@company.com|alerts+*@service.io",
    });

    // Should match first pattern with wildcard
    const message1 = getMessage({
      headers: getHeaders({ from: "noreply@newsletter.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match second pattern
    const message2 = getMessage({
      headers: getHeaders({ from: "system-notifications@company.com" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match third pattern with plus and wildcard
    const message3 = getMessage({
      headers: getHeaders({ from: "alerts+billing@service.io" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match unrelated pattern
    const message4 = getMessage({
      headers: getHeaders({ from: "user@other.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should support comma as separator in from field", () => {
    const rule = getStaticRule({
      from: "@company-a.com, @company-b.org, @startup-x.io",
    });

    // Should match first domain
    const message1 = getMessage({
      headers: getHeaders({ from: "user@company-a.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match second domain
    const message2 = getMessage({
      headers: getHeaders({ from: "contact@company-b.org" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match third domain
    const message3 = getMessage({
      headers: getHeaders({ from: "info@startup-x.io" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match unlisted domain
    const message4 = getMessage({
      headers: getHeaders({ from: "test@other.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should support comma as separator in to field", () => {
    const rule = getStaticRule({
      to: "support@company.com, help@company.com, contact@company.com",
    });

    // Should match each email
    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ to: "support@company.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ to: "help@company.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ to: "contact@company.com" }),
        }),
        logger,
      ),
    ).toBe(true);
  });

  it("should support OR as separator (case insensitive)", () => {
    const rule = getStaticRule({
      from: "@company1.com OR @company2.com or @company3.com",
    });

    // Should match first domain
    const message1 = getMessage({
      headers: getHeaders({ from: "admin@company1.com" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should match second domain
    const message2 = getMessage({
      headers: getHeaders({ from: "admin@company2.com" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(true);

    // Should match third domain
    const message3 = getMessage({
      headers: getHeaders({ from: "admin@company3.com" }),
    });
    expect(matchesStaticRule(rule, message3, logger)).toBe(true);

    // Should not match unlisted domain
    const message4 = getMessage({
      headers: getHeaders({ from: "admin@company4.com" }),
    });
    expect(matchesStaticRule(rule, message4, logger)).toBe(false);
  });

  it("should support mixed separators (pipe, comma, OR)", () => {
    const rule = getStaticRule({
      from: "@company1.com | @company2.com, @company3.com OR @company4.com",
    });

    // Should match all domains regardless of separator used
    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company1.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company2.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company3.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company4.com" }),
        }),
        logger,
      ),
    ).toBe(true);
  });

  it("should handle OR with various spacing", () => {
    const rule = getStaticRule({
      from: "@company1.com  OR  @company2.com OR@company3.com",
    });

    // Should match despite irregular spacing
    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company1.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company2.com" }),
        }),
        logger,
      ),
    ).toBe(true);
  });

  it("should combine wildcards with comma separator", () => {
    const rule = getStaticRule({
      from: "*@newsletter.com, *@marketing.org, notifications@*",
    });

    // Should match wildcard patterns
    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "weekly@newsletter.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "campaign@marketing.org" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "notifications@example.com" }),
        }),
        logger,
      ),
    ).toBe(true);
  });

  it("should trim whitespace from patterns with comma separator", () => {
    const rule = getStaticRule({
      from: "  @company1.com  ,   @company2.com  ,  @company3.com  ",
    });

    // Should match despite extra whitespace
    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company1.com" }),
        }),
        logger,
      ),
    ).toBe(true);

    expect(
      matchesStaticRule(
        rule,
        getMessage({
          headers: getHeaders({ from: "user@company2.com" }),
        }),
        logger,
      ),
    ).toBe(true);
  });

  it("should not treat comma as separator in subject field", () => {
    const rule = getStaticRule({
      subject: "Option A, Option B, Option C",
    });

    // Should require exact match including commas
    const message1 = getMessage({
      headers: getHeaders({ subject: "Option A, Option B, Option C" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should not match partial
    const message2 = getMessage({
      headers: getHeaders({ subject: "Option A" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(false);
  });

  it("should not treat OR as separator in subject field", () => {
    const rule = getStaticRule({
      subject: "Status: Active OR Pending",
    });

    // Should require exact match including OR
    const message1 = getMessage({
      headers: getHeaders({ subject: "Status: Active OR Pending" }),
    });
    expect(matchesStaticRule(rule, message1, logger)).toBe(true);

    // Should not match partial
    const message2 = getMessage({
      headers: getHeaders({ subject: "Status: Active" }),
    });
    expect(matchesStaticRule(rule, message2, logger)).toBe(false);
  });
});

describe("findMatchingRule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("matches a static rule", async () => {
    const rule = getRule({ from: "test@example.com" });
    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();
    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0].rule.id).toBe(rule.id);
    expect(result.matches[0].matchReasons).toEqual([
      { type: ConditionType.STATIC },
    ]);
  });

  it("matches a static domain", async () => {
    const rule = getRule({ from: "@example.com" });
    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0].rule.id).toBe(rule.id);
    expect(result.matches[0].matchReasons).toEqual([
      { type: ConditionType.STATIC },
    ]);
  });

  it("doens't match wrong static domain", async () => {
    const rule = getRule({ from: "@example2.com" });
    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches).toHaveLength(0);
    expect(result.reasoning).toBe("");
  });

  it("matches a group rule", async () => {
    const rule = getRule({ groupId: "group1" });

    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group1",
        items: [
          getGroupItem({ type: GroupItemType.FROM, value: "test@example.com" }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.reasoning).toBe(
      `Matched learned pattern: "FROM: test@example.com"`,
    );
  });

  it("should NOT match when group doesn't match and no other conditions", async () => {
    const rule = getRule({
      groupId: "correctGroup", // Rule specifically looks for correctGroup
    });

    // Set up groups - message doesn't match the rule's group
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "wrongGroup",
        items: [
          getGroupItem({
            groupId: "wrongGroup",
            type: GroupItemType.FROM,
            value: "test@example.com",
          }),
        ],
      }),
      getGroup({
        id: "correctGroup",
        items: [
          getGroupItem({
            groupId: "correctGroup",
            type: GroupItemType.FROM,
            value: "wrong@example.com",
          }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }), // Doesn't match correctGroup
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Group didn't match and no other conditions, so rule should NOT match
    expect(result.matches).toHaveLength(0);
  });

  it("should match only when item is in the correct group", async () => {
    const rule = getRule({ groupId: "correctGroup" });

    // Set up two groups with similar items
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "correctGroup",
        items: [
          getGroupItem({
            groupId: "correctGroup",
            type: GroupItemType.FROM,
            value: "test@example.com",
          }),
        ],
        rule,
      }),
      getGroup({
        id: "otherGroup",
        items: [
          getGroupItem({
            groupId: "otherGroup",
            type: GroupItemType.FROM,
            value: "test@example.com", // Same value, different group
          }),
        ],
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.reasoning).toContain("test@example.com");
  });

  it("should handle multiple rules with different group conditions correctly", async () => {
    const rule1 = getRule({ id: "rule1", groupId: "group1" });
    const rule2 = getRule({ id: "rule2", groupId: "group2" });

    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group1",
        items: [
          getGroupItem({
            groupId: "group1",
            type: GroupItemType.FROM,
            value: "test@example.com",
          }),
        ],
        rule: rule1,
      }),
      getGroup({
        id: "group2",
        items: [
          getGroupItem({
            groupId: "group2",
            type: GroupItemType.FROM,
            value: "test@example.com",
          }),
        ],
        rule: rule2,
      }),
    ]);

    const rules = [rule1, rule2];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Should match the first rule only
    expect(result.matches[0]?.rule.id).toBe("rule1");
    expect(result.reasoning).toContain("test@example.com");
  });

  it("should only match rules whose group actually contains the pattern (bug regression test)", async () => {
    // Regression: Ensure rules only match when their specific group pattern matches,
    // not when other unrelated groups have matching patterns
    const ruleA = getRule({
      id: "rule-a",
      name: "Label Acme Emails",
      groupId: "group-a",
    });
    const ruleB = getRule({
      id: "rule-b",
      name: "Label Beta Emails",
      groupId: "group-b",
    });
    const ruleC = getRule({
      id: "rule-c",
      name: "Label Charlie Emails",
      groupId: "group-c",
    });
    const ruleD = getRule({
      id: "rule-d",
      name: "Label Delta Emails",
      groupId: "group-d",
    });

    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group-a",
        name: "Label Acme Emails",
        items: [
          getGroupItem({
            groupId: "group-a",
            type: GroupItemType.FROM,
            value: "alerts@acme.com",
          }),
        ],
        rule: ruleA,
      }),
      getGroup({
        id: "group-b",
        name: "Label Beta Emails",
        items: [
          getGroupItem({
            groupId: "group-b",
            type: GroupItemType.FROM,
            value: "notifications@beta.com",
          }),
        ],
        rule: ruleB,
      }),
      getGroup({
        id: "group-c",
        name: "Label Charlie Emails",
        items: [
          getGroupItem({
            groupId: "group-c",
            type: GroupItemType.FROM,
            value: "support@charlie.com",
          }),
        ],
        rule: ruleC,
      }),
      getGroup({
        id: "group-d",
        name: "Label Delta Emails",
        items: [
          getGroupItem({
            groupId: "group-d",
            type: GroupItemType.FROM,
            value: "info@delta.com",
          }),
        ],
        rule: ruleD,
      }),
    ]);

    const rules = [ruleA, ruleB, ruleC, ruleD];
    const message = getMessage({
      headers: getHeaders({ from: "alerts@acme.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.rule.id).toBe("rule-a");
    expect(result.matches[0]?.rule.name).toBe("Label Acme Emails");
    expect(result.reasoning).toContain("alerts@acme.com");

    const matchedRuleIds = result.matches.map((m) => m.rule.id);
    expect(matchedRuleIds).not.toContain("rule-b");
    expect(matchedRuleIds).not.toContain("rule-c");
    expect(matchedRuleIds).not.toContain("rule-d");
  });

  it("should exclude a rule when an exclusion pattern matches", async () => {
    const rule = getRule({
      id: "rule-with-exclusion",
      groupId: "group-with-exclusion",
    });

    // Set up a group with an exclusion pattern
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group-with-exclusion",
        items: [
          getGroupItem({
            groupId: "group-with-exclusion",
            type: GroupItemType.FROM,
            value: "test@example.com",
            exclude: true, // This is an exclusion pattern
          }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }), // This matches the exclusion pattern
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // The rule should be excluded (not matched)
    expect(result.matches).toHaveLength(0);
    expect(result.reasoning).toBe("");
  });

  it("should match via static condition when group rule doesn't match pattern (OR operator)", async () => {
    const rule = getRule({
      id: "group-with-fallback",
      groupId: "test-group",
      from: "fallback@example.com", // Static condition
      conditionalOperator: LogicalOperator.OR,
    });

    // Group has different pattern
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "test-group",
        items: [
          getGroupItem({
            type: GroupItemType.FROM,
            value: "group@example.com",
          }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "fallback@example.com" }), // Matches static, not group
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.matches[0]?.matchReasons).toEqual([
      { type: ConditionType.STATIC },
    ]);
  });

  it("should match via static when group rule has group miss and static hit (AND operator)", async () => {
    const rule = getRule({
      id: "group-with-and",
      groupId: "test-group",
      from: "test@example.com", // Static condition
      conditionalOperator: LogicalOperator.AND, // Only applies to AI/Static, not groups
    });

    // Group has different pattern
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "test-group",
        items: [
          getGroupItem({
            type: GroupItemType.FROM,
            value: "group@example.com",
          }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }), // Matches static, not group
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Groups are independent of AND/OR operator - static match should work
    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.matches[0]?.matchReasons).toEqual([
      { type: ConditionType.STATIC },
    ]);
  });

  it("should match when group rule with AND operator has both group and static match", async () => {
    const rule = getRule({
      id: "group-with-and-both",
      groupId: "test-group",
      subject: "Important", // Additional static condition
      conditionalOperator: LogicalOperator.AND,
    });

    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "test-group",
        items: [
          getGroupItem({ type: GroupItemType.FROM, value: "test@example.com" }),
        ],
        rule,
      }),
    ]);

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({
        from: "test@example.com", // Matches group
        subject: "Important update", // Matches static
      }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Should match via learned pattern and short-circuit (not check static)
    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.matches[0]?.matchReasons).toEqual([
      {
        type: ConditionType.LEARNED_PATTERN,
        groupItem: expect.objectContaining({
          type: GroupItemType.FROM,
          value: "test@example.com",
        }),
        group: expect.objectContaining({ id: "test-group" }),
      },
    ]);
  });

  it("should match learned pattern when email has display name format", async () => {
    const rule = getRule({
      id: "rule-with-display-name",
      groupId: "group-with-display-name",
      instructions:
        "This is an AI instruction; should not be used if group matches.",
      conditionalOperator: LogicalOperator.OR,
    });

    // Set up a group with a learned pattern for just the email address
    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group-with-display-name",
        items: [
          getGroupItem({
            groupId: "group-with-display-name",
            type: GroupItemType.FROM,
            value: "central@example.com",
          }),
        ],
        rule,
      }),
    ]);
    (aiChooseRule as ReturnType<typeof vi.fn>).mockClear();

    const rules = [rule];
    const message = getMessage({
      headers: getHeaders({
        from: "Central Channel <central@example.com>",
        subject: "A benign subject",
      }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Should match despite the display name format, due to the group rule
    expect(result.matches[0]?.rule.id).toBe(rule.id);
    expect(result.reasoning).toBe(
      `Matched learned pattern: "FROM: central@example.com"`,
    );
    expect(aiChooseRule).not.toHaveBeenCalled();
  });
});

describe("filterConversationStatusRules", () => {
  it("should filter out no-reply emails from TO_REPLY rules", async () => {
    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };
    const otherRule = {
      ...getRule({
        systemType: SystemType.NEWSLETTER,
      }),
      instructions: "Handle newsletter",
    };

    const potentialMatches = [toReplyRule, otherRule];

    const message = getMessage({
      headers: getHeaders({ from: "noreply@company.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    expect(result).toHaveLength(1);
    expect(result).toContain(otherRule);
  });

  it("should return all rules when no TO_REPLY rule exists", async () => {
    const newsletterRule = {
      ...getRule({
        systemType: SystemType.NEWSLETTER,
      }),
      instructions: "Handle newsletter",
    };
    const receiptRule = {
      ...getRule({
        systemType: SystemType.RECEIPT,
      }),
      instructions: "Handle receipts",
    };

    const potentialMatches = [newsletterRule, receiptRule];

    const message = getMessage({
      headers: getHeaders({ from: "user@example.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should return all rules when no TO_REPLY rule exists
    expect(result).toHaveLength(2);
    expect(result).toContain(newsletterRule);
    expect(result).toContain(receiptRule);
  });

  it("should filter out TO_REPLY rule when sender has high received count and no replies", async () => {
    vi.mocked(checkSenderReplyHistory).mockResolvedValueOnce({
      hasReplied: false,
      receivedCount: 15,
    });

    const toReplyRule = {
      ...getRule({
        id: "to-reply-rule",
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };
    const otherRule = {
      ...getRule({
        systemType: SystemType.NEWSLETTER,
      }),
      instructions: "Handle newsletter",
    };

    const potentialMatches = [toReplyRule, otherRule];

    const message = getMessage({
      headers: getHeaders({ from: "sender@example.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should filter out TO_REPLY rule
    expect(result).toHaveLength(1);
    expect(result).not.toContain(toReplyRule);
    expect(result).toContain(otherRule);
    expect(checkSenderReplyHistory).toHaveBeenCalledWith(
      provider,
      "sender@example.com",
      10,
    );
  });

  it("should keep TO_REPLY rule when sender has prior replies", async () => {
    vi.mocked(checkSenderReplyHistory).mockResolvedValueOnce({
      hasReplied: true,
      receivedCount: 20,
    });

    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };
    const otherRule = {
      ...getRule({
        systemType: SystemType.NEWSLETTER,
      }),
      instructions: "Handle newsletter",
    };

    const potentialMatches = [toReplyRule, otherRule];

    const message = getMessage({
      headers: getHeaders({ from: "friend@example.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should keep TO_REPLY rule because sender has replied before
    expect(result).toHaveLength(2);
    expect(result).toContain(toReplyRule);
    expect(result).toContain(otherRule);
  });

  it("should keep TO_REPLY rule when received count is below threshold", async () => {
    vi.mocked(checkSenderReplyHistory).mockResolvedValueOnce({
      hasReplied: false,
      receivedCount: 5,
    });

    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };

    const potentialMatches = [toReplyRule];

    const message = getMessage({
      headers: getHeaders({ from: "newcontact@example.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should keep TO_REPLY rule because received count is low
    expect(result).toHaveLength(1);
    expect(result).toContain(toReplyRule);
  });

  it("should handle multiple no-reply prefix variations", async () => {
    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };

    const noReplyVariations = [
      "no-reply@company.com",
      "notifications@service.com",
      "info@business.org",
      "newsletter@news.com",
      "updates@app.io",
      "account@bank.com",
    ];

    for (const email of noReplyVariations) {
      const message = getMessage({
        headers: getHeaders({ from: email }),
      });

      const result = await filterConversationStatusRules(
        [toReplyRule],
        message,
        provider,
        logger,
      );

      // All no-reply variations should return the rule (not filtered)
      expect(result).toHaveLength(0);
    }
  });

  it("should filter no-reply senders whatever their letter case", async () => {
    vi.mocked(checkSenderReplyHistory).mockClear();

    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };

    const senders = [
      "NoReply@Company.com",
      "GitHub <Notifications@github.com>",
      "NEWSLETTER@news.com",
    ];

    for (const from of senders) {
      const message = getMessage({
        headers: getHeaders({ from }),
      });

      const result = await filterConversationStatusRules(
        [toReplyRule],
        message,
        provider,
        logger,
      );

      expect(result).toHaveLength(0);
    }

    expect(checkSenderReplyHistory).not.toHaveBeenCalled();
  });

  it("should handle errors from checkSenderReplyHistory gracefully", async () => {
    vi.mocked(checkSenderReplyHistory).mockRejectedValueOnce(
      new Error("API error"),
    );

    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };

    const potentialMatches = [toReplyRule];

    const message = getMessage({
      headers: getHeaders({ from: "user@example.com" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should return all rules when error occurs
    expect(result).toHaveLength(1);
    expect(result).toContain(toReplyRule);
  });

  it("should return all rules when message has no from header", async () => {
    const toReplyRule = {
      ...getRule({
        systemType: SystemType.TO_REPLY,
      }),
      instructions: "Reply to important emails",
    };

    const potentialMatches = [toReplyRule];

    const message = getMessage({
      headers: getHeaders({ from: "" }),
    });

    const result = await filterConversationStatusRules(
      potentialMatches,
      message,
      provider,
      logger,
    );

    // Should return all rules when no sender email
    expect(result).toHaveLength(1);
    expect(result).toContain(toReplyRule);
  });
});

function getProvider({ isThread = false }: { isThread?: boolean } = {}) {
  return {
    isReplyInThread: vi.fn().mockReturnValue(isThread),
  } as unknown as EmailProvider;
}

function getRuleSelectionCandidate(name: string, systemType: string | null) {
  return {
    name,
    instructions: "",
    systemType,
  };
}

function getRule(overrides: Partial<RuleWithActions> = {}): RuleWithActions {
  const {
    id = "r123",
    createdAt = new Date(),
    updatedAt = new Date(),
    name = "Rule Name",
    enabled = true,
    automate = true,
    runOnThreads = true,
    emailAccountId = "emailAccountId",
    conditionalOperator = LogicalOperator.AND,
    instructions = null,
    groupId = null,
    from = null,
    to = null,
    subject = null,
    body = null,
    categoryFilterType = null,
    systemType = null,
    promptText = null,
    actions = [],
  } = overrides;

  return {
    id,
    createdAt,
    updatedAt,
    name,
    enabled,
    automate,
    runOnThreads,
    emailAccountId,
    organizationRuleId: overrides.organizationRuleId ?? null,
    organizationRuleMemberEnabled:
      overrides.organizationRuleMemberEnabled ?? null,
    conditionalOperator,
    instructions,
    groupId,
    from,
    to,
    subject,
    body,
    categoryFilterType,
    systemType,
    promptText,
    actions,
  };
}

function getHeaders(
  overrides: Partial<ParsedMessageHeaders> = {},
): ParsedMessageHeaders {
  const {
    subject = "Subject",
    from = "from@example.com",
    to = "to@example.com",
    cc,
    bcc,
    date = new Date().toISOString(),
    "message-id": messageId,
    "reply-to": replyTo,
    "in-reply-to": inReplyTo,
    references,
    "list-unsubscribe": listUnsubscribe,
  } = overrides;

  return {
    subject,
    from,
    to,
    cc,
    bcc,
    date,
    "message-id": messageId,
    "reply-to": replyTo,
    "in-reply-to": inReplyTo,
    references,
    "list-unsubscribe": listUnsubscribe,
  };
}

function getMessage(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  const {
    id = "m1",
    threadId = "m1",
    labelIds = [],
    snippet = "snippet",
    historyId = "h1",
    attachments = [],
    inline = [],
    headers = getHeaders(),
    textPlain = "textPlain",
    textHtml = "textHtml",
    subject = "subject",
    date = new Date().toISOString(),
    conversationIndex = null,
    internalDate = null,
    bodyContentType,
    rawRecipients,
  } = overrides;

  return {
    id,
    threadId,
    labelIds,
    snippet,
    historyId,
    attachments,
    inline,
    headers,
    textPlain,
    textHtml,
    subject,
    date,
    conversationIndex,
    internalDate,
    bodyContentType,
    rawRecipients,
  };
}

function getGroup(
  overrides: Partial<
    Prisma.GroupGetPayload<{ include: { items: true; rule: true } }>
  > = {},
): Prisma.GroupGetPayload<{ include: { items: true; rule: true } }> {
  const {
    id = "group1",
    name = "group",
    createdAt = new Date(),
    updatedAt = new Date(),
    emailAccountId = "emailAccountId",
    prompt = null,
    items = [],
    rule = null,
  } = overrides;

  return {
    id,
    name,
    createdAt,
    updatedAt,
    emailAccountId,
    prompt,
    items,
    rule,
  };
}

function getGroupItem(overrides: Partial<GroupItem> = {}): GroupItem {
  const {
    id = "groupItem1",
    createdAt = new Date(),
    updatedAt = new Date(),
    groupId = "groupId",
    type = GroupItemType.FROM,
    value = "test@example.com",
    exclude = false,
    reason = null,
    threadId = null,
    messageId = null,
    source = null,
  } = overrides;

  return {
    id,
    createdAt,
    updatedAt,
    groupId,
    type,
    value,
    exclude,
    reason,
    threadId,
    messageId,
    source,
  };
}

describe("findMatchingRules - Integration Tests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should detect and return cold email when enabled", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });

    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: true,
      reason: "ai",
    });
    vi.mocked(prisma.rule.findUniqueOrThrow).mockResolvedValue(coldEmailRule);

    const rules = [coldEmailRule];
    const message = getMessage({
      headers: getHeaders({ from: "coldemailer@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(getColdEmailRule).toHaveBeenCalledWith(emailAccount.id);
    expect(isColdEmailRuleEnabled).toHaveBeenCalledWith(coldEmailRule);
    expect(isColdEmail).toHaveBeenCalledWith({
      email: expect.any(Object),
      emailAccount,
      provider,
      modelType: "default",
      coldEmailRule,
      logger: expect.any(Object),
    });

    expect(result.matches[0]?.rule.id).toBe("cold-email-rule");
    expect(result.matches[0]?.matchReasons).toEqual([
      { type: ConditionType.AI },
    ]);
    expect(result.reasoning).toBe("");
  });

  it("returns learned pattern match reasons for cold email pattern hits", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });
    const group = { id: "cold-email-group", name: "Cold Email" };
    const groupItem = {
      id: "cold-email-sender",
      type: GroupItemType.FROM,
      value: "coldemailer@example.com",
      exclude: false,
    };

    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: true,
      reason: "ai-already-labeled",
      patternMatch: {
        group,
        groupItem,
      },
    });
    vi.mocked(prisma.rule.findUniqueOrThrow).mockResolvedValue(coldEmailRule);

    const result = await findMatchingRules({
      rules: [coldEmailRule],
      message: getMessage({
        headers: getHeaders({ from: "coldemailer@example.com" }),
      }),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches).toEqual([
      {
        rule: coldEmailRule,
        matchReasons: [
          {
            type: ConditionType.LEARNED_PATTERN,
            group,
            groupItem,
          },
        ],
      },
    ]);
    expect(result.reasoning).toBe(
      "The sender matches a learned pattern for this rule.",
    );
  });

  it("should skip cold email detection when rule is not enabled", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });

    const normalRule = getRule({
      id: "normal-rule",
      from: "test@example.com",
    });

    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(false);

    const rules = [coldEmailRule, normalRule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(getColdEmailRule).toHaveBeenCalledWith(emailAccount.id);
    expect(isColdEmailRuleEnabled).toHaveBeenCalledWith(coldEmailRule);
    expect(isColdEmail).not.toHaveBeenCalled();

    // Should match the normal rule instead
    expect(result.matches[0]?.rule.id).toBe("normal-rule");
  });

  it("should continue to other rules when email is not cold", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });

    const normalRule = getRule({
      id: "normal-rule",
      from: "test@example.com",
    });

    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: false,
      reason: "hasPreviousEmail",
    });

    const rules = [coldEmailRule, normalRule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(isColdEmail).toHaveBeenCalled();

    // Should continue and match the normal rule
    expect(result.matches[0]?.rule.id).toBe("normal-rule");
  });

  it("should match calendar rule when message has .ics attachment", async () => {
    const calendarRule = getRule({
      id: "calendar-rule",
      systemType: SystemType.CALENDAR,
    });

    const rules = [calendarRule];
    const message = getMessage({
      headers: getHeaders(),
      attachments: [
        {
          filename: "meeting.ics",
          mimeType: "text/calendar",
          size: 1024,
          attachmentId: "attachment-1",
          headers: {
            "content-type": "text/calendar",
            "content-description": "",
            "content-transfer-encoding": "",
            "content-id": "",
          },
        },
      ],
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches[0]?.rule.id).toBe("calendar-rule");
    expect(result.matches[0]?.matchReasons).toEqual([
      { type: ConditionType.PRESET, systemType: SystemType.CALENDAR },
    ]);
  });

  it("should execute AI rules when potentialAiMatches exist", async () => {
    const aiRule = getRule({
      id: "ai-rule",
      instructions: "Archive promotional emails",
      from: null,
      to: null,
      subject: null,
      body: null,
    });

    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: aiRule as any }],
      reason: "This is a promotional email",
    });

    const rules = [aiRule];
    const message = getMessage();
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(aiChooseRule).toHaveBeenCalledWith(
      expect.objectContaining({
        email: expect.any(Object),
        emailAccount,
        modelType: "default",
        rules: expect.arrayContaining([
          expect.objectContaining({
            id: "ai-rule",
            instructions: "Archive promotional emails",
          }),
        ]),
      }),
    );

    expect(result.matches[0]?.rule.id).toBe("ai-rule");
    expect(result.matches[0]?.matchReasons).toEqual([
      { type: ConditionType.AI },
    ]);
    expect(result.reasoning).toBe("This is a promotional email");
  });

  it("should prioritize learned patterns over AI rules", async () => {
    const learnedPatternRule = getRule({
      id: "learned-rule",
      groupId: "group1",
    });

    const aiRule = getRule({
      id: "ai-rule",
      instructions: "Some AI instructions",
    });

    prisma.group.findMany.mockResolvedValue([
      getGroup({
        id: "group1",
        items: [
          getGroupItem({ type: GroupItemType.FROM, value: "test@example.com" }),
        ],
        rule: learnedPatternRule,
      }),
    ]);

    const rules = [learnedPatternRule, aiRule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Should match via learned pattern
    expect(result.matches[0]?.rule.id).toBe("learned-rule");
    expect(result.matches[0]?.matchReasons?.[0]?.type).toBe(
      ConditionType.LEARNED_PATTERN,
    );

    // AI should NOT be called because learned pattern matched
    expect(aiChooseRule).not.toHaveBeenCalled();
  });

  it("should skip rules with runOnThreads=false when message is a thread", async () => {
    const threadRule = getRule({
      id: "thread-rule",
      from: "test@example.com",
      runOnThreads: false,
    });

    const threadProvider = getProvider({ isThread: true });

    // Mock no previously executed rules in thread
    prisma.executedRule.findMany.mockResolvedValue([]);

    const rules = [threadRule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider: threadProvider,
      modelType: "default",
      logger,
    });

    // Rule should not match because it's a thread and runOnThreads=false
    expect(result.matches).toHaveLength(0);
    expect(result.selectionMetadata).toMatchObject({
      isThread: true,
      skippedThreadRuleNames: ["Rule Name"],
    });
  });

  describe("filterMultipleSystemRules branches", () => {
    it("returns all system rules when none marked primary (plus conversation rules)", () => {
      const sysA = getRuleSelectionCandidate("Sys A", "TO_REPLY");
      const sysB = getRuleSelectionCandidate("Sys B", "AWAITING_REPLY");
      const conv = getRuleSelectionCandidate("Conv", null);

      const result = filterMultipleSystemRules([
        { rule: sysA, isPrimary: false },
        { rule: sysB },
        { rule: conv },
      ]);

      expect(result).toEqual([sysA, sysB, conv]);
    });

    it("keeps only the primary system rule when multiple system rules present", () => {
      const sysA = getRuleSelectionCandidate("Sys A", "TO_REPLY");
      const sysB = getRuleSelectionCandidate("Sys B", "AWAITING_REPLY");
      const conv = getRuleSelectionCandidate("Conv", null);

      const result = filterMultipleSystemRules([
        { rule: sysA, isPrimary: false },
        { rule: sysB, isPrimary: true },
        { rule: conv },
      ]);

      expect(result).toEqual([sysB, conv]);
    });
  });

  describe("Learned patterns and runOnThreads interaction", () => {
    it("should skip learned pattern match when runOnThreads=false and rule not previously applied", async () => {
      const marketingRule = getRule({
        id: "marketing-rule",
        groupId: "marketing-group",
        runOnThreads: false,
        instructions: "Marketing: Promotional emails",
      });

      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "marketing-group",
          items: [
            getGroupItem({
              type: GroupItemType.FROM,
              value: "sender@example.com",
            }),
          ],
          rule: marketingRule,
        }),
      ]);

      // No previously executed rules in this thread
      prisma.executedRule.findMany.mockResolvedValue([]);

      const threadProvider = getProvider({ isThread: true });

      const rules = [marketingRule];
      const message = getMessage({
        headers: getHeaders({ from: "sender@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      // Should NOT match: runOnThreads=false, rule never applied to this thread
      expect(result.matches).toHaveLength(0);
    });

    it("should allow learned pattern match in thread when rule was previously applied (thread continuity)", async () => {
      const notifRule = getRule({
        id: "notif-rule",
        groupId: "notif-group",
        runOnThreads: false,
      });

      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "notif-group",
          items: [
            getGroupItem({
              type: GroupItemType.FROM,
              value: "alerts@service.com",
            }),
          ],
          rule: notifRule,
        }),
      ]);

      // Rule WAS previously applied to this thread
      prisma.executedRule.findMany.mockResolvedValue([
        { ruleId: "notif-rule" },
      ] as any);

      const threadProvider = getProvider({ isThread: true });

      const rules = [notifRule];
      const message = getMessage({
        headers: getHeaders({ from: "alerts@service.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      // Should match: thread continuity allows the rule, and learned pattern confirms it
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("notif-rule");
      expect(result.matches[0]?.matchReasons?.[0]?.type).toBe(
        ConditionType.LEARNED_PATTERN,
      );
    });

    it("should allow learned pattern match on first message in thread (not a reply)", async () => {
      const marketingRule = getRule({
        id: "marketing-rule",
        groupId: "marketing-group",
        runOnThreads: false,
      });

      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "marketing-group",
          items: [
            getGroupItem({
              type: GroupItemType.FROM,
              value: "promo@store.com",
            }),
          ],
          rule: marketingRule,
        }),
      ]);

      const nonThreadProvider = getProvider();

      const rules = [marketingRule];
      const message = getMessage({
        headers: getHeaders({ from: "promo@store.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: nonThreadProvider,
        modelType: "default",
        logger,
      });

      // Should match: first message, runOnThreads check doesn't fire
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("marketing-rule");
      expect(prisma.executedRule.findMany).not.toHaveBeenCalled();
    });

    it("captures learned-pattern exclusions in selection metadata", async () => {
      const notificationRule = getRule({
        id: "notification-rule",
        name: "Notification",
        groupId: "notification-group",
        runOnThreads: false,
        systemType: SystemType.NOTIFICATION,
        instructions: "Notifications and system messages",
      });

      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "notification-group",
          name: "Notification",
          items: [
            getGroupItem({
              groupId: "notification-group",
              type: GroupItemType.FROM,
              value: "updates@example.com",
              exclude: true,
            }),
          ],
          rule: notificationRule,
        }),
      ]);

      const providerNoThread = getProvider();

      const result = await findMatchingRules({
        rules: [notificationRule],
        message: getMessage({
          headers: getHeaders({ from: "updates@example.com" }),
        }),
        emailAccount: getEmailAccount(),
        provider: providerNoThread,
        modelType: "default",
        logger,
      });

      expect(result.matches).toHaveLength(0);
      expect(result.selectionMetadata.learnedPatternExcludedRules).toEqual([
        {
          ruleId: "notification-rule",
          ruleName: "Notification",
          groupId: "notification-group",
          groupName: "Notification",
          itemType: GroupItemType.FROM,
          itemValue: "updates@example.com",
        },
      ]);
      expect(result.selectionMetadata.remainingAiRuleNames).toEqual([]);
    });

    it("should allow learned pattern match in thread when runOnThreads=true", async () => {
      const rule = getRule({
        id: "thread-ok-rule",
        groupId: "thread-ok-group",
        runOnThreads: true,
      });

      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "thread-ok-group",
          items: [
            getGroupItem({
              type: GroupItemType.FROM,
              value: "team@company.com",
            }),
          ],
          rule,
        }),
      ]);

      const threadProvider = getProvider({ isThread: true });

      const rules = [rule];
      const message = getMessage({
        headers: getHeaders({ from: "team@company.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      // Should match: runOnThreads=true, no restriction
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("thread-ok-rule");
      expect(prisma.executedRule.findMany).not.toHaveBeenCalled();
    });

    it("should skip AI match on thread when runOnThreads=false and rule not previously applied", async () => {
      const marketingRule = getRule({
        id: "marketing-ai-rule",
        runOnThreads: false,
        instructions: "Marketing: Promotional emails",
      });

      prisma.executedRule.findMany.mockResolvedValue([]);

      const threadProvider = getProvider({ isThread: true });

      const rules = [marketingRule];
      const message = getMessage({
        headers: getHeaders({ from: "someone@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      // Should NOT match and AI should not be called
      expect(result.matches).toHaveLength(0);
      expect(aiChooseRule).not.toHaveBeenCalled();
      expect(result.selectionMetadata).toMatchObject({
        isThread: true,
        skippedThreadRuleNames: ["Rule Name"],
      });
    });
  });

  describe("Group rules fallthrough when no groups exist", () => {
    it("falls through to static/AI evaluation when getGroupsWithRules returns empty", async () => {
      const groupRule = getRule({
        id: "group-rule-1",
        from: "group@example.com",
        groupId: "g1",
      });

      const providerNoThread = getProvider();

      // Mock groups to be empty so the code path skips learned pattern branch
      const groupModule = await import("@/utils/group/find-matching-group");
      vi.spyOn(groupModule, "getGroupsWithRules").mockResolvedValue([] as any);

      const rules = [groupRule];
      const message = getMessage({
        headers: getHeaders({ from: "group@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: providerNoThread,
        modelType: "default",
        logger,
      });

      // Should match via static evaluation since groups are empty
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("group-rule-1");
    });
  });
  describe("Thread continuity - runOnThreads=false rules", () => {
    it("should continue applying rule in a thread when it was previously applied", async () => {
      const notifRule = getRule({
        id: "notif-rule",
        from: "notif@example.com",
        runOnThreads: false,
      });

      const threadProvider = getProvider({ isThread: true });

      // Mock DB to return previously executed rule id
      prisma.executedRule.findMany.mockResolvedValue([
        { ruleId: "notif-rule" },
      ] as any);

      const rules = [notifRule];
      const message = getMessage({
        headers: getHeaders({ from: "notif@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      expect(prisma.executedRule.findMany).toHaveBeenCalledTimes(1);
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("notif-rule");
    });

    it("should lazy-load previous rules only once for multiple runOnThreads=false rules", async () => {
      const ruleA = getRule({
        id: "rule-a",
        from: "multi@example.com",
        runOnThreads: false,
      });
      const ruleB = getRule({
        id: "rule-b",
        from: "multi@example.com",
        runOnThreads: false,
      });

      const threadProvider = getProvider({ isThread: true });

      prisma.executedRule.findMany.mockResolvedValue([
        { ruleId: "rule-a" },
        { ruleId: "rule-b" },
      ] as any);

      const rules = [ruleA, ruleB];
      const message = getMessage({
        headers: getHeaders({ from: "multi@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      expect(prisma.executedRule.findMany).toHaveBeenCalledTimes(1);
      expect(result.matches.map((m) => m.rule.id).sort()).toEqual([
        "rule-a",
        "rule-b",
      ]);
    });

    it("should not query DB when message is not a thread", async () => {
      const notifRule = getRule({
        id: "not-thread",
        from: "no-thread@example.com",
        runOnThreads: false,
      });

      const providerNotThread = getProvider();

      const rules = [notifRule];
      const message = getMessage({
        headers: getHeaders({ from: "no-thread@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: providerNotThread,
        modelType: "default",
        logger,
      });

      expect(prisma.executedRule.findMany).not.toHaveBeenCalled();
      // Not a thread, so normal matching applies (matches by static from)
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("not-thread");
    });

    it("should not query DB when rule has runOnThreads=true (even in a thread)", async () => {
      const threadRule = getRule({
        id: "thread-ok",
        from: "yes-thread@example.com",
        runOnThreads: true,
      });

      const threadProvider = getProvider({ isThread: true });

      const rules = [threadRule];
      const message = getMessage({
        headers: getHeaders({ from: "yes-thread@example.com" }),
      });
      const emailAccount = getEmailAccount();

      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider: threadProvider,
        modelType: "default",
        logger,
      });

      expect(prisma.executedRule.findMany).not.toHaveBeenCalled();
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]?.rule.id).toBe("thread-ok");
    });
  });

  it("should combine static match with AI potentialMatch correctly", async () => {
    const mixedRule = getRule({
      id: "mixed-rule",
      from: "test@example.com",
      instructions: "Archive if promotional",
      conditionalOperator: LogicalOperator.AND,
    });

    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: mixedRule as any }],
      reason: "Email is promotional",
    });

    const rules = [mixedRule];
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Static matched, so should be sent to AI for AND check
    expect(aiChooseRule).toHaveBeenCalled();
    expect(result.matches[0]?.rule.id).toBe("mixed-rule");
  });

  it("merges static match with AI rule and combines reasoning text", async () => {
    const staticRule = getRule({
      id: "static-rule-1",
      from: "reason@example.com",
    });
    const aiOnlyRule = getRule({ id: "ai-rule-2", instructions: "Do X" });

    // Ensure potentialAiMatches includes aiOnlyRule
    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: aiOnlyRule as any, isPrimary: true }],
      reason: "AI reasoning here",
    });

    const rules = [staticRule, aiOnlyRule];
    const message = getMessage({
      headers: getHeaders({ from: "reason@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    // Reasoning should combine existing matchReasons text + AI reason
    // existing part comes from getMatchReason => "Matched static conditions"
    expect(result.reasoning).toBe(
      "Matched static conditions; AI reasoning here",
    );
  });

  it("matchesStaticRule: catches RegExp construction error and returns false", () => {
    const rule = getRule({ from: "trigger-error" });
    const message = getMessage({
      headers: getHeaders({ from: "trigger-error@example.com" }),
    });

    expect(matchesStaticRule(rule, message, logger)).toBe(true);
    const original = globalThis.RegExp;
    globalThis.RegExp = new Proxy(original, {
      construct(target, args) {
        if (String(args[0]).includes("trigger-error")) {
          throw new Error("synthetic error");
        }
        return Reflect.construct(target, args);
      },
    });

    try {
      expect(matchesStaticRule(rule, message, logger)).toBe(false);
    } finally {
      globalThis.RegExp = original;
    }
  });

  it("AI path: returns only AI reasoning when no static matches and AI returns no rules", async () => {
    const aiOnlyRule = getRule({ id: "ai-only-1", instructions: "Do Y" });

    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [],
      reason: "AI had reasoning but selected nothing",
    });

    const rules = [aiOnlyRule];
    const message = getMessage({
      // No static matchers
      headers: getHeaders({ from: "nobody@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const result = await findMatchingRules({
      rules,
      message,
      emailAccount,
      provider,
      modelType: "default",
      logger,
    });

    expect(result.matches.map((m) => m.rule.id)).toEqual([]);
    expect(result.reasoning).toBe("AI had reasoning but selected nothing");
  });

  it("AI path: dedups AI-selected rule when it duplicates a static match", async () => {
    const dupRule = getRule({
      id: "dup-rule",
      from: "dup@example.com",
      instructions: "Use AI too",
      runOnThreads: true,
    });

    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: dupRule as any }],
      reason: "AI selects dup-rule",
    });

    const rules = [dupRule];
    const message = getMessage({
      headers: getHeaders({ from: "dup@example.com" }),
    });
    const emailAccount = getEmailAccount();

    const spy = vi.spyOn(provider, "isReplyInThread").mockReturnValue(false);
    try {
      const result = await findMatchingRules({
        rules,
        message,
        emailAccount,
        provider,
        modelType: "default",
        logger,
      });

      // Only one occurrence of dup-rule should remain
      const ids = result.matches.map((m) => m.rule.id);
      expect(ids).toEqual(["dup-rule"]);
      expect(result.reasoning).toContain("AI selects dup-rule");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("findMatchingRules - decisionModel rule selection", () => {
  const decisionModel = {
    provider: "typesafe" as const,
    modelId: "test-model",
    model: {} as never,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDecisionModelConfig).mockResolvedValue(decisionModel);
    vi.mocked(getColdEmailRule).mockResolvedValue(null);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(false);
  });

  afterEach(() => {
    vi.mocked(getDecisionModelConfig).mockResolvedValue(null);
  });

  function getAiRule() {
    return {
      ...getRule({
        id: "ai-rule",
        from: null,
        to: null,
        subject: null,
        body: null,
      }),
      instructions: "Archive promotional emails",
    };
  }

  it("merges the decisionModel-chosen rule with an AI match reason", async () => {
    const aiRule = getAiRule();
    const classificationFeedback = [
      {
        subject: "Earlier email",
        ruleName: "AI rule",
        eventType: "LABEL_ADDED" as const,
      },
    ];
    vi.mocked(getClassificationFeedback).mockResolvedValue(
      classificationFeedback,
    );
    vi.mocked(decisionModelChooseRule).mockResolvedValue({
      type: "rules",
      rules: [{ rule: aiRule, isPrimary: true }],
      reason: "Decision model reason",
    });

    const result = await findMatchingRules({
      rules: [aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(decisionModelChooseRule).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionModel,
        rules: [expect.objectContaining({ id: "ai-rule" })],
        classificationFeedback,
      }),
    );
    expect(aiChooseRule).not.toHaveBeenCalled();
    expect(isColdEmail).not.toHaveBeenCalled();
    expect(result.matches).toEqual([
      { rule: aiRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);
    expect(result.reasoning).toBe("Decision model reason");
  });

  it("decides cold email with the LLM check before the decisionModel runs", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });
    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: true,
      reason: "ai",
      aiReason: "Unsolicited sales pitch",
    });
    vi.mocked(prisma.rule.findUniqueOrThrow).mockResolvedValue(coldEmailRule);

    const result = await findMatchingRules({
      rules: [coldEmailRule, getAiRule()],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(isColdEmail).toHaveBeenCalledTimes(1);
    expect(getDecisionModelConfig).not.toHaveBeenCalled();
    expect(decisionModelChooseRule).not.toHaveBeenCalled();
    expect(result.matches).toEqual([
      { rule: coldEmailRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);
    expect(result.reasoning).toBe("Unsolicited sales pitch");
  });

  it("asks the decisionModel only for the rule once the email is not cold", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });
    const aiRule = getAiRule();
    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: false,
      reason: "ai",
    });
    vi.mocked(decisionModelChooseRule).mockResolvedValue({
      type: "rules",
      rules: [{ rule: aiRule, isPrimary: true }],
      reason: "Decision model reason",
    });

    const result = await findMatchingRules({
      rules: [coldEmailRule, aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(decisionModelChooseRule).toHaveBeenCalledWith(
      expect.objectContaining({
        rules: [expect.objectContaining({ id: "ai-rule" })],
      }),
    );
    expect(result.matches).toEqual([
      { rule: aiRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);
  });

  it("does not call the decisionModel when there are no candidates", async () => {
    const coldEmailRule = getRule({
      id: "cold-email-rule",
      systemType: SystemType.COLD_EMAIL,
    });
    vi.mocked(getColdEmailRule).mockResolvedValue(coldEmailRule);
    vi.mocked(isColdEmailRuleEnabled).mockReturnValue(true);
    vi.mocked(isColdEmail).mockResolvedValue({
      isColdEmail: false,
      reason: "hasPreviousEmail",
    });

    const result = await findMatchingRules({
      rules: [coldEmailRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(decisionModelChooseRule).not.toHaveBeenCalled();
    expect(aiChooseRule).not.toHaveBeenCalled();
    expect(result.matches).toEqual([]);
  });

  it("never calls the decisionModel when none is configured", async () => {
    vi.mocked(getDecisionModelConfig).mockResolvedValue(null);
    const aiRule = getAiRule();
    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: aiRule }],
      reason: "LLM reason",
    });

    const result = await findMatchingRules({
      rules: [aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(decisionModelChooseRule).not.toHaveBeenCalled();
    expect(aiChooseRule).toHaveBeenCalledTimes(1);
    expect(result.reasoning).toBe("LLM reason");
  });

  it("lets the LLM choose the rule when the decision model is too close to call", async () => {
    const aiRule = getAiRule();
    vi.mocked(decisionModelChooseRule).mockResolvedValue({
      type: "undecided",
      reason: "Decision model was too close to call (margin 0.02)",
    });
    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: aiRule }],
      reason: "LLM reason",
    });

    const result = await findMatchingRules({
      rules: [aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(aiChooseRule).toHaveBeenCalledTimes(1);
    expect(result.matches).toEqual([
      { rule: aiRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);
    expect(result.reasoning).toBe("LLM reason");
  });

  it("falls back to the LLM path when the decision model throws", async () => {
    const aiRule = getAiRule();
    vi.mocked(decisionModelChooseRule).mockRejectedValue(
      new Error("Decision model down"),
    );
    vi.mocked(aiChooseRule).mockResolvedValue({
      rules: [{ rule: aiRule }],
      reason: "LLM reason",
    });

    const result = await findMatchingRules({
      rules: [aiRule],
      message: getMessage(),
      emailAccount: getEmailAccount(),
      provider,
      modelType: "default",
      logger,
    });

    expect(aiChooseRule).toHaveBeenCalledTimes(1);
    expect(result.matches).toEqual([
      { rule: aiRule, matchReasons: [{ type: ConditionType.AI }] },
    ]);
    expect(result.reasoning).toBe("LLM reason");
  });
});

describe("evaluateRuleConditions", () => {
  it("should match STATIC condition", () => {
    const rule = getRule({ from: "test@example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(true);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([{ type: ConditionType.STATIC }]);
  });

  it("should not match when STATIC condition fails", () => {
    const rule = getRule({ from: "test@example.com" });
    const message = getMessage({
      headers: getHeaders({ from: "other@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([]);
  });

  it("should return potentialAiMatch for AI-only rule", () => {
    const rule = getRule({
      instructions: "Some AI instructions",
      from: null,
      to: null,
      subject: null,
      body: null,
    });
    const message = getMessage();

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(true);
    expect(result.matchReasons).toEqual([]);
  });

  it("OR: should match immediately with STATIC, ignoring AI", () => {
    const rule = getRule({
      conditionalOperator: LogicalOperator.OR,
      from: "test@example.com",
      instructions: "Some AI instructions",
    });
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(true);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([{ type: ConditionType.STATIC }]);
  });

  it("OR: should return potentialAiMatch when STATIC fails but has AI", () => {
    const rule = getRule({
      conditionalOperator: LogicalOperator.OR,
      from: "test@example.com",
      instructions: "Some AI instructions",
    });
    const message = getMessage({
      headers: getHeaders({ from: "other@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(true);
    expect(result.matchReasons).toEqual([]);
  });

  it("AND: should return potentialAiMatch when STATIC passes and has AI", () => {
    const rule = getRule({
      conditionalOperator: LogicalOperator.AND,
      from: "test@example.com",
      instructions: "Some AI instructions",
    });
    const message = getMessage({
      headers: getHeaders({ from: "test@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(true);
    expect(result.matchReasons).toEqual([{ type: ConditionType.STATIC }]);
  });

  it("AND: should not match when STATIC fails even with AI", () => {
    const rule = getRule({
      conditionalOperator: LogicalOperator.AND,
      from: "test@example.com",
      instructions: "Some AI instructions",
    });
    const message = getMessage({
      headers: getHeaders({ from: "other@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([]);
  });

  it("should NOT match when no conditions are present", () => {
    const rule = getRule({
      from: null,
      to: null,
      subject: null,
      body: null,
      instructions: null,
    });
    const message = getMessage();

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([]);
  });

  it("OR: should not match when STATIC fails and no AI condition", () => {
    const rule = getRule({
      conditionalOperator: LogicalOperator.OR,
      from: "test@example.com",
      instructions: null,
    });
    const message = getMessage({
      headers: getHeaders({ from: "other@example.com" }),
    });

    const result = evaluateRuleConditions({ rule, message, logger });

    expect(result.matched).toBe(false);
    expect(result.potentialAiMatch).toBe(false);
    expect(result.matchReasons).toEqual([]);
  });
});

function getStaticRule(
  rule: Partial<Pick<RuleWithActions, "from" | "to" | "subject" | "body">>,
) {
  return {
    from: null,
    to: null,
    subject: null,
    body: null,
    ...rule,
  };
}

describe("findMatchingRules - labels carried along a conversation", () => {
  const emailAccount = getEmailAccount();
  const acme = "Ann <ann@acme.test>";
  const acmeToo = "Bob <bob@acme.test>";

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getColdEmailRule).mockResolvedValue(null);
    vi.mocked(getDecisionModelConfig).mockResolvedValue(null);
    vi.mocked(aiChooseRule).mockResolvedValue({ rules: [], reason: "" });
    // an earlier test leaves a spy on the group lookup
    vi.restoreAllMocks();
    prisma.group.findMany.mockResolvedValue([]);
    prisma.executedRule.findFirst.mockResolvedValue(null);
  });

  it("a reply gets the label of the AI-labelled mail before it", async () => {
    const newsletter = getLabelRule({ id: "newsletter" });
    const db = useFakeDb({
      executed: [
        {
          ruleId: "newsletter",
          messageId: "m1",
          matchMetadata: [{ type: "AI" }],
        },
      ],
    });
    const thread = getThread(db, [
      ["m1", acme],
      ["m2", acmeToo],
    ]);

    const result = await run([newsletter], "m2", acmeToo, thread);

    expect(result.matches.map((m) => m.rule.id)).toEqual(["newsletter"]);
    expect(result.matches[0].matchReasons).toEqual([{ type: "CONVERSATION" }]);
    expect(result.reasoning).toBe("Same conversation as before");
    expect(aiChooseRule).not.toHaveBeenCalled();
  });

  it("carries from an older mail when the newest has another rule and another company", async () => {
    const newsletter = getLabelRule({ id: "newsletter" });
    const fyi = getLabelRule({ id: "fyi" });
    useFakeDb({
      executed: [
        {
          ruleId: "newsletter",
          messageId: "m1",
          matchMetadata: [{ type: "AI" }],
        },
        { ruleId: "fyi", messageId: "m2", matchMetadata: [{ type: "AI" }] },
      ],
    });
    const thread = getThread(null, [
      ["m1", acme],
      ["m2", "Zed <zed@other.test>"],
      ["m3", acmeToo],
    ]);

    const result = await run([newsletter, fyi], "m3", acmeToo, thread);

    expect(result.matches.map((m) => m.rule.id)).toEqual(["newsletter"]);
  });

  it("carries with runOnThreads off, from NULL metadata, when isReplyInThread is false", async () => {
    const rule = getLabelRule({ id: "r", runOnThreads: false });
    useFakeDb({
      executed: [{ ruleId: "r", messageId: "m1", matchMetadata: null }],
    });
    const thread = getThread(null, [
      ["m1", acme],
      ["m2", acme],
    ]);

    const result = await run([rule], "m2", acme, thread, { isThread: false });

    expect(result.matches.map((m) => m.rule.id)).toEqual(["r"]);
  });

  it("keeps the label over three mails while the AI adds Urgent on the second", async () => {
    const newsletter = getLabelRule({ id: "newsletter" });
    const urgent = getLabelRule({
      id: "urgent",
      instructions: "Urgent mail",
      actions: [getAction("LABEL", { label: "Urgent" }), getAction("STAR")],
    });
    const db = useFakeDb({
      executed: [
        {
          ruleId: "newsletter",
          messageId: "m1",
          matchMetadata: [{ type: "AI" }],
        },
      ],
    });
    const thread = getThread(null, [
      ["m1", acme],
      ["m2", acme],
      ["m3", acme],
    ]);
    vi.mocked(aiChooseRule).mockResolvedValueOnce({
      rules: [{ rule: { ...urgent, instructions: "Urgent mail" } }],
      reason: "urgent",
    });

    const second = await run([newsletter, urgent], "m2", acme, thread);
    expect(second.matches.map((m) => m.rule.id).sort()).toEqual([
      "newsletter",
      "urgent",
    ]);
    expect(
      second.matches.find((m) => m.rule.id === "urgent")?.rule.actions,
    ).toHaveLength(2);

    // the second mail's run: copy of newsletter, AI row for urgent
    db.executed.push(
      {
        ruleId: "newsletter",
        messageId: "m2",
        matchMetadata: [{ type: "CONVERSATION" }],
      },
      { ruleId: "urgent", messageId: "m2", matchMetadata: [{ type: "AI" }] },
    );
    vi.mocked(aiChooseRule).mockResolvedValueOnce({ rules: [], reason: "" });
    const third = await run([newsletter, urgent], "m3", acme, thread);
    expect(third.matches.map((m) => m.rule.id)).toContain("newsletter");
  });

  describe("not carried", () => {
    const base = [
      { ruleId: "r", messageId: "m1", matchMetadata: [{ type: "AI" }] },
    ];

    it.each([
      [
        "only another company's mail",
        [
          ["m1", "Zed <zed@other.test>"],
          ["m2", acme],
        ],
      ],
      [
        "two addresses on a public domain",
        [
          ["m1", "a@gmail.com"],
          ["m2", "b@gmail.com"],
        ],
      ],
    ])("%s", async (_name, mails) => {
      useFakeDb({ executed: base });
      const thread = getThread(null, mails as [string, string][]);
      const result = await run(
        [getLabelRule({ id: "r" })],
        "m2",
        (mails as [string, string][])[1][1],
        thread,
      );
      expect(result.matches).toEqual([]);
    });

    it.each([
      ["forwards", [getAction("LABEL", { label: "X" }), getAction("FORWARD")]],
      ["has no actions", []],
      ["only moves", [getAction("MOVE_FOLDER")]],
      [
        "has a variable in the label",
        [getAction("LABEL", { label: "{{name}}" })],
      ],
    ])("a rule that %s", async (_name, actions) => {
      useFakeDb({ executed: base });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run(
        [getLabelRule({ id: "r", actions: actions as any })],
        "m2",
        acme,
        thread,
      );
      expect(result.matches).toEqual([]);
    });

    it.each([
      ["a status rule", { systemType: SystemType.TO_REPLY }],
      ["a disabled rule", { enabled: false }],
    ])("%s", async (_name, overrides) => {
      useFakeDb({ executed: base });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run(
        [getLabelRule({ id: "r", ...overrides })],
        "m2",
        acme,
        thread,
      );
      expect(result.matches).toEqual([]);
    });

    it("after the label was removed in the conversation", async () => {
      useFakeDb({
        executed: base,
        feedback: [
          { ruleId: "r", messageId: "m1", eventType: "LABEL_REMOVED" },
        ],
      });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run([getLabelRule({ id: "r" })], "m2", acme, thread);
      expect(result.matches).toEqual([]);
    });

    it("for an excluded sender, also with runOnThreads off", async () => {
      const rule = getLabelRule({ id: "r", groupId: "g", runOnThreads: false });
      useFakeDb({ executed: base });
      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "g",
          items: [
            getGroupItem({
              type: GroupItemType.FROM,
              value: "ann@acme.test",
              exclude: true,
            }),
          ],
          rule,
        }),
      ]);
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run([rule], "m2", acme, thread);
      expect(result.matches).toEqual([]);
    });

    it("when a learned pattern matched", async () => {
      const rule = getLabelRule({ id: "r", groupId: "g" });
      const other = getLabelRule({ id: "other" });
      useFakeDb({
        executed: [
          ...base,
          { ruleId: "other", messageId: "m1", matchMetadata: null },
        ],
      });
      prisma.group.findMany.mockResolvedValue([
        getGroup({
          id: "g",
          items: [
            getGroupItem({ type: GroupItemType.FROM, value: "ann@acme.test" }),
          ],
          rule,
        }),
      ]);
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run([rule, other], "m2", acme, thread);
      expect(result.matches.map((m) => m.rule.id)).toEqual(["r"]);
    });

    it("when the thread cannot be read, so the AI decides", async () => {
      useFakeDb({ executed: base });
      const result = await run(
        [getLabelRule({ id: "r", instructions: "News" })],
        "m2",
        acme,
        {
          getThreadMessages: vi.fn().mockRejectedValue(new Error("down")),
        },
      );
      expect(result.matches).toEqual([]);
      expect(aiChooseRule).toHaveBeenCalled();
    });
  });

  describe("a copy never hides a mail", () => {
    const rule = getLabelRule({
      id: "r",
      instructions: "News",
      actions: [
        getAction("LABEL", { label: "News" }),
        getAction("ARCHIVE"),
        getAction("MOVE_FOLDER"),
        getAction("MARK_READ"),
      ],
    });

    it("applies only the label unless the AI picks the rule", async () => {
      useFakeDb({
        executed: [
          { ruleId: "r", messageId: "m1", matchMetadata: [{ type: "AI" }] },
        ],
      });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);

      const copy = await run([rule], "m2", acme, thread);
      expect(copy.matches[0].rule.actions.map((a) => a.type)).toEqual([
        "LABEL",
      ]);
      expect(rule.actions).toHaveLength(4);

      vi.mocked(aiChooseRule).mockResolvedValueOnce({
        rules: [{ rule: { ...rule, instructions: "" } }],
        reason: "yes",
      });
      const picked = await run([rule], "m2", acme, thread);
      expect(picked.matches[0].rule.actions).toHaveLength(4);
      expect(picked.matches[0].matchReasons).toEqual([
        { type: "CONVERSATION" },
        { type: "AI" },
      ]);
    });

    it("applies only the label when the source is the user's own label", async () => {
      useFakeDb({
        feedback: [{ ruleId: "r", messageId: "m1", eventType: "LABEL_ADDED" }],
      });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);
      const result = await run([rule], "m2", acme, thread);
      expect(result.matches[0].rule.actions.map((a) => a.type)).toEqual([
        "LABEL",
      ]);
    });

    it("keeps ARCHIVE on a static match", async () => {
      const staticRule = { ...rule, instructions: null, from: "ann@acme.test" };
      useFakeDb({});
      const result = await run([staticRule], "m2", acme, getThread(null, []));
      expect(result.matches[0].rule.actions).toHaveLength(4);
    });

    it("a copy does not count for the runOnThreads guard on the next reply", async () => {
      const guarded = { ...rule, runOnThreads: false, from: "ann@acme.test" };
      useFakeDb({
        feedback: [{ ruleId: "r", messageId: "m1", eventType: "LABEL_ADDED" }],
        executed: [
          {
            ruleId: "r",
            messageId: "m2",
            matchMetadata: [{ type: "CONVERSATION" }],
          },
        ],
      });
      const thread = getThread(null, [
        ["m1", acme],
        ["m2", acme],
        ["m3", acme],
      ]);
      const result = await run([guarded], "m3", acme, thread, {
        isThread: true,
      });
      // carried (labels only), the static match is skipped by the guard
      expect(result.matches[0].matchReasons).toEqual([
        { type: "CONVERSATION" },
      ]);
      expect(result.matches[0].rule.actions.map((a) => a.type)).toEqual([
        "LABEL",
      ]);
    });
  });

  describe("a label the user took off stays off", () => {
    const rule = getLabelRule({ id: "r", instructions: "Newsletters" });
    const removed = [
      { ruleId: "r", messageId: "m1", eventType: "LABEL_REMOVED" },
    ];

    it.each(["llm", "decision-model"])("on the %s path", async (path) => {
      useFakeDb({ feedback: removed });
      const pick = {
        rules: [{ rule: { ...rule, instructions: "Newsletters" } }],
        reason: "news",
      };
      if (path === "llm") {
        vi.mocked(aiChooseRule).mockResolvedValue(pick);
      } else {
        vi.mocked(getDecisionModelConfig).mockResolvedValue({} as any);
        vi.mocked(decisionModelChooseRule).mockResolvedValue({
          type: "rules",
          ...pick,
        } as any);
      }
      const result = await run([rule], "m2", acme, getThread(null, []));
      expect(result.matches).toEqual([]);
      expect(result.reasoning).toBe("");
    });

    it("a removed rule with a label and a forward only forwards", async () => {
      const forwarding = getLabelRule({
        id: "r",
        instructions: "x",
        actions: [getAction("LABEL", { label: "X" }), getAction("FORWARD")],
      });
      useFakeDb({ feedback: removed });
      vi.mocked(aiChooseRule).mockResolvedValue({
        rules: [{ rule: { ...forwarding, instructions: "x" } }],
        reason: "r",
      });
      const result = await run([forwarding], "m2", acme, getThread(null, []));
      expect(result.matches[0].rule.actions.map((a) => a.type)).toEqual([
        "FORWARD",
      ]);
    });

    it("a removed rule that matches by its static condition applies", async () => {
      useFakeDb({ feedback: removed });
      const result = await run(
        [{ ...rule, instructions: null, from: "ann@acme.test" }],
        "m2",
        acme,
        getThread(null, []),
      );
      expect(result.matches.map((m) => m.rule.id)).toEqual(["r"]);
    });
  });

  describe("when the AI is asked after a carry", () => {
    const source = [
      { ruleId: "r", messageId: "m1", matchMetadata: [{ type: "AI" }] },
    ];
    const thread = () =>
      getThread(null, [
        ["m1", acme],
        ["m2", acme],
      ]);

    it("is not asked when only an AI rule's label is carried and a status rule came first", async () => {
      const aiRule = getLabelRule({ id: "r", instructions: "News" });
      const meta = getLabelRule({
        id: CONVERSATION_TRACKING_META_RULE_ID,
        instructions: "Conversations",
      });
      useFakeDb({ executed: source });
      prisma.executedRule.findFirst.mockResolvedValue({ id: "s" } as any);
      const result = await run([aiRule, meta], "m2", acme, thread());
      expect(aiChooseRule).not.toHaveBeenCalled();
      expect(result.matches.map((m) => m.rule.id)).toEqual(["r"]);
    });

    it("is asked with today's full list when no status rule came first", async () => {
      const aiRule = getLabelRule({ id: "r", instructions: "News" });
      const meta = getLabelRule({
        id: CONVERSATION_TRACKING_META_RULE_ID,
        instructions: "Conversations",
      });
      useFakeDb({ executed: source });
      await run([aiRule, meta], "m2", acme, thread());
      const asked = vi.mocked(aiChooseRule).mock.calls[0][0]
        .rules as unknown as {
        id: string;
      }[];
      expect(asked.map((r) => r.id)).toEqual([
        "r",
        CONVERSATION_TRACKING_META_RULE_ID,
      ]);
    });

    it("is asked when a carried candidate has ARCHIVE", async () => {
      const archiving = getLabelRule({
        id: "r",
        instructions: "News",
        actions: [getAction("LABEL", { label: "N" }), getAction("ARCHIVE")],
      });
      useFakeDb({ executed: source });
      await run([archiving], "m2", acme, thread());
      expect(aiChooseRule).toHaveBeenCalled();
    });

    it("lets the AI pick an uncarried custom rule beside the label", async () => {
      const carried = getLabelRule({ id: "r" });
      const urgent = getLabelRule({
        id: "urgent",
        instructions: "Urgent",
        actions: [getAction("LABEL", { label: "Urgent" }), getAction("STAR")],
      });
      useFakeDb({ executed: source });
      vi.mocked(aiChooseRule).mockResolvedValue({
        rules: [{ rule: { ...urgent, instructions: "Urgent" } }],
        reason: "u",
      });
      const result = await run([carried, urgent], "m2", acme, thread());
      expect(result.matches.map((m) => m.rule.id)).toEqual(["r", "urgent"]);
      expect(result.matches[1].rule.actions).toHaveLength(2);
    });

    it("runs a picked forwarding rule beside the label", async () => {
      const carried = getLabelRule({ id: "r" });
      const fwd = getLabelRule({
        id: "fwd",
        instructions: "Forward",
        actions: [getAction("FORWARD")],
      });
      useFakeDb({ executed: source });
      vi.mocked(aiChooseRule).mockResolvedValue({
        rules: [{ rule: { ...fwd, instructions: "Forward" } }],
        reason: "f",
      });
      const result = await run([carried, fwd], "m2", acme, thread());
      expect(result.matches.map((m) => m.rule.id)).toEqual(["r", "fwd"]);
    });

    it.each([
      [
        "a carried system rule closes",
        SystemType.NEWSLETTER,
        SystemType.RECEIPT,
        false,
      ],
      ["a carried custom rule leaves open", null, SystemType.RECEIPT, true],
    ])("%s other system picks", async (_n, carriedType, otherType, kept) => {
      const carried = getLabelRule({ id: "r", systemType: carriedType });
      const other = getLabelRule({
        id: "other",
        systemType: otherType,
        instructions: "Receipts",
        actions: [getAction("LABEL", { label: "R" }), getAction("DIGEST")],
      });
      useFakeDb({ executed: source });
      vi.mocked(aiChooseRule).mockResolvedValue({
        rules: [{ rule: { ...other, instructions: "Receipts" } }],
        reason: "receipt",
      });
      const result = await run([carried, other], "m2", acme, thread());
      expect(result.matches.some((m) => m.rule.id === "other")).toBe(kept);
      if (!kept) expect(result.reasoning).toBe("Same conversation as before");
    });
  });

  it("a copy is no source: LABEL_ADDED feedback on a mail where the rule ran", async () => {
    useFakeDb({
      feedback: [{ ruleId: "r", messageId: "m1", eventType: "LABEL_ADDED" }],
      executed: [
        {
          ruleId: "r",
          messageId: "m1",
          matchMetadata: [{ type: "CONVERSATION" }],
        },
      ],
    });
    const thread = getThread(null, [
      ["m1", acme],
      ["m2", acme],
    ]);
    const result = await run([getLabelRule({ id: "r" })], "m2", acme, thread);
    expect(result.matches).toEqual([]);
  });

  function run(
    rules: RuleWithActions[],
    messageId: string,
    from: string,
    threadProvider: Partial<EmailProvider>,
    { isThread = true }: { isThread?: boolean } = {},
  ) {
    return findMatchingRules({
      rules,
      message: getMessage({
        id: messageId,
        threadId: "t1",
        headers: getHeaders({ from }),
      }),
      emailAccount,
      provider: {
        ...getProvider({ isThread }),
        ...threadProvider,
      } as unknown as EmailProvider,
      modelType: "default",
      logger,
    });
  }
});

type FakeExecuted = {
  ruleId: string;
  messageId: string;
  status?: string;
  matchMetadata?: unknown;
};
type FakeFeedback = { ruleId: string; messageId: string; eventType: string };

function useFakeDb({
  executed = [],
  feedback = [],
}: {
  executed?: FakeExecuted[];
  feedback?: FakeFeedback[];
}) {
  const db = { executed, feedback };
  const rowsWith = (rows: object[]) =>
    rows.map((row) => ({
      emailAccountId: "email-account-id",
      threadId: "t1",
      ...row,
    }));

  prisma.executedRule.findMany.mockImplementation((async (args: any) =>
    filterRows(
      rowsWith(db.executed.map((row) => ({ status: "APPLIED", ...row }))),
      args.where,
    )) as any);
  prisma.classificationFeedback.findMany.mockImplementation((async (
    args: any,
  ) => filterRows(rowsWith(db.feedback), args.where)) as any);

  return db;
}

function filterRows(rows: Record<string, any>[], where: Record<string, any>) {
  return rows.filter((row) =>
    Object.entries(where).every(([key, condition]) => {
      if (condition && typeof condition === "object") {
        if ("in" in condition) return condition.in.includes(row[key]);
        if ("not" in condition) return row[key] !== condition.not;
        return true;
      }
      return row[key] === condition;
    }),
  );
}

function getThread(_db: unknown, mails: [string, string][]) {
  return {
    getThreadMessages: vi.fn().mockResolvedValue(
      mails.map(([id, from], index) =>
        getMessage({
          id,
          threadId: "t1",
          internalDate: String(1_700_000_000_000 + index * 1000),
          headers: getHeaders({ from }),
        }),
      ),
    ),
  };
}

function getAction(type: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `a-${type}`,
    type,
    label: null,
    labelId: null,
    ...overrides,
  } as any;
}

function getLabelRule(overrides: Partial<RuleWithActions> = {}) {
  return getRule({
    actions: [getAction("LABEL", { label: "Label" })],
    ...overrides,
  });
}

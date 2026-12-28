import { env } from "@/env";
import {
  EMAIL_ACCOUNT_HEADER,
  SIGNED_OUT_ELSEWHERE_HEADER,
} from "@/utils/http-headers";

export const AI_GENERATED_FIELD_VALUE = "___AI_GENERATE___";

export { EMAIL_ACCOUNT_HEADER, SIGNED_OUT_ELSEWHERE_HEADER };
// Set on the first refused request: the session cookie is cleared by that
// same response, and later page loads still need to know to wipe the device.
export const SIGNED_OUT_ELSEWHERE_COOKIE = "signed-out-elsewhere";
// Not secret, and readable by the page so that finishing /logout can clear it.
export const SIGNED_OUT_ELSEWHERE_COOKIE_OPTIONS = {
  maxAge: 60 * 60 * 24,
  path: "/",
  sameSite: "lax",
} as const;
export const EMAIL_ACCOUNT_ID_REQUIRED_ERROR = "Email account ID is required";

export const NO_REFRESH_TOKEN_ERROR_CODE = "NO_REFRESH_TOKEN";
export const MICROSOFT_AUTH_EXPIRED_ERROR_CODE = "MICROSOFT_AUTH_EXPIRED";
export const CHAT_ACCOUNT_MISMATCH_ERROR_CODE = "CHAT_ACCOUNT_MISMATCH";

export const userMinCount = "25,000";
export const userCount = `${userMinCount}+`;

export const KNOWLEDGE_BASIC_MAX_ITEMS = 1;
export const KNOWLEDGE_BASIC_MAX_CHARS = 2000;
export const DRAFT_DOCS_BASIC_MAX_URLS = 1;
export const DRAFT_DOCS_MAX_URLS = 5;

export const ConditionType = {
  AI: "AI",
  STATIC: "STATIC",
  LEARNED_PATTERN: "LEARNED_PATTERN",
  PRESET: "PRESET",
  CONVERSATION: "CONVERSATION",
} as const;

export type ConditionType = (typeof ConditionType)[keyof typeof ConditionType];
export type CoreConditionType = Extract<ConditionType, "AI" | "STATIC">;

export const WELCOME_PATH = "/welcome-redirect";
export const MAIL_CLIENT_WELCOME_PATH = `${WELCOME_PATH}?mode=mail`;
export const MAIL_CLIENT_SIGNUP_PATH = `/login?next=${encodeURIComponent(MAIL_CLIENT_WELCOME_PATH)}`;

export const EXTENSION_URL = env.NEXT_PUBLIC_EXTENSION_URL ?? "";
export const HAS_EXTENSION = EXTENSION_URL.length > 0;

export const TELEGRAM_BOT_URL = env.NEXT_PUBLIC_TELEGRAM_BOT_URL ?? "";

export const ONBOARDING_PROCESS_EMAILS_COUNT = 20;

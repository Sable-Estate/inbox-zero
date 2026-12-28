import { ActionType } from "@/generated/prisma/enums";
import { env } from "@/env";

export const ORGANIZATION_RULE_ACTION_DISABLED_MESSAGE =
  "This action is disabled in this deployment.";

export const ORGANIZATION_RULE_BLOCKED_ACTION_MESSAGE =
  "Team rules sort and draft. They can't reply, forward, send or call a web address.";

// Team rules sort and draft; they never send, forward or call a web address.
// Keep zod-free because client components import these lists.
export const ORGANIZATION_RULE_ACTION_TYPES = [
  ActionType.LABEL,
  ActionType.ARCHIVE,
  ActionType.MARK_READ,
  ActionType.MARK_SPAM,
  ActionType.STAR,
  ActionType.MOVE_FOLDER,
  ActionType.DRAFT_EMAIL,
  ActionType.DIGEST,
  ActionType.DELETE,
] as const;

export function isOrganizationRuleActionTypeAllowed(type: ActionType) {
  const allowedTypes: readonly ActionType[] = ORGANIZATION_RULE_ACTION_TYPES;
  return allowedTypes.includes(type);
}

export function getAvailableOrganizationRuleActionTypes(
  persistedActionType?: ActionType,
) {
  return ORGANIZATION_RULE_ACTION_TYPES.filter(
    (type) =>
      type === persistedActionType ||
      isOrganizationRuleActionTypeAvailable(type),
  );
}

export function isOrganizationRuleActionTypeAvailable(type: ActionType) {
  if (!isOrganizationRuleActionTypeAllowed(type)) return false;

  if (type === ActionType.DRAFT_EMAIL) {
    return !env.NEXT_PUBLIC_AUTO_DRAFT_DISABLED;
  }

  if (type === ActionType.DELETE) {
    return env.NEXT_PUBLIC_DELETE_EMAIL_ACTION_ENABLED === true;
  }

  return true;
}

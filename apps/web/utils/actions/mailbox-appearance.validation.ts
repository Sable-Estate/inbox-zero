import { z } from "zod";
import {
  MAILBOX_COLORS,
  MAILBOX_NAME_MAX_LENGTH,
} from "@/utils/mailbox/mailbox-display";

export const updateMailboxAppearanceBody = z.object({
  emailAccountId: z.string().min(1),
  // Empty means "use the address".
  mailboxName: z.string().trim().max(MAILBOX_NAME_MAX_LENGTH).nullable(),
  mailboxColor: z
    .enum(MAILBOX_COLORS.map((color) => color.id) as [string, ...string[]])
    .nullable(),
});

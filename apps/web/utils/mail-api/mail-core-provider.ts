import { SafeError } from "@/utils/error";
import type { EmailProvider } from "@/utils/email/types";

/**
 * The local mail engine speaks Google and Microsoft only. A mailbox linked
 * through IMAP is read and changed through the web screens instead.
 */
export function mailCoreProvider(
  provider: Pick<EmailProvider, "name">,
): "google" | "microsoft" {
  if (provider.name === "imap") {
    throw new SafeError(
      "This mailbox is not available through the local mail engine",
    );
  }
  return provider.name;
}

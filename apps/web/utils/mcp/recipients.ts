import { z } from "zod";
import { extractEmailAddress, splitRecipientList } from "@/utils/email";

/**
 * Refuses a recipient header that is not a list of addresses, so no send tool
 * holds a mail nobody could receive. Names in front of addresses are fine; a
 * header that is not there at all is the caller's own business.
 */
export function validateRecipients(...headers: (string | null | undefined)[]) {
  for (const header of headers) {
    if (!header) continue;
    const addresses = splitRecipientList(header).map(extractEmailAddress);
    if (
      !addresses.length ||
      addresses.some((address) => !z.email().safeParse(address).success)
    ) {
      throw new Error("Enter valid recipient email addresses.");
    }
  }
}

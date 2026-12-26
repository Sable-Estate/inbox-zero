"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { contactLinkedinBody } from "@/utils/actions/contact-linkedin.validation";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import { EngineHttpError, sendLinkedinDecision } from "@/utils/engine/client";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import { SafeError } from "@/utils/error";

// "Not this person": this address is never shown on this contact again.
export const refuseContactLinkedinAction = actionClient
  .metadata({ name: "refuseContactLinkedin" })
  .inputSchema(contactLinkedinBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    await decide(userId, "refuse", parsedInput);
  });

// By hand: it wins, and lifts a refusal of the same address (which is how
// Undo of "Not this person" works).
export const setContactLinkedinAction = actionClient
  .metadata({ name: "setContactLinkedin" })
  .inputSchema(contactLinkedinBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const url = await decide(userId, "set", parsedInput);
    return { url };
  });

async function decide(
  userId: string,
  action: "refuse" | "set",
  input: { contactId: string; url: string },
) {
  const url = normalizeLinkedinUrl(input.url);
  if (!url) throw new SafeError("That is not a LinkedIn profile address.");
  const subject = await engineSubjectOfUser(userId);
  if (!subject) throw new SafeError("Contacts are not available.");
  try {
    await sendLinkedinDecision(subject, {
      kind: "linkedin",
      action,
      contact: input.contactId,
      url,
    });
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404)
      throw new SafeError("This contact was not found.");
    throw new SafeError("This could not be saved. Try again in a moment.");
  }
  return url;
}

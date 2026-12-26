"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  contactLinkedinBody,
  undoContactDecisionBody,
} from "@/utils/actions/contact-linkedin.validation";
import { normalizeLinkedinUrl } from "@/utils/engine/address-books/linkedin";
import {
  EngineHttpError,
  sendLinkedinDecision,
  undoDecision,
} from "@/utils/engine/client";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import { SafeError } from "@/utils/error";

// "Not this person": this address is never shown on this contact again.
export const refuseContactLinkedinAction = actionClient
  .metadata({ name: "refuseContactLinkedin" })
  .inputSchema(contactLinkedinBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { decisionId } = await decide(userId, "refuse", parsedInput);
    return { decisionId };
  });

// By hand: it wins, and lifts a refusal of the same address (which is how
// Undo of "Not this person" works).
export const setContactLinkedinAction = actionClient
  .metadata({ name: "setContactLinkedin" })
  .inputSchema(contactLinkedinBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const { url, decisionId } = await decide(userId, "set", parsedInput);
    return { url, decisionId };
  });

// Undo of any decision ("Not this person", a hand-set address, an open item),
// by the decision's id.
export const undoContactDecisionAction = actionClient
  .metadata({ name: "undoContactDecision" })
  .inputSchema(undoContactDecisionBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const subject = await engineSubjectOfUser(userId);
    if (!subject) throw new SafeError("Contacts are not available.");
    try {
      await undoDecision(subject, parsedInput.decisionId);
    } catch (error) {
      if (error instanceof EngineHttpError && error.status === 409)
        throw new SafeError("This has changed since; it cannot be undone.");
      throw new SafeError("This could not be undone. Try again in a moment.");
    }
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
    const answer = await sendLinkedinDecision(subject, {
      kind: "linkedin",
      action,
      contact: input.contactId,
      url,
    });
    return { url, decisionId: answer.decision.id };
  } catch (error) {
    if (error instanceof EngineHttpError && error.status === 404)
      throw new SafeError("This contact was not found.");
    throw new SafeError("This could not be saved. Try again in a moment.");
  }
}

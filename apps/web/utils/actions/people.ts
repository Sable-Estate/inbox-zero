"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  openItemDecisionBody,
  samePersonDecisionBody,
} from "@/utils/actions/people.validation";
import {
  EngineHttpError,
  sendOpenItemDecision,
  sendSamePersonDecision,
} from "@/utils/engine/client";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import { SafeError } from "@/utils/error";

// Done, keep in the list, or I'm waiting for them: one click, at once. The
// answer is the decision's id, which is what Undo uses.
export const decideOpenItemAction = actionClient
  .metadata({ name: "decideOpenItem" })
  .inputSchema(openItemDecisionBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const subject = await engineSubjectOfUser(userId);
    if (!subject) throw new SafeError("Contacts are not available.");
    try {
      const answer = await sendOpenItemDecision(subject, {
        kind: "open_item",
        action: parsedInput.action,
        thread: parsedInput.thread,
        ...(parsedInput.contactId && { contact: parsedInput.contactId }),
      });
      return { decisionId: answer.decision.id };
    } catch (error) {
      if (error instanceof EngineHttpError && error.status === 404)
        throw new SafeError("This was not found.");
      throw new SafeError("This could not be saved. Try again in a moment.");
    }
  });

// "Is this the same person?": Yes or No, one click, at once. The answer is the
// decision's id, which is what Undo uses.
export const decideSamePersonAction = actionClient
  .metadata({ name: "decideSamePerson" })
  .inputSchema(samePersonDecisionBody)
  .action(async ({ ctx: { userId }, parsedInput }) => {
    const subject = await engineSubjectOfUser(userId);
    if (!subject) throw new SafeError("Contacts are not available.");
    if (parsedInput.contactId === parsedInput.otherId)
      throw new SafeError("This was not found.");
    try {
      const answer = await sendSamePersonDecision(subject, {
        kind: "same_person",
        action: parsedInput.action,
        contacts: [parsedInput.contactId, parsedInput.otherId],
      });
      return { decisionId: answer.decision.id };
    } catch (error) {
      if (error instanceof EngineHttpError && error.status === 404)
        throw new SafeError("This was not found.");
      throw new SafeError("This could not be saved. Try again in a moment.");
    }
  });

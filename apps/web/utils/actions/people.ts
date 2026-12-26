"use server";

import { actionClient } from "@/utils/actions/safe-action";
import { openItemDecisionBody } from "@/utils/actions/people.validation";
import { EngineHttpError, sendOpenItemDecision } from "@/utils/engine/client";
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

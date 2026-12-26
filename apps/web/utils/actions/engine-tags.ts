"use server";

import { actionClientUser } from "@/utils/actions/safe-action";
import {
  createTagBody,
  decideTagSuggestionBody,
  refuseProjectSuggestionBody,
  deleteTagBody,
  deleteTagIfUnusedBody,
  renameTagBody,
  restoreDeletedTagBody,
  restoreTagStatesBody,
  setTagBody,
} from "@/utils/actions/engine-tags.validation";
import {
  applyTagStates,
  createTagOnPlaces,
  deletePersonTag,
  deleteTagIfUnused,
  PartlyChangedError,
  renamePersonTag,
  restoreDeletedTag,
  setTagOnPlaces,
} from "@/utils/engine/tags/apply";
import {
  decideSuggestedTag,
  refuseSuggestedProject,
} from "@/utils/engine/tags/suggestions";
import { PARTLY_CHANGED_MESSAGE } from "@/utils/engine/tags/partly-changed";
import { EngineOffError } from "@/utils/engine/config";
import { EngineHttpError } from "@/utils/engine/client";
import { SafeError } from "@/utils/error";

// Puts a tag on or off many places; answers with what each place had before,
// for the Undo.
export const setTagAction = actionClientUser
  .metadata({ name: "setTag" })
  .inputSchema(setTagBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => setTagOnPlaces({ userId, ...parsedInput })),
  );

export const restoreTagStatesAction = actionClientUser
  .metadata({ name: "restoreTagStates" })
  .inputSchema(restoreTagStatesBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => applyTagStates({ userId, entries: parsedInput.entries })),
  );

export const createTagAction = actionClientUser
  .metadata({ name: "createTag" })
  .inputSchema(createTagBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => createTagOnPlaces({ userId, ...parsedInput })),
  );

export const renameTagAction = actionClientUser
  .metadata({ name: "renameTag" })
  .inputSchema(renameTagBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => renamePersonTag(userId, parsedInput.tagId, parsedInput.name)),
  );

export const deleteTagAction = actionClientUser
  .metadata({ name: "deleteTag" })
  .inputSchema(deleteTagBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => deletePersonTag(userId, parsedInput.tagId)),
  );

export const restoreDeletedTagAction = actionClientUser
  .metadata({ name: "restoreDeletedTag" })
  .inputSchema(restoreDeletedTagBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => restoreDeletedTag({ userId, ...parsedInput })),
  );

export const deleteTagIfUnusedAction = actionClientUser
  .metadata({ name: "deleteTagIfUnused" })
  .inputSchema(deleteTagIfUnusedBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    run(() => deleteTagIfUnused(userId, parsedInput.tagId)),
  );

// Yes or No to a tag the engine suggested for an open email or a file. The
// answer is the decision's id, which is what Undo uses.
export const decideTagSuggestionAction = actionClientUser
  .metadata({ name: "decideTagSuggestion" })
  .inputSchema(decideTagSuggestionBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    suggestion(() => decideSuggestedTag({ userId, ...parsedInput })),
  );

// No to a project the engine suggested for an open email or a file.
export const refuseProjectSuggestionAction = actionClientUser
  .metadata({ name: "refuseProjectSuggestion" })
  .inputSchema(refuseProjectSuggestionBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    suggestion(() => refuseSuggestedProject({ userId, ...parsedInput })),
  );

// The same, in the words of a suggestion: it is a tag or a project.
async function suggestion<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof EngineHttpError)
      throw new SafeError(
        error.status === 404
          ? "This was not found."
          : "This could not be saved. Try again in a moment.",
      );
    return run(() => Promise.reject(error));
  }
}

// Only short messages reach the person: never a name, a title or an address.
async function run<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof EngineOffError) throw new SafeError("Tags are off.");
    if (error instanceof PartlyChangedError)
      throw new SafeError(PARTLY_CHANGED_MESSAGE);
    if (error instanceof EngineHttpError) {
      if (error.status === 409)
        throw new SafeError("A tag with that name already exists.");
      if (error.status === 404) throw new SafeError("That tag is gone.");
      throw new SafeError("Couldn't reach tags. Try again.");
    }
    throw error;
  }
}

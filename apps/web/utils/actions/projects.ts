"use server";

import { after } from "next/server";
import { actionClientUser } from "@/utils/actions/safe-action";
import {
  addItems,
  addPerson,
  changeProject,
  createProject,
  deleteProject,
  leaveProject,
  removeItem,
  removeLeftShare,
  removePerson,
  restorePerson,
  retryItem,
  takeOverProject,
  undoAddItems,
  undoDeleteProject,
  undoRemoveItem,
} from "@/utils/projects/actions";
import { plain } from "@/utils/projects/plain";
import { runProjectWorker } from "@/utils/projects/worker";
import {
  addPersonBody,
  addToProjectBody,
  changeProjectBody,
  createProjectBody,
  itemBody,
  leaveProjectBody,
  projectIdBody,
  removePersonBody,
  shareIdBody,
  undoAddToProjectBody,
  undoItemBody,
} from "./projects.validation";

const WORKER_AFTER_CLICK_MS = 25_000;

export const createProjectAction = actionClientUser
  .metadata({ name: "createProject" })
  .inputSchema(createProjectBody)
  .action(async ({ ctx: { userId }, parsedInput }) =>
    plain(() => createProject(userId, parsedInput)),
  );

export const changeProjectAction = actionClientUser
  .metadata({ name: "changeProject" })
  .inputSchema(changeProjectBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, ...change } }) =>
    plain(() => changeProject(userId, projectId, change)),
  );

export const takeOverProjectAction = actionClientUser
  .metadata({ name: "takeOverProject" })
  .inputSchema(projectIdBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId } }) =>
    plain(() => takeOverProject(userId, projectId)),
  );

export const addPersonAction = actionClientUser
  .metadata({ name: "addProjectPerson" })
  .inputSchema(addPersonBody)
  .action(
    async ({ ctx: { userId }, parsedInput: { projectId, colleagueUserId } }) =>
      plain(() => addPerson(userId, projectId, colleagueUserId)),
  );

export const removePersonAction = actionClientUser
  .metadata({ name: "removeProjectPerson" })
  .inputSchema(removePersonBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, personId } }) =>
    plain(() => removePerson(userId, projectId, personId)),
  );

export const restorePersonAction = actionClientUser
  .metadata({ name: "restoreProjectPerson" })
  .inputSchema(removePersonBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, personId } }) =>
    plain(() => restorePerson(userId, projectId, personId)),
  );

export const leaveProjectAction = actionClientUser
  .metadata({ name: "leaveProject" })
  .inputSchema(leaveProjectBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, takeOut } }) => {
    await plain(() => leaveProject(userId, projectId, { takeOut }));
    after(() => runProjectWorker({ budgetMs: WORKER_AFTER_CLICK_MS }));
  });

export const removeProjectItemAction = actionClientUser
  .metadata({ name: "removeProjectItem" })
  .inputSchema(itemBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, itemId } }) =>
    plain(() => removeItem(userId, projectId, itemId)),
  );

export const undoRemoveProjectItemAction = actionClientUser
  .metadata({ name: "undoRemoveProjectItem" })
  .inputSchema(undoItemBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, undoId } }) =>
    plain(() => undoRemoveItem(userId, projectId, undoId)),
  );

export const deleteProjectAction = actionClientUser
  .metadata({ name: "deleteProject" })
  .inputSchema(projectIdBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId } }) =>
    plain(() => deleteProject(userId, projectId)),
  );

export const undoDeleteProjectAction = actionClientUser
  .metadata({ name: "undoDeleteProject" })
  .inputSchema(projectIdBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId } }) =>
    plain(() => undoDeleteProject(userId, projectId)),
  );

export const retryProjectItemAction = actionClientUser
  .metadata({ name: "retryProjectItem" })
  .inputSchema(itemBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, itemId } }) => {
    await plain(() => retryItem(userId, projectId, itemId));
    after(() => runProjectWorker({ budgetMs: WORKER_AFTER_CLICK_MS }));
  });

export const addToProjectAction = actionClientUser
  .metadata({ name: "addToProject" })
  .inputSchema(addToProjectBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, target } }) => {
    const result = await plain(() => addItems(userId, projectId, target));
    after(() => runProjectWorker({ budgetMs: WORKER_AFTER_CLICK_MS }));
    return result;
  });

// Undo of one adding: takes out only the rows that adding made.
export const undoAddToProjectAction = actionClientUser
  .metadata({ name: "undoAddToProject" })
  .inputSchema(undoAddToProjectBody)
  .action(async ({ ctx: { userId }, parsedInput: { projectId, rowIds } }) =>
    plain(() => undoAddItems(userId, projectId, rowIds)),
  );

export const removeLeftShareAction = actionClientUser
  .metadata({ name: "removeLeftShare" })
  .inputSchema(shareIdBody)
  .action(async ({ ctx: { userId }, parsedInput: { shareId } }) =>
    plain(() => removeLeftShare(userId, shareId)),
  );

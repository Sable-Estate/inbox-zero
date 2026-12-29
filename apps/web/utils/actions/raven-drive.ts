"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  createDriveFolderForMcp,
  deleteDriveItemForMcp,
  moveDriveItemForMcp,
  renameDriveItemForMcp,
  restoreDriveItemForMcp,
  resolveDriveSpace,
} from "@/utils/mcp/drive-folders";
import { createBlankDriveDocument } from "@/utils/mcp/drive-new-document";
import { pdsCall } from "@/utils/mcp/pds";
import { createDriveShare, stopDriveShare } from "@/utils/mcp/drive-shares";
import {
  driveDeleteInput,
  driveFolderInput,
  driveMoveInput,
  driveNewDocumentInput,
  driveRenameInput,
  driveRestoreInput,
  driveShareInput,
  driveStarInput,
  driveStopShareInput,
} from "@/utils/actions/raven-drive.validation";

export const createRavenDriveFolderAction = actionClient
  .metadata({ name: "createRavenDriveFolder" })
  .inputSchema(driveFolderInput)
  .action(async ({ ctx, parsedInput }) =>
    createDriveFolderForMcp({ ...ctx, ...parsedInput }),
  );

export const createRavenDriveDocumentAction = actionClient
  .metadata({ name: "createRavenDriveDocument" })
  .inputSchema(driveNewDocumentInput)
  .action(async ({ ctx, parsedInput }) =>
    createBlankDriveDocument({ ...ctx, ...parsedInput }),
  );

export const renameRavenDriveItemAction = actionClient
  .metadata({ name: "renameRavenDriveItem" })
  .inputSchema(driveRenameInput)
  .action(async ({ ctx, parsedInput }) =>
    renameDriveItemForMcp({ ...ctx, ...parsedInput }),
  );

export const moveRavenDriveItemsAction = actionClient
  .metadata({ name: "moveRavenDriveItems" })
  .inputSchema(driveMoveInput)
  .action(async ({ ctx, parsedInput }) => ({
    results: await Promise.all(
      parsedInput.itemIds.map(async (itemId) => {
        const result = await moveDriveItemForMcp({
          ...ctx,
          ...parsedInput,
          itemId,
          taskId: parsedInput.taskIds?.[itemId],
        });
        return { ...result, completed: result.item.moved };
      }),
    ),
  }));

export const deleteRavenDriveItemsAction = actionClient
  .metadata({ name: "deleteRavenDriveItems" })
  .inputSchema(driveDeleteInput)
  .action(async ({ ctx, parsedInput }) => ({
    results: await Promise.all(
      parsedInput.itemIds.map((itemId) =>
        deleteDriveItemForMcp({
          ...ctx,
          ...parsedInput,
          itemId,
          taskId: parsedInput.taskIds?.[itemId],
        }),
      ),
    ),
  }));

export const restoreRavenDriveItemAction = actionClient
  .metadata({ name: "restoreRavenDriveItem" })
  .inputSchema(driveRestoreInput)
  .action(async ({ ctx, parsedInput }) =>
    restoreDriveItemForMcp({ ...ctx, ...parsedInput }),
  );

export const starRavenDriveItemAction = actionClient
  .metadata({ name: "starRavenDriveItem" })
  .inputSchema(driveStarInput)
  .action(async ({ ctx, parsedInput }) => {
    const space = await resolveDriveSpace({
      ...ctx,
      spaceId: parsedInput.spaceId,
    });
    if (space.spaceKind !== "own")
      throw new Error("Stars are available in your own space.");
    await pdsCall(
      space.driveConfig,
      "/v2/file/update",
      {
        drive_id: space.driveId,
        file_id: parsedInput.itemId,
        starred: parsedInput.starred,
      },
      space.fetchFn,
      { retryable: false, logger: ctx.logger },
    );
    return { starred: parsedInput.starred };
  });

export const shareRavenDriveItemAction = actionClient
  .metadata({ name: "shareRavenDriveItem" })
  .inputSchema(driveShareInput)
  .action(async ({ ctx, parsedInput }) =>
    createDriveShare({ ...ctx, ...parsedInput }),
  );

export const stopRavenDriveShareAction = actionClient
  .metadata({ name: "stopRavenDriveShare" })
  .inputSchema(driveStopShareInput)
  .action(async ({ ctx, parsedInput }) =>
    stopDriveShare({ ...ctx, ...parsedInput }),
  );

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import { createScopedLogger } from "@/utils/logger";
import {
  deleteSavedOutput,
  restoreSavedOutput,
} from "@/utils/outputs/delete-output";
import { getSavedOutput } from "@/utils/outputs/get-output";
import { listSavedOutputs } from "@/utils/outputs/list-outputs";
import { enforceSavedOutputRetention } from "@/utils/outputs/retention";
import { saveOutput } from "@/utils/outputs/save-output";
import { saveOutputFromChatMessage } from "@/utils/outputs/save-output-from-chat";
import { saveOutputFromMcp } from "@/utils/outputs/save-output-from-mcp";
import { mergeAccount } from "@/utils/user/merge-account";

const logger = createScopedLogger("test");

const USER = "saved-outputs-test-user";
const OTHER_USER = "saved-outputs-test-other-user";
const TARGET_USER = "saved-outputs-test-target-user";

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "saved outputs (real database)",
  () => {
    beforeEach(async () => {
      await cleanup();
      await prisma.user.create({
        data: { id: USER, email: "saved-outputs-user@example.com" },
      });
      await prisma.user.create({
        data: { id: OTHER_USER, email: "saved-outputs-other@example.com" },
      });
      await prisma.user.create({
        data: { id: TARGET_USER, email: "saved-outputs-target@example.com" },
      });
    });

    afterAll(cleanup);

    it("another person cannot list, open, delete or restore an output", async () => {
      const output = await saveOutput({
        userId: USER,
        requestKey: "req-1",
        title: "My summary",
        text: "Text",
        appName: null,
        madeAt: new Date(),
        sources: [],
      });

      expect(await listSavedOutputs({ userId: OTHER_USER })).toEqual({
        outputs: [],
        nextCursor: null,
      });
      expect(
        await getSavedOutput({ userId: OTHER_USER, outputId: output.id }),
      ).toBeNull();
      expect(
        await deleteSavedOutput({ userId: OTHER_USER, outputId: output.id }),
      ).toBe(false);
      await deleteSavedOutput({ userId: USER, outputId: output.id });
      expect(
        await restoreSavedOutput({ userId: OTHER_USER, outputId: output.id }),
      ).toBe(false);

      const stillDeleted = await prisma.savedOutput.findUnique({
        where: { id: output.id },
        select: { deletedAt: true },
      });
      expect(stillDeleted?.deletedAt).not.toBeNull();
    });

    it("a chat message of another person or mailbox cannot be saved", async () => {
      const ownEmailAccountId = await createEmailAccount(USER, "own");
      const otherEmailAccountId = await createEmailAccount(OTHER_USER, "other");
      const chat = await prisma.chat.create({
        data: { emailAccountId: ownEmailAccountId },
      });
      const message = await prisma.chatMessage.create({
        data: {
          chatId: chat.id,
          role: "assistant",
          parts: [{ type: "text", text: "Here is the answer." }],
        },
      });

      await expect(
        saveOutputFromChatMessage({
          userId: OTHER_USER,
          emailAccountId: otherEmailAccountId,
          messageId: message.id,
        }),
      ).rejects.toThrow();

      expect(await prisma.savedOutput.count()).toBe(0);
    });

    it("a chat message of the second mailbox of the same person cannot be saved from the first", async () => {
      const firstId = await createEmailAccount(USER, "first");
      const secondId = await createEmailAccount(USER, "second");
      const chat = await prisma.chat.create({
        data: { emailAccountId: secondId },
      });
      const message = await prisma.chatMessage.create({
        data: {
          chatId: chat.id,
          role: "assistant",
          parts: [{ type: "text", text: "Here is the answer." }],
        },
      });
      const save = (emailAccountId: string) =>
        saveOutputFromChatMessage({
          userId: USER,
          emailAccountId,
          messageId: message.id,
        });

      await expect(save(firstId)).rejects.toThrow("This reply can't be found.");
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        0,
      );

      await save(secondId);
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        1,
      );
    });

    it("a source of another person saves nothing", async () => {
      const ownFile = await createStorageFile(
        await createEmailAccount(USER, "own"),
        "mine.pdf",
      );
      const otherFile = await createStorageFile(
        await createEmailAccount(OTHER_USER, "other"),
        "secret.pdf",
      );
      const save = (...fileIds: string[]) =>
        saveOutputFromMcp({
          userId: USER,
          clientId: undefined,
          title: "T",
          text: "X",
          sources: fileIds.map((fileId) => ({ kind: "file", fileId })),
          logger,
        });

      await expect(save(ownFile.id, otherFile.id)).rejects.toThrow(
        "source 2 (file)",
      );
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        0,
      );

      await save(ownFile.id);
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        1,
      );
    });

    it("saved twice at once with sources: each source once", async () => {
      const emailAccountId = await createEmailAccount(USER, "sources");
      const save = () =>
        saveOutput({
          userId: USER,
          requestKey: "same-request",
          title: "T",
          text: "X",
          appName: null,
          madeAt: new Date("2026-01-01T00:00:00.000Z"),
          sources: [
            emailSource(emailAccountId, "t1"),
            emailSource(emailAccountId, "t2"),
          ],
        });

      // First with no output yet, then with one that is there already.
      for (let round = 0; round < 10; round++) {
        await Promise.all([save(), save()]);
        const rows = await prisma.savedOutput.findMany({
          where: { userId: USER },
          select: {
            sources: { orderBy: { order: "asc" }, select: { threadId: true } },
          },
        });
        expect(rows).toEqual([
          { sources: [{ threadId: "t1" }, { threadId: "t2" }] },
        ]);
        if (round < 5)
          await prisma.savedOutput.deleteMany({ where: { userId: USER } });
      }
    });

    it("the same answer saved twice, also at the same moment, is one output", async () => {
      const save = () =>
        saveOutput({
          userId: USER,
          requestKey: "same-request",
          title: "T",
          text: "X",
          appName: null,
          madeAt: new Date("2026-01-01T00:00:00.000Z"),
          sources: [],
        });

      await save();
      await save();
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        1,
      );

      await prisma.savedOutput.deleteMany({ where: { userId: USER } });
      await Promise.all([save(), save()]);
      expect(await prisma.savedOutput.count({ where: { userId: USER } })).toBe(
        1,
      );
    });

    it("saving one that was deleted brings it back", async () => {
      const output = await saveOutput({
        userId: USER,
        requestKey: "req-restore",
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [],
      });
      await deleteSavedOutput({ userId: USER, outputId: output.id });

      await saveOutput({
        userId: USER,
        requestKey: "req-restore",
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [],
      });

      const row = await prisma.savedOutput.findUnique({
        where: { id: output.id },
        select: { deletedAt: true },
      });
      expect(row?.deletedAt).toBeNull();
    });

    it("an unlinked mailbox: its source says only that it is gone, the others stay", async () => {
      const saved = await saveOneSourceOfEachKind();
      expect(await readSources(saved.outputId)).toEqual([
        expect.objectContaining({ kind: "EMAIL", title: "Invoice" }),
        expect.objectContaining({ kind: "CHAT", title: "#general" }),
        expect.objectContaining({ kind: "FILE", title: "Contract.pdf" }),
      ]);

      await unlinkEmailAccount(saved.mailId);

      expect(await readSources(saved.outputId)).toEqual([
        { kind: "EMAIL", available: false },
        expect.objectContaining({ kind: "CHAT", available: true }),
        expect.objectContaining({ kind: "FILE", available: true }),
      ]);
    });

    it("a gone conversation: its source says only that it is gone, the others stay", async () => {
      const saved = await saveOneSourceOfEachKind();

      await prisma.chatReadConversation.delete({
        where: { id: saved.conversationId },
      });

      expect(await readSources(saved.outputId)).toEqual([
        expect.objectContaining({ kind: "EMAIL", available: true }),
        { kind: "CHAT", available: false },
        expect.objectContaining({ kind: "FILE", available: true }),
      ]);
    });

    it("a deleted file: its source says only that it is gone, the others stay", async () => {
      const saved = await saveOneSourceOfEachKind();

      await prisma.storageFile.update({
        where: { id: saved.fileId },
        data: { deletedAt: new Date() },
      });

      expect(await readSources(saved.outputId)).toEqual([
        expect.objectContaining({ kind: "EMAIL", available: true }),
        expect.objectContaining({ kind: "CHAT", available: true }),
        { kind: "FILE", available: false },
      ]);
    });

    it("Show more skips nothing when the last output shown was deleted meanwhile", async () => {
      // Many share one moment, so the id has to decide between them.
      await prisma.savedOutput.createMany({
        data: Array.from({ length: 120 }, (_, index) => ({
          userId: USER,
          requestKey: `page-${index}`,
          title: `Output ${index}`,
          text: "X",
          madeAt: new Date(Date.UTC(2026, 0, 1 + Math.floor(index / 40))),
        })),
      });
      const all = await prisma.savedOutput.findMany({
        where: { userId: USER },
        orderBy: [{ madeAt: "desc" }, { id: "desc" }],
        select: { id: true },
      });

      const shown: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listSavedOutputs({ userId: USER, cursor });
        shown.push(...page.outputs.map((output) => output.id));
        cursor = page.nextCursor ?? undefined;
        await deleteSavedOutput({ userId: USER, outputId: shown.at(-1)! });
      } while (cursor);

      expect(shown).toEqual(all.map((output) => output.id));
    });

    it("delete, Undo, and gone for good after the daily run", async () => {
      const output = await saveOutput({
        userId: USER,
        requestKey: "req-retention",
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [],
      });

      await deleteSavedOutput({ userId: USER, outputId: output.id });
      await restoreSavedOutput({ userId: USER, outputId: output.id });
      expect(
        (
          await prisma.savedOutput.findUnique({
            where: { id: output.id },
            select: { deletedAt: true },
          })
        )?.deletedAt,
      ).toBeNull();

      await deleteSavedOutput({ userId: USER, outputId: output.id });
      await prisma.savedOutput.update({
        where: { id: output.id },
        data: { deletedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      });

      await enforceSavedOutputRetention({ logger });

      expect(
        await prisma.savedOutput.findUnique({ where: { id: output.id } }),
      ).toBeNull();
    });

    it("clears a source's title and link once its mailbox is gone", async () => {
      const emailAccountId = await createEmailAccount(USER, "clears");
      const output = await saveOutput({
        userId: USER,
        requestKey: "req-clear",
        title: "T",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [
          {
            kind: "EMAIL",
            emailAccountId,
            messageId: "m1",
            threadId: "t1",
            conversationId: null,
            fileId: null,
            title: "Invoice",
            link: `/${emailAccountId}/mail?thread-id=t1`,
          },
        ],
      });

      await unlinkEmailAccount(emailAccountId);
      await enforceSavedOutputRetention({ logger });

      const source = await prisma.savedOutputSource.findFirst({
        where: { savedOutputId: output.id },
      });
      expect(source?.title).toBeNull();
      expect(source?.link).toBeNull();
    });

    it("merging two sign-ins keeps the outputs", async () => {
      const accountId = await createAccount(USER);
      await createEmailAccountForAccount(USER, accountId, "merge-source");

      const output = await saveOutput({
        userId: USER,
        requestKey: "req-merge",
        title: "Keep me",
        text: "X",
        appName: null,
        madeAt: new Date(),
        sources: [],
      });

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId: USER,
        targetUserId: TARGET_USER,
        email: "merge-source@example.com",
        name: "Merged",
        logger,
      });

      expect(result).toBe("full_merge");
      const moved = await getSavedOutput({
        userId: TARGET_USER,
        outputId: output.id,
      });
      expect(moved?.title).toBe("Keep me");
      expect(await prisma.user.findUnique({ where: { id: USER } })).toBeNull();
    });

    it.each([
      { deleted: "neither", kept: "target" },
      { deleted: "source", kept: "target" },
      { deleted: "target", kept: "source" },
      { deleted: "both", kept: "target" },
    ])("both sign-ins saved the same reply, merged: one output stays (deleted: $deleted)", async ({
      deleted,
      kept,
    }) => {
      const accountId = await createAccount(USER);
      await createEmailAccountForAccount(USER, accountId, "merge-both");
      const saveCopy = (userId: string, title: string) =>
        saveOutput({
          userId,
          requestKey: "shared-reply",
          title,
          text: "X",
          appName: null,
          madeAt: new Date(),
          sources: [emailSource(null)],
        });
      const source = await saveCopy(USER, "source");
      const target = await saveCopy(TARGET_USER, "target");
      if (deleted === "source" || deleted === "both")
        await deleteSavedOutput({ userId: USER, outputId: source.id });
      if (deleted === "target" || deleted === "both")
        await deleteSavedOutput({ userId: TARGET_USER, outputId: target.id });

      const result = await mergeAccount({
        sourceAccountId: accountId,
        sourceUserId: USER,
        targetUserId: TARGET_USER,
        email: "merge-both@example.com",
        name: "Merged",
        logger,
      });

      expect(result).toBe("full_merge");
      const rows = await prisma.savedOutput.findMany({
        where: { requestKey: "shared-reply" },
        select: { userId: true, title: true, deletedAt: true },
      });
      expect(rows).toEqual([
        {
          userId: TARGET_USER,
          title: kept,
          deletedAt: deleted === "both" ? expect.any(Date) : null,
        },
      ]);
    });
  },
);

/** Each source stands on a mailbox of its own, so one can go without the others. */
async function saveOneSourceOfEachKind() {
  const mailId = await createEmailAccount(USER, "mail");
  const chatId = await createEmailAccount(USER, "chat");
  const driveId = await createEmailAccount(USER, "drive");
  const conversation = await createChatConversation(chatId);
  const file = await createStorageFile(driveId, "Contract.pdf");

  const output = await saveOutput({
    userId: USER,
    requestKey: "req-availability",
    title: "T",
    text: "X",
    appName: null,
    madeAt: new Date(),
    sources: [
      emailSource(mailId),
      {
        kind: "CHAT",
        emailAccountId: chatId,
        messageId: null,
        threadId: null,
        conversationId: conversation.id,
        fileId: null,
        title: "#general",
        link: "https://chat.example/general",
      },
      {
        kind: "FILE",
        emailAccountId: driveId,
        messageId: null,
        threadId: null,
        conversationId: null,
        fileId: file.id,
        title: "Contract.pdf",
        link: "https://files.example/contract",
      },
    ],
  });

  return {
    outputId: output.id,
    mailId,
    conversationId: conversation.id,
    fileId: file.id,
  };
}

async function readSources(outputId: string) {
  const output = await getSavedOutput({ userId: USER, outputId });
  return output?.sources;
}

function emailSource(emailAccountId: string | null, threadId = "t1") {
  return {
    kind: "EMAIL" as const,
    emailAccountId,
    messageId: `message-of-${threadId}`,
    threadId,
    conversationId: null,
    fileId: null,
    title: "Invoice",
    link: `/${emailAccountId}/mail?thread-id=${threadId}`,
  };
}

async function cleanup() {
  await prisma.savedOutputSource.deleteMany({
    where: { savedOutput: { userId: { in: [USER, OTHER_USER, TARGET_USER] } } },
  });
  await prisma.savedOutput.deleteMany({
    where: { userId: { in: [USER, OTHER_USER, TARGET_USER] } },
  });
  await prisma.chatMessage.deleteMany({
    where: { chat: { emailAccount: { userId: { in: [USER, OTHER_USER] } } } },
  });
  await prisma.chat.deleteMany({
    where: { emailAccount: { userId: { in: [USER, OTHER_USER] } } },
  });
  await prisma.storageFile.deleteMany({
    where: { emailAccount: { userId: { in: [USER, OTHER_USER] } } },
  });
  await prisma.chatReadConversation.deleteMany({
    where: {
      connection: { emailAccount: { userId: { in: [USER, OTHER_USER] } } },
    },
  });
  await prisma.chatReadConnection.deleteMany({
    where: { emailAccount: { userId: { in: [USER, OTHER_USER] } } },
  });
  await prisma.emailAccount.deleteMany({
    where: { userId: { in: [USER, OTHER_USER, TARGET_USER] } },
  });
  await prisma.account.deleteMany({
    where: { userId: { in: [USER, OTHER_USER, TARGET_USER] } },
  });
  await prisma.user.deleteMany({
    where: { id: { in: [USER, OTHER_USER, TARGET_USER] } },
  });
}

let accountCounter = 0;

async function createAccount(userId: string) {
  accountCounter += 1;
  const account = await prisma.account.create({
    data: {
      userId,
      provider: "google",
      providerAccountId: `saved-outputs-account-${accountCounter}`,
    },
  });
  return account.id;
}

async function createEmailAccountForAccount(
  userId: string,
  accountId: string,
  key: string,
) {
  const emailAccount = await prisma.emailAccount.create({
    data: {
      email: `${key}@example.com`,
      userId,
      accountId,
    },
  });
  return emailAccount.id;
}

async function createEmailAccount(userId: string, key: string) {
  const accountId = await createAccount(userId);
  return createEmailAccountForAccount(userId, accountId, key);
}

async function unlinkEmailAccount(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: emailAccountId },
    select: { accountId: true },
  });
  await prisma.account.delete({ where: { id: emailAccount.accountId } });
}

async function createChatConversation(emailAccountId: string) {
  const connection = await prisma.chatReadConnection.create({
    data: {
      emailAccountId,
      provider: "TEAMS",
      workspaceId: "workspace-1",
      scopes: "chat.read",
    },
  });
  return prisma.chatReadConversation.create({
    data: {
      connectionId: connection.id,
      providerConversationId: "conv-1",
      name: "#general",
      kind: "CHANNEL",
    },
  });
}

let fileCounter = 0;

async function createStorageFile(emailAccountId: string, name: string) {
  fileCounter += 1;
  return prisma.storageFile.create({
    data: {
      emailAccountId,
      source: "raven_drive",
      connectionKey: `conn-${fileCounter}`,
      fileId: `file-${fileCounter}`,
      name,
    },
  });
}

import prisma from "@/utils/prisma";
import type {
  ImapStore,
  IndexRow,
  StoredLabel,
  SyncState,
} from "@/utils/imap/store";

type DbRow = Awaited<
  ReturnType<typeof prisma.imapMessageIndex.findFirstOrThrow>
>;

function toRow(row: DbRow): IndexRow {
  return {
    messageId: row.messageId,
    folder: row.folder,
    uidValidity: Number(row.uidValidity),
    uid: row.uid,
    objectId: row.objectId,
    headerMessageId: row.headerMessageId,
    inReplyTo: row.inReplyTo,
    referencesText: row.referencesText,
    threadId: row.threadId,
    subject: row.subject,
    fromText: row.fromText,
    toText: row.toText,
    internalDate: row.internalDate,
    hasAttachment: row.hasAttachment,
    bodyMissing: row.bodyMissing,
  };
}

function toLabel(label: {
  id: string;
  name: string;
  color: unknown;
}): StoredLabel {
  return {
    id: label.id,
    name: label.name,
    color: (label.color as StoredLabel["color"]) ?? null,
  };
}

export function createPrismaStore(emailAccountId: string): ImapStore {
  return {
    async findKnownByHeaderIds(ids) {
      if (ids.length === 0) return [];
      const rows = await prisma.imapMessageIndex.findMany({
        where: {
          emailAccountId,
          OR: [
            { headerMessageId: { in: ids } },
            { inReplyTo: { in: ids } },
            ...ids.map((id) => ({ referencesText: { contains: id } })),
          ],
        },
        select: {
          headerMessageId: true,
          inReplyTo: true,
          referencesText: true,
          threadId: true,
        },
        take: 500,
      });
      return rows.map((r) => ({
        messageId: r.headerMessageId,
        inReplyTo: r.inReplyTo,
        references: r.referencesText,
        threadId: r.threadId,
      }));
    },
    async upsertIndexRows(rows) {
      for (const row of rows) {
        const data = { ...row, uidValidity: BigInt(row.uidValidity) };
        await prisma.imapMessageIndex.upsert({
          where: {
            emailAccountId_messageId: {
              emailAccountId,
              messageId: row.messageId,
            },
          },
          create: { emailAccountId, ...data },
          update: data,
        });
      }
    },
    async mergeThreads(from, into) {
      if (from.length === 0) return;
      await prisma.imapMessageIndex.updateMany({
        where: { emailAccountId, threadId: { in: from } },
        data: { threadId: into },
      });
    },
    async getRow(messageId) {
      const row = await prisma.imapMessageIndex.findUnique({
        where: { emailAccountId_messageId: { emailAccountId, messageId } },
      });
      return row ? toRow(row) : null;
    },
    async getRowsByThread(threadId) {
      const rows = await prisma.imapMessageIndex.findMany({
        where: { emailAccountId, threadId },
        orderBy: { internalDate: "asc" },
      });
      return rows.map(toRow);
    },
    async getRowsByHeaderMessageId(headerMessageId) {
      const rows = await prisma.imapMessageIndex.findMany({
        where: { emailAccountId, headerMessageId },
      });
      return rows.map(toRow);
    },
    async deleteRows(ids) {
      await prisma.imapMessageIndex.deleteMany({
        where: { emailAccountId, messageId: { in: ids } },
      });
    },
    async deleteFolderRows(folder, exceptUidValidity) {
      await prisma.imapMessageIndex.deleteMany({
        where: {
          emailAccountId,
          folder,
          ...(exceptUidValidity === undefined
            ? {}
            : { uidValidity: { not: BigInt(exceptUidValidity) } }),
        },
      });
    },
    async searchIndex(search) {
      const rows = await prisma.imapMessageIndex.findMany({
        where: {
          emailAccountId,
          ...(search.folder ? { folder: search.folder } : {}),
          ...(search.after || search.before
            ? {
                internalDate: {
                  ...(search.after ? { gte: search.after } : {}),
                  ...(search.before ? { lt: search.before } : {}),
                },
              }
            : {}),
          ...(search.from
            ? {
                fromText: {
                  contains: search.from,
                  mode: "insensitive" as const,
                },
              }
            : {}),
          ...(search.text
            ? {
                OR: [
                  {
                    subject: {
                      contains: search.text,
                      mode: "insensitive" as const,
                    },
                  },
                  {
                    fromText: {
                      contains: search.text,
                      mode: "insensitive" as const,
                    },
                  },
                  {
                    toText: {
                      contains: search.text,
                      mode: "insensitive" as const,
                    },
                  },
                ],
              }
            : {}),
        },
        orderBy: { internalDate: "desc" },
        take: search.limit,
      });
      return rows.map(toRow);
    },

    async listLabels() {
      const labels = await prisma.imapLabel.findMany({
        where: { emailAccountId },
        orderBy: { name: "asc" },
      });
      return labels.map(toLabel);
    },
    async createLabel(name, color) {
      const label = await prisma.imapLabel.upsert({
        where: { emailAccountId_name: { emailAccountId, name } },
        create: { emailAccountId, name, color: color ?? undefined },
        update: {},
      });
      return toLabel(label);
    },
    async updateLabel(id, update) {
      await prisma.imapLabel.updateMany({
        where: { id, emailAccountId },
        data: {
          ...(update.name === undefined ? {} : { name: update.name }),
          ...(update.color === undefined
            ? {}
            : { color: update.color ?? undefined }),
        },
      });
    },
    async deleteLabel(id) {
      await prisma.imapLabel.deleteMany({ where: { id, emailAccountId } });
    },
    async addMessageLabels(keys, labelId) {
      const owned = await prisma.imapLabel.findFirst({
        where: { id: labelId, emailAccountId },
        select: { id: true },
      });
      if (!owned) return;
      await prisma.imapMessageLabel.createMany({
        data: keys.map((messageKey) => ({
          emailAccountId,
          messageKey,
          labelId,
        })),
        skipDuplicates: true,
      });
    },
    async removeMessageLabels(keys, labelId) {
      await prisma.imapMessageLabel.deleteMany({
        where: { emailAccountId, labelId, messageKey: { in: keys } },
      });
    },
    async getMessageLabelIds(keys) {
      const rows = await prisma.imapMessageLabel.findMany({
        where: { emailAccountId, messageKey: { in: keys } },
        select: { messageKey: true, labelId: true },
      });
      const out = new Map<string, string[]>(keys.map((k) => [k, []]));
      for (const row of rows) out.get(row.messageKey)?.push(row.labelId);
      return out;
    },
    async getMessageKeysWithLabel(labelId) {
      const rows = await prisma.imapMessageLabel.findMany({
        where: { emailAccountId, labelId },
        select: { messageKey: true },
      });
      return rows.map((r) => r.messageKey);
    },
    async renameMessageKeys(pairs) {
      for (const { from, to } of pairs) {
        const links = await prisma.imapMessageLabel.findMany({
          where: { emailAccountId, messageKey: from },
        });
        if (links.length === 0) continue;
        await prisma.imapMessageLabel.createMany({
          data: links.map((l) => ({
            emailAccountId,
            messageKey: to,
            labelId: l.labelId,
          })),
          skipDuplicates: true,
        });
        await prisma.imapMessageLabel.deleteMany({
          where: { emailAccountId, messageKey: from },
        });
      }
    },

    async markRulesPending(messageIds) {
      if (messageIds.length === 0) return;
      await prisma.imapMessageIndex.updateMany({
        where: { emailAccountId, messageId: { in: messageIds } },
        data: { rulesPending: true, rulesTries: 0 },
      });
    },
    async listRulesPending(limit) {
      const rows = await prisma.imapMessageIndex.findMany({
        where: { emailAccountId, rulesPending: true },
        orderBy: { internalDate: "asc" },
        take: limit,
        select: { messageId: true, rulesTries: true },
      });
      return rows.map((r) => ({ messageId: r.messageId, tries: r.rulesTries }));
    },
    async finishRules(messageId, outcome, maxTries) {
      const where = { emailAccountId, messageId };
      if (outcome === "ran") {
        await prisma.imapMessageIndex.updateMany({
          where,
          data: { rulesPending: false },
        });
        return false;
      }
      const row = await prisma.imapMessageIndex.findFirst({
        where: { ...where, rulesPending: true },
        select: { rulesTries: true },
      });
      if (!row) return false;
      const tries = row.rulesTries + 1;
      const giveUp = tries >= maxTries;
      await prisma.imapMessageIndex.updateMany({
        where,
        data: { rulesTries: tries, ...(giveUp ? { rulesPending: false } : {}) },
      });
      return giveUp;
    },

    async getSyncState() {
      const connection = await prisma.imapConnection.findUnique({
        where: { emailAccountId },
        select: { syncState: true },
      });
      return (connection?.syncState as SyncState | null) ?? null;
    },
    async setSyncState(state) {
      await prisma.imapConnection.update({
        where: { emailAccountId },
        data: { syncState: state, lastSyncAt: new Date() },
      });
    },
  };
}

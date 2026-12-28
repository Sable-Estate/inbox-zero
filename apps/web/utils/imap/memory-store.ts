import type { ThreadHeaders } from "@/utils/imap/threading";
import { parseMessageIdList } from "@/utils/imap/threading";
import type {
  ImapStore,
  IndexRow,
  IndexSearch,
  StoredLabel,
  SyncState,
} from "@/utils/imap/store";

/** The same contract as the database store, kept in memory for tests. */
export function createMemoryStore(): ImapStore & {
  rows: Map<string, IndexRow>;
  pending: Map<string, number>;
} {
  const pending = new Map<string, number>();
  const rows = new Map<string, IndexRow>();
  const labels = new Map<string, StoredLabel>();
  const links = new Set<string>();
  let state: SyncState | null = null;
  let counter = 0;
  const linkKey = (key: string, label: string) => `${key}\u0000${label}`;

  return {
    rows,
    pending,
    async markRulesPending(ids) {
      for (const id of ids) if (rows.has(id)) pending.set(id, 0);
    },
    async listRulesPending(limit) {
      return [...pending.entries()]
        .map(([messageId, tries]) => ({ messageId, tries }))
        .sort(
          (a, b) =>
            (rows.get(a.messageId)?.internalDate.getTime() ?? 0) -
            (rows.get(b.messageId)?.internalDate.getTime() ?? 0),
        )
        .slice(0, limit);
    },
    async finishRules(id, outcome, maxTries) {
      const tries = pending.get(id);
      if (tries === undefined) return false;
      if (outcome === "ran" || tries + 1 >= maxTries) {
        pending.delete(id);
        return outcome === "failed";
      }
      pending.set(id, tries + 1);
      return false;
    },
    async findKnownByHeaderIds(ids) {
      const wanted = new Set(ids);
      const out: Array<ThreadHeaders & { threadId: string }> = [];
      for (const row of rows.values()) {
        const mentioned = [
          row.headerMessageId,
          ...parseMessageIdList(row.inReplyTo),
          ...parseMessageIdList(row.referencesText),
        ];
        if (mentioned.some((id) => id && wanted.has(id))) {
          out.push({
            messageId: row.headerMessageId,
            inReplyTo: row.inReplyTo,
            references: row.referencesText,
            threadId: row.threadId,
          });
        }
      }
      return out;
    },
    async upsertIndexRows(input) {
      for (const row of input) rows.set(row.messageId, row);
    },
    async mergeThreads(from, into) {
      for (const row of rows.values()) {
        if (from.includes(row.threadId)) row.threadId = into;
      }
    },
    async getRow(messageId) {
      return rows.get(messageId) ?? null;
    },
    async getRowsByThread(threadId) {
      return [...rows.values()]
        .filter((r) => r.threadId === threadId)
        .sort((a, b) => a.internalDate.getTime() - b.internalDate.getTime());
    },
    async getRowsByHeaderMessageId(headerMessageId) {
      return [...rows.values()].filter(
        (r) => r.headerMessageId === headerMessageId,
      );
    },
    async deleteRows(ids) {
      for (const id of ids) {
        rows.delete(id);
        pending.delete(id);
      }
    },
    async deleteFolderRows(folder, exceptUidValidity) {
      for (const [id, row] of rows) {
        if (row.folder === folder && row.uidValidity !== exceptUidValidity) {
          rows.delete(id);
          pending.delete(id);
        }
      }
    },
    async searchIndex(search: IndexSearch) {
      const needle = search.text?.toLowerCase();
      const from = search.from?.toLowerCase();
      return [...rows.values()]
        .filter((r) => !search.folder || r.folder === search.folder)
        .filter(
          (r) =>
            !needle ||
            `${r.subject} ${r.fromText} ${r.toText}`
              .toLowerCase()
              .includes(needle),
        )
        .filter((r) => !from || r.fromText.toLowerCase().includes(from))
        .filter((r) => !search.after || r.internalDate >= search.after)
        .filter((r) => !search.before || r.internalDate < search.before)
        .sort((a, b) => b.internalDate.getTime() - a.internalDate.getTime())
        .slice(0, search.limit);
    },
    async listLabels() {
      return [...labels.values()];
    },
    async createLabel(name, color = null) {
      const existing = [...labels.values()].find((l) => l.name === name);
      if (existing) return existing;
      counter += 1;
      const label = { id: `label${counter}`, name, color };
      labels.set(label.id, label);
      return label;
    },
    async updateLabel(id, update) {
      const label = labels.get(id);
      if (!label) return;
      if (update.name !== undefined) label.name = update.name;
      if (update.color !== undefined) label.color = update.color;
    },
    async deleteLabel(id) {
      labels.delete(id);
      for (const key of [...links])
        if (key.endsWith(`\u0000${id}`)) links.delete(key);
    },
    async addMessageLabels(keys, labelId) {
      for (const key of keys) links.add(linkKey(key, labelId));
    },
    async removeMessageLabels(keys, labelId) {
      for (const key of keys) links.delete(linkKey(key, labelId));
    },
    async getMessageLabelIds(keys) {
      const out = new Map<string, string[]>();
      for (const key of keys) {
        out.set(
          key,
          [...labels.keys()].filter((id) => links.has(linkKey(key, id))),
        );
      }
      return out;
    },
    async getMessageKeysWithLabel(labelId) {
      return [...links]
        .filter((k) => k.endsWith(`\u0000${labelId}`))
        .map((k) => k.split("\u0000")[0] as string);
    },
    async renameMessageKeys(pairs) {
      for (const { from, to } of pairs) {
        for (const key of [...links]) {
          const [k, label] = key.split("\u0000");
          if (k === from) {
            links.delete(key);
            links.add(linkKey(to, label as string));
          }
        }
      }
    },
    async getSyncState() {
      return state;
    },
    async setSyncState(next) {
      state = next;
    },
  };
}

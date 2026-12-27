/**
 * A tiny in-memory stand-in for the Prisma models the read-only chat
 * connection uses. It exists so tests can assert behaviour — cross-account
 * isolation, disconnect really deleting rows, idempotent upserts — instead of
 * asserting that a mock was called with particular arguments.
 *
 * Only the query shapes `utils/messaging/chat-read` actually issues are
 * supported; anything else throws rather than silently returning everything.
 */

export type Row = Record<string, unknown>;

type Store = {
  chatReadConnection: Row[];
  chatReadConversation: Row[];
  chatReadMessage: Row[];
  messagingChannel: Row[];
  emailAccount: Row[];
  account: Row[];
};

const RELATION_TARGET: Record<string, keyof Store> = {
  connection: "chatReadConnection",
  conversation: "chatReadConversation",
  account: "account",
};

/** One-to-many includes: the messages of a conversation, newest first when asked. */
const RELATION_LIST: Record<
  string,
  { target: keyof Store; foreignKey: string }
> = {
  messages: { target: "chatReadMessage", foreignKey: "conversationId" },
};

/** Column defaults from the Prisma schema, so a created row reads like a real one. */
const MODEL_DEFAULTS: Record<keyof Store, Row> = {
  chatReadConnection: {
    isConnected: true,
    leaseOwner: null,
    leaseUntil: null,
    lastSlackRunAt: null,
  },
  chatReadConversation: {
    unreadCount: 0,
    isOpen: false,
    webUrl: null,
    pendingFetch: false,
    readFrom: null,
    readUntil: null,
    syncedAt: null,
    lastMessageAt: null,
  },
  chatReadMessage: { isRead: false },
  messagingChannel: { isConnected: true },
  emailAccount: {},
  account: {},
};

let idCounter = 0;
const nextId = () => `id_${++idCounter}`;

export function createMemoryChatReadPrisma(seed: Partial<Store> = {}) {
  const store: Store = {
    chatReadConnection: [],
    chatReadConversation: [],
    chatReadMessage: [],
    messagingChannel: [],
    emailAccount: [],
    account: [],
    ...seed,
  };

  const matches = (row: Row, where: Row | undefined): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, condition]) => {
      if (key === "AND") {
        return (condition as Row[]).every((clause) => matches(row, clause));
      }
      if (key === "OR") {
        return (condition as Row[]).some((clause) => matches(row, clause));
      }
      if (key.includes("_") && isPlainObject(condition)) {
        // A compound unique key such as connectionId_providerMessageId.
        return Object.entries(condition).every(
          ([field, value]) => row[field] === value,
        );
      }
      if (key in RELATION_TARGET) {
        const related = relatedRow(row, key, store);
        return matches(related ?? {}, condition as Row);
      }
      return matchesField(row[key], condition);
    });
  };

  const project = (row: Row, args: { select?: Row; include?: Row }) => {
    if (args.select) {
      const out: Row = {};
      for (const key of Object.keys(args.select)) {
        const nested = (args.select as Row)[key];
        if (
          key in RELATION_TARGET &&
          typeof nested === "object" &&
          nested !== null
        ) {
          const related = relatedRow(row, key, store);
          out[key] = related
            ? project(related, nested as { select?: Row; include?: Row })
            : null;
        } else {
          out[key] = row[key];
        }
      }
      return out;
    }
    const out = { ...row };
    for (const key of Object.keys(args.include ?? {})) {
      const nested = (args.include as Row)[key];
      if (key in RELATION_LIST) {
        const { target, foreignKey } = RELATION_LIST[key];
        const listArgs = (nested ?? {}) as {
          where?: Row;
          orderBy?: Row | Row[];
          take?: number;
          select?: Row;
          include?: Row;
        };
        let list = store[target].filter(
          (candidate) =>
            candidate[foreignKey] === row.id &&
            matches(candidate, listArgs.where),
        );
        if (listArgs.orderBy) list = sortRows(list, listArgs.orderBy);
        if (typeof listArgs.take === "number")
          list = list.slice(0, listArgs.take);
        out[key] = list.map((candidate) => project(candidate, listArgs));
        continue;
      }
      const related = relatedRow(row, key, store);
      out[key] = related
        ? typeof nested === "object" &&
          nested !== null &&
          !Array.isArray(nested)
          ? project(related, nested as { select?: Row; include?: Row })
          : related
        : null;
    }
    return out;
  };

  const model = (name: keyof Store, uniqueKeys: string[][]) => ({
    findMany: async (
      args: {
        where?: Row;
        orderBy?: Row | Row[];
        take?: number;
        select?: Row;
        include?: Row;
      } = {},
    ) => {
      let rows = store[name].filter((row) => matches(row, args.where));
      if (args.orderBy) rows = sortRows(rows, args.orderBy);
      if (typeof args.take === "number") rows = rows.slice(0, args.take);
      return rows.map((row) => project(row, args));
    },

    findFirst: async (
      args: {
        where?: Row;
        orderBy?: Row | Row[];
        select?: Row;
        include?: Row;
      } = {},
    ) => {
      let rows = store[name].filter((candidate) =>
        matches(candidate, args.where),
      );
      if (args.orderBy) rows = sortRows(rows, args.orderBy);
      const row = rows[0];
      return row ? project(row, args) : null;
    },

    findUnique: async (args: { where: Row; select?: Row; include?: Row }) => {
      const row = store[name].find((candidate) =>
        uniqueKeys.some((keys) => matchesUnique(candidate, args.where, keys)),
      );
      return row ? project(row, args) : null;
    },

    create: async (args: { data: Row; select?: Row; include?: Row }) => {
      const row = {
        id: nextId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        ...MODEL_DEFAULTS[name],
        ...args.data,
      };
      store[name].push(row);
      return project(row, args);
    },

    update: async (args: {
      where: Row;
      data: Row;
      select?: Row;
      include?: Row;
    }) => {
      const row = store[name].find(
        (candidate) =>
          uniqueKeys.some((keys) =>
            matchesUnique(candidate, args.where, keys),
          ) || matches(candidate, args.where),
      );
      if (!row) throw new Error(`${name}.update: row not found`);
      applyData(row, args.data);
      return project(row, args);
    },

    count: async (args: { where?: Row } = {}) =>
      store[name].filter((row) => matches(row, args.where)).length,

    updateMany: async (args: { where?: Row; data: Row }) => {
      const rows = store[name].filter((row) => matches(row, args.where));
      for (const row of rows) applyData(row, args.data);
      return { count: rows.length };
    },

    upsert: async (args: {
      where: Row;
      create: Row;
      update: Row;
      select?: Row;
      include?: Row;
    }) => {
      const existing = store[name].find((candidate) =>
        uniqueKeys.some((keys) => matchesUnique(candidate, args.where, keys)),
      );
      if (existing) {
        applyData(existing, args.update);
        return project(existing, args);
      }
      const row = {
        id: nextId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        ...MODEL_DEFAULTS[name],
        ...args.create,
      };
      store[name].push(row);
      return project(row, args);
    },

    delete: async (args: { where: Row }) => {
      const index = store[name].findIndex(
        (candidate) =>
          matchesUnique(candidate, args.where, ["id"]) ||
          matches(candidate, args.where),
      );
      if (index === -1) throw new Error(`${name}.delete: row not found`);
      return store[name].splice(index, 1)[0];
    },

    groupBy: async (args: { by: string[]; where?: Row }) => {
      const groups = new Map<string, Row[]>();
      for (const row of store[name].filter((r) => matches(r, args.where))) {
        const key = JSON.stringify(args.by.map((field) => row[field]));
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      return [...groups.values()].map((rows) => ({
        ...Object.fromEntries(args.by.map((field) => [field, rows[0][field]])),
        _count: { _all: rows.length },
        _max: {
          sentAt: rows.reduce<Date | null>(
            (latest, row) =>
              !latest || (row.sentAt as Date) > latest
                ? (row.sentAt as Date)
                : latest,
            null,
          ),
        },
      }));
    },

    deleteMany: async (args: { where?: Row } = {}) => {
      const before = store[name].length;
      store[name] = store[name].filter((row) => !matches(row, args.where));
      return { count: before - store[name].length };
    },
  });

  return {
    __store: store,
    /**
     * Stands in for `recomputeUnreadCount`'s raw `UPDATE ... SET x = (SELECT
     * COUNT...)` — the only raw query this module issues. The in-memory
     * store has no SQL to parse, so this recognises that one shape by its
     * text and recomputes the count directly instead.
     */
    /** Only the row lock of `recomputeUnreadCount`; one process needs none. */
    $queryRaw: async (strings: TemplateStringsArray) => {
      if (!strings.join("?").includes("FOR NO KEY UPDATE")) {
        throw new Error("memory prisma: unsupported raw query");
      }
      return [];
    },
    $transaction: (steps: Promise<unknown>[]) => Promise.all(steps),
    $executeRaw: async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = strings.join("?");
      if (
        !(sql.includes('"ChatReadConversation"') && sql.includes("unreadCount"))
      ) {
        throw new Error(
          "memory prisma: unsupported raw query (extend the double rather than guessing)",
        );
      }
      const conversationId = values[0] as string;
      const row = store.chatReadConversation.find(
        (candidate) => candidate.id === conversationId,
      );
      if (!row) return 0;
      row.unreadCount = store.chatReadMessage.filter(
        (message) =>
          message.conversationId === conversationId && message.isRead === false,
      ).length;
      row.updatedAt = new Date();
      return 1;
    },
    chatReadConnection: model("chatReadConnection", [
      ["id"],
      ["emailAccountId", "provider"],
    ]),
    chatReadConversation: model("chatReadConversation", [
      ["id"],
      ["connectionId", "providerConversationId"],
    ]),
    chatReadMessage: model("chatReadMessage", [
      ["id"],
      ["connectionId", "providerMessageId"],
    ]),
    messagingChannel: model("messagingChannel", [
      ["id"],
      ["emailAccountId", "provider", "teamId"],
    ]),
    emailAccount: model("emailAccount", [["id"]]),
    account: model("account", [["id"]]),
  };
}

export type MemoryChatReadPrisma = ReturnType<
  typeof createMemoryChatReadPrisma
>;

/** Serializes every row so a test can compare a table byte-for-byte. */
export function snapshotStore(store: Store, name: keyof Store): string {
  return JSON.stringify(
    store[name].map((row) =>
      Object.fromEntries(
        Object.entries(row).sort(([a], [b]) => a.localeCompare(b)),
      ),
    ),
  );
}

function relatedRow(row: Row, key: string, store: Store): Row | undefined {
  const target = RELATION_TARGET[key];
  if (!target) return;
  const foreignKey = `${key}Id`;
  return store[target].find((candidate) => candidate.id === row[foreignKey]);
}

function matchesUnique(row: Row, where: Row, keys: string[]): boolean {
  const compoundKey = keys.length > 1 ? keys.join("_") : null;
  if (compoundKey && where[compoundKey]) {
    const compound = where[compoundKey] as Row;
    return keys.every((key) => row[key] === compound[key]);
  }
  return keys.every((key) => key in where && row[key] === where[key]);
}

function matchesField(value: unknown, condition: unknown): boolean {
  if (condition === null) return value === null || value === undefined;
  if (condition === undefined) return value === undefined;
  if (
    typeof condition === "object" &&
    !(condition instanceof Date) &&
    !Array.isArray(condition)
  ) {
    return Object.entries(condition as Row).every(([operator, operand]) => {
      switch (operator) {
        // `mode` modifies `contains`; the case below already reads it.
        case "mode":
          return true;
        case "in":
          return (operand as unknown[]).includes(value);
        case "not":
          return operand === null
            ? value !== null && value !== undefined
            : value !== operand;
        case "notIn":
          return !(operand as unknown[]).includes(value);
        case "contains":
          return compareText(
            String(value ?? ""),
            String(operand),
            (condition as Row).mode === "insensitive",
          );
        case "gte":
          return compareDates(value, operand) >= 0;
        case "lte":
          return compareDates(value, operand) <= 0;
        case "gt":
          return compareDates(value, operand) > 0;
        case "lt":
          return compareDates(value, operand) < 0;
        default:
          throw new Error(
            `memory prisma: unsupported operator "${operator}" (extend the double rather than guessing)`,
          );
      }
    });
  }
  if (value instanceof Date && condition instanceof Date) {
    return value.getTime() === condition.getTime();
  }
  return value === condition;
}

function compareText(haystack: string, needle: string, insensitive: boolean) {
  const a = insensitive ? haystack.toLowerCase() : haystack;
  const b = insensitive ? needle.toLowerCase() : needle;
  return a.includes(b);
}

/** Despite the name, this compares whatever `sortRows` and the `gte`/`lte`/`gt`/`lt` operators are given: dates, numbers, or (for cursor tie-breaks on id) strings. */
function compareDates(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const left = a instanceof Date ? a.getTime() : Number(a);
  const right = b instanceof Date ? b.getTime() : Number(b);
  return left - right;
}

function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (
      typeof value === "object" &&
      value !== null &&
      "increment" in (value as Row)
    ) {
      row[key] = Number(row[key] ?? 0) + Number((value as Row).increment);
    } else {
      row[key] = value;
    }
  }
  row.updatedAt = new Date();
}

function sortRows(rows: Row[], orderBy: Row | Row[]): Row[] {
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((left, right) => {
    for (const clause of clauses) {
      for (const [key, direction] of Object.entries(clause)) {
        const order =
          typeof direction === "object" && direction !== null
            ? ((direction as Row).sort as string)
            : (direction as string);
        const comparison = compareDates(
          normalize(left[key]),
          normalize(right[key]),
        );
        if (comparison !== 0)
          return order === "desc" ? -comparison : comparison;
      }
    }
    return 0;
  });
}

function normalize(value: unknown): unknown {
  if (value === null || value === undefined) return 0;
  return value;
}

function isPlainObject(value: unknown): value is Row {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Date) &&
    !Array.isArray(value)
  );
}

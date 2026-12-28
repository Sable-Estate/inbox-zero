import { Prisma } from "@/generated/prisma/client";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";

type Row = {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  clientMutationId: string;
  payloadHash: string;
  status: EmailSendOperationStatus;
  processingStartedAt: Date;
  result: unknown;
  emailAccountId: string;
};

type Where = Record<string, unknown>;

/**
 * An in-memory stand-in for the `emailSendOperation` table of a mocked Prisma
 * client: the unique key, conditional `updateMany`/`deleteMany` and the
 * filters the send code uses behave as in Postgres.
 */
export function createEmailSendOperationStore() {
  const rows: Row[] = [];
  let next = 1;

  const matches = (row: Row, where: Where = {}): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === "emailAccountId_clientMutationId") {
        const keyWhere = condition as Where;
        return (
          row.emailAccountId === keyWhere.emailAccountId &&
          row.clientMutationId === keyWhere.clientMutationId
        );
      }
      const value = row[key as keyof Row];
      if (condition instanceof Date)
        return value instanceof Date && value.getTime() === condition.getTime();
      if (condition && typeof condition === "object") {
        const filter = condition as {
          in?: unknown[];
          lte?: Date;
          gt?: Date;
        };
        if (filter.in) return filter.in.includes(value);
        if (filter.lte)
          return (
            value instanceof Date && value.getTime() <= filter.lte.getTime()
          );
        if (filter.gt)
          return value instanceof Date && value.getTime() > filter.gt.getTime();
      }
      return value === condition;
    });

  const apply = (row: Row, data: Partial<Row>) => {
    Object.assign(row, data, { updatedAt: new Date() });
  };

  const copy = (row: Row | undefined) => (row ? structuredClone(row) : null);

  const store = {
    rows,
    findUnique: async ({ where }: { where: Where }) =>
      copy(rows.find((row) => matches(row, where))),
    findFirst: async ({ where }: { where: Where }) =>
      copy(rows.find((row) => matches(row, where))),
    create: async ({ data }: { data: Partial<Row> }) => {
      if (
        rows.some(
          (row) =>
            row.emailAccountId === data.emailAccountId &&
            row.clientMutationId === data.clientMutationId,
        )
      ) {
        throw new Prisma.PrismaClientKnownRequestError("Unique constraint", {
          code: "P2002",
          clientVersion: "test",
          meta: { target: ["emailAccountId", "clientMutationId"] },
        });
      }
      const now = new Date();
      const row: Row = {
        id: `operation-${next++}`,
        createdAt: now,
        updatedAt: now,
        status: EmailSendOperationStatus.PROCESSING,
        processingStartedAt: now,
        result: null,
        clientMutationId: "",
        payloadHash: "",
        emailAccountId: "",
        ...data,
      };
      rows.push(row);
      return copy(row);
    },
    update: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
      const row = rows.find((candidate) => matches(candidate, where));
      if (!row) throw new Error("Record to update not found");
      apply(row, data);
      return copy(row);
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Where;
      data: Partial<Row>;
    }) => {
      const found = rows.filter((row) => matches(row, where));
      for (const row of found) apply(row, data);
      return { count: found.length };
    },
    deleteMany: async ({ where }: { where: Where }) => {
      let count = 0;
      for (let index = rows.length - 1; index >= 0; index--) {
        if (matches(rows[index], where)) {
          rows.splice(index, 1);
          count++;
        }
      }
      return { count };
    },
  };
  return store;
}

/** Points the mocked client's `emailSendOperation` methods at a fresh store. */
export function mockEmailSendOperationStore(prisma: {
  emailSendOperation: Record<
    string,
    { mockImplementation: (fn: never) => unknown }
  >;
}) {
  const store = createEmailSendOperationStore();
  for (const method of [
    "findUnique",
    "findFirst",
    "create",
    "update",
    "updateMany",
    "deleteMany",
  ] as const) {
    prisma.emailSendOperation[method].mockImplementation(
      store[method] as never,
    );
  }
  return store;
}

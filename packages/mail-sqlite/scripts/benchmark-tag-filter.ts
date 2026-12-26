// First page of the inbox with and without the tag filter, 50,000 made-up
// emails of which 2,000 are tagged (a conversation of the tagged ones has one
// untagged reply in the inbox). Run from the repository root:
// pnpm exec tsx packages/mail-sqlite/scripts/benchmark-tag-filter.ts
import { performance } from "node:perf_hooks";
import { createNodeSqliteDriver } from "../src/node-sqlite";
import { createSqliteMailStore } from "../src/store";

const TOTAL = Number(process.env.MAIL_BENCH_COUNT ?? 50_000);
const RUNS = Number(process.env.MAIL_BENCH_RUNS ?? 21);
const TAGGED = Number(process.env.MAIL_BENCH_TAGGED ?? 2000);

async function main() {
  const driver = createNodeSqliteDriver();
  const store = await createSqliteMailStore(driver, {
    runtime: {
      randomId: () => "benchmark-id",
      async sha256(bytes) {
        const { createHash } = await import("node:crypto");
        return new Uint8Array(createHash("sha256").update(bytes).digest());
      },
    },
  });
  await store.ensureAccount({
    accountId: "benchmark",
    provider: "google",
    generation: "g1",
  });
  await driver.write((tx) =>
    tx.execute(
      `WITH RECURSIVE nums(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM nums WHERE i < ?)
      INSERT INTO effective_messages(account_id,message_id,conversation_id,subject,preview,from_address,to_json,received_at_ms,read,starred,folder_id,label_ids_json,category_ids_json,roles_json,in_inbox,in_sent,in_draft,in_trash,in_spam,has_attachments,pending_operation_ids_json)
      SELECT 'benchmark','m'||i,'c'||i,'Subject '||i,'Preview','sender@example.com','[]',i,i%2,0,'inbox','[]','[]','["inbox"]',1,0,0,0,0,0,'[]' FROM nums`,
      [TOTAL],
    ),
  );
  // every 25th email is tagged: ids spread over the whole mailbox
  const step = Math.floor(TOTAL / TAGGED);
  const ids = Array.from({ length: TAGGED }, (_, i) => `m${(i + 1) * step}`);
  const base = {
    accountIds: ["benchmark"],
    order: "newest_first" as const,
    pageSize: 25,
    after: null,
  };
  const inbox = { kind: "role" as const, role: "inbox" as const };
  const withoutFilter = { ...base, predicate: inbox };
  const withFilter = {
    ...base,
    predicate: {
      kind: "all" as const,
      predicates: [
        inbox,
        {
          kind: "not" as const,
          predicate: {
            kind: "no_matching_message" as const,
            predicate: { kind: "message" as const, ids },
          },
        },
      ],
    },
  };
  for (const [name, query] of [
    ["without filter", withoutFilter],
    ["with tag filter", withFilter],
  ] as const) {
    const samples: number[] = [];
    let page = 0;
    for (let run = 0; run < RUNS; run++) {
      const started = performance.now();
      const result = await store.readMailboxView(query);
      samples.push(performance.now() - started);
      page = result.view.conversations.length;
    }
    const warm = samples.slice(1).sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        name,
        emails: TOTAL,
        tagged: TAGGED,
        rowsOnFirstPage: page,
        coldMs: Math.round(samples[0] * 10) / 10,
        warmMedianMs: Math.round(warm[Math.floor(warm.length / 2)] * 10) / 10,
        warmP95Ms: Math.round(warm[Math.floor(warm.length * 0.95)] * 10) / 10,
      }),
    );
  }
  await store.close();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

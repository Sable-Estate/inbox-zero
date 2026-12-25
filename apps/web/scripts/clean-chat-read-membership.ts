/**
 * One-off clean-up: removes stored Slack conversations and messages whose owner
 * is not a member of the conversation.
 *
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts --dry-run
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts --after <connectionId>
 *
 * The dry run prints counts only. A run that stops early prints the last
 * connection it finished; pass it to --after to continue.
 */
import "dotenv/config";
import { cleanChatReadMembership } from "@/utils/messaging/chat-read/membership-cleanup";
import { createScopedLogger } from "@/utils/logger";

async function main() {
  const args = process.argv.slice(2);
  const afterIndex = args.indexOf("--after");
  const counts = await cleanChatReadMembership({
    dryRun: args.includes("--dry-run"),
    afterConnectionId: afterIndex >= 0 ? (args[afterIndex + 1] ?? null) : null,
    logger: createScopedLogger("clean-chat-read-membership"),
  });
  console.log(
    JSON.stringify({ dryRun: args.includes("--dry-run"), ...counts }),
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());

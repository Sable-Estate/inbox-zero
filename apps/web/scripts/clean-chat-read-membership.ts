/**
 * One-off clean-up: removes stored Slack conversations and messages whose owner
 * is not a member of the conversation.
 *
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts --dry-run
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts
 *   pnpm --filter inbox-zero-ai exec tsx scripts/clean-chat-read-membership.ts --after <connectionId>
 *
 * The dry run prints counts only. A run that stops early prints the last
 * connection before any it skipped, and lists the skipped connection ids; pass
 * it to --after to continue, which tries the skipped ones again.
 */
import "dotenv/config";
import {
  cleanChatReadMembership,
  parseMembershipCleanupArgs,
} from "@/utils/messaging/chat-read/membership-cleanup";
import { createScopedLogger } from "@/utils/logger";

async function main() {
  const parsed = parseMembershipCleanupArgs(process.argv.slice(2));
  if ("usage" in parsed) {
    console.error(parsed.usage);
    process.exitCode = 1;
    return;
  }
  const counts = await cleanChatReadMembership({
    ...parsed,
    logger: createScopedLogger("clean-chat-read-membership"),
  });
  console.log(JSON.stringify({ dryRun: parsed.dryRun, ...counts }));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => process.exit());

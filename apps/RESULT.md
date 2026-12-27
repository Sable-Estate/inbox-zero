# RESULT
Helper agents used: 0.

## Fixed
- HIGH 1: `run.ts` now passes the mailbox address (`account.email`) as `userEmail`, so Redis marks (`message-done:`, `message-moved-in:`) are read under the key the webhook writes.
- Test: `__tests__/db/mail-daily-check.test.ts` now seeds the user's sign-in address different from the mailbox address (`owner-<id>@...`). The existing mark assertions in "counts each message once..." then fail with the old code and pass with the fix.

## Not verified
- No Postgres here, so the DB test was NOT run (neither red nor green). Biome format/check was run on both files.

## Not fixed (MEDIUM/LOW)
- M1 `countFromDatabase` peers query unchunked (>~16k messages/day exceeds bind limit) and not isolated; fix by chunking and marking notChecked.
- M2 moved-in mark exists only for mail moved after deploy; no Outlook equivalent; old mail may be counted missed and saved.
- L1 15-minute window overlap double-counts a missed message.
- L2 two ExecutedRules same message/rule/type/recipients count as sentTwice regardless of content.

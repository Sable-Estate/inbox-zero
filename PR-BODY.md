# Raven Drive on/off and automatic provisioning

Job J261225-021

Requirement R6A65D4

## Plan

- Add an additive Prisma migration and `User.ravenDriveEnabled Boolean @default(true)` as the single stored choice. Add a user-level server action and Zod input to change it. Turning it on schedules the same provisioning job; turning it off only changes the stored choice and hides personal-drive listings, without deleting anything.
- Move personal account/space provisioning into `utils/mcp/drive-provisioning.ts`. Accepting an invitation and automatic joining schedule it after membership synchronization. The storage-sync cron sweeps eligible organization members who do not yet have a confirmed drive account. Failures are logged and captured but do not reject sign-up/join, and a later sweep retries them.
- The job resolves the member and primary address, skips opted-out users and users without an organization, and uses `checkDriveAccountMatch` for address lookup. It creates a missing drive account and personal space at the standard quota, stores the confirmed account id, and is safe to run concurrently or repeatedly through a per-user database advisory lock plus existence checks. The same made-up drive server tests account creation, space creation, duplicate runs, concurrent runs, retries, opt-out/opt-in, no-organization behavior, and rejected address matches.
- `listDriveFilesForMcp` and `listDriveSpacesForMcp` only read existing state. They make no account/space creation calls: opted-out users receive empty lists with a message that Raven Drive can be added; eligible users awaiting setup receive empty lists with a being-set-up message. Turning the choice off later follows the same empty-list behavior.
- Tests will be written and run failing first for the new job, server action, list behavior, membership scheduling, and sweep. Validation is the required focused Vitest command, Biome on changed files, changed-file type/build validation, and `git diff --check`.

## Risks

- Concurrent first runs could duplicate provider resources; use a database advisory lock and re-check persisted/provider state inside it.
- Missing configuration or provider failures must remain non-blocking and observable, with the sweep providing retry.
- Existing users default to enabled so the sweep backfills them, while an explicit opt-out must remain authoritative on every path.
- Team-space behavior and upload/move/share code must remain unchanged.

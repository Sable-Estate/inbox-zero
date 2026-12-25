# From is a choice in a reply

A reply stays in the mailbox that received the email ("home"). Changing From
sets `values.sendFrom` in the open form; the server copies the home draft into
the chosen mailbox and sends from it at the moment the letter leaves.

## Plan

Home = the mailbox that received the email (`useAccount().emailAccountId`).
Sender = `values.sendFrom?.emailAccountId ?? home`.

| Hook / request | Value |
|---|---|
| `useLocalReplyDraft`, `useReplyDraftPersistence` | home |
| `useComposeDraft`, provider autosave, `saveComposeDraftAction` | home (no `sendFrom`; `from` only when no `sendFrom`) |
| `useComposeDraftAttachments`, `useComposeAttachments`, Raven Drive picker/uploads | home |
| Contact search, own-address filter | home (sender's address also excluded) |
| `useComposeSend`: `queueReaderEmail`, `scheduleEmailAction`, outbox, undo | home holds; letter carries `sendFrom` |
| Signature, aliases, signature list | sender (loaded inside the open form, `useReplySender`) |
| Picker value, reply-all recipient rule | sender |

| Failure | Status | Home draft | Local record | Person sees |
|---|---|---|---|---|
| Mailbox disconnected (account list) | Send stops | kept | kept | "Sign in to <address> again to send from it." |
| Mailbox unlinked | Send stops | kept | kept | "The mailbox you chose … is no longer linked. Choose another From." |
| Sign-in expired when the letter leaves | failed | kept | kept, new `requestId`, no `deliveryPath` | same sign-in line; reply is there again |
| Copy or file failure | failed | kept | kept, new request | server line (translated) |
| Older tab owns the engine | nothing sent | kept | kept | "Reload your other tabs, then send again." |
| Stop between `createDraft` and `onCreated` | uncertain/retry | kept | cleared on uncertain | "may have been sent. Check Sent in <address>" (one unsent copy can remain in the chosen mailbox) |
| Offline | queued | kept | kept until settled | queued toast; leaves from the chosen mailbox later |

## Notes for the reader
- Outlook files above 3 MB use an upload session, and a reply draft whose set-up failed is deleted, for every caller.
- A stop between `createDraft` and `onCreated` can still leave one unsent copy in the chosen mailbox.
- Not in this change: forwards from another mailbox; an alias on an Outlook copy.
- A chosen mailbox that is unlinked leaves the picker without that option; Send says to choose another From.

# The Raven Elite viewer

One screen that AI apps show to people: inline in the conversation as a small card, or full screen with all five places. It follows the MCP Apps standard, so Claude, ChatGPT and any other host with the `ui` extension show the same file. A host without the extension gets the text answers of the tools and nothing breaks.

## How it is built

- **Source:** `packages/raven-viewer` (React, esbuild, tests). It imports nothing from other packages or apps of this repository, except types of `apps/web/utils/mcp/mail-client-contract.ts`; `test/imports.test.ts` proves it. Its data comes only from tool results and from tools it calls through the host. It has no network call of its own and asks for no outside address (`connectDomains` and `resourceDomains` are empty).
- **Build:** `node scripts/build-mcp-app.mjs` in `apps/web` calls `apps/web/mcp-app/build.mjs`, which writes `apps/web/generated/mcp-app/mail.html` and `manifest.json` (`sendFlow: "two-call"`). It runs in `pnpm build`, in `build:ci` and in the image build. The address in the manifest, `ui://raven/viewer-<hash>.html`, holds the hash of the file, so an app never shows an old copy. The file must stay under 600 KB; the build fails above that.
- **Server:** `utils/mcp/viewer.ts` registers `open_raven` (the model chooses it when someone wants to see, open or go through something) and the tools only the viewer needs, all with `visibility: ["app"]`: `viewer_today`, `viewer_inbox`, `viewer_files`, `viewer_file_chunk`, `viewer_file_share`, `viewer_messages`, `viewer_conversation`, `viewer_conversation_action`, `viewer_projects`. `viewer_messages` lists one row per chat conversation with its unread mark; `viewer_conversation` reads one page of a conversation (reading changes nothing) and `viewer_conversation_action` marks it read, unread, done or restored, answering the state after the change. The list and search tools people ask for by voice (`VIEWER_LIST_TOOLS`) keep their text answer and carry `_meta.ui.resourceUri` in the nested form. `open_mail` stays and opens Emails. Every answer stays under 100,000 characters.
- **Frame:** `src/app.tsx` is the shell. Inline it shows `Inline` of the current place: at most four rows and two buttons, its height fits its content (`ui/notifications/size-changed`). Full screen shows a bottom bar of the five places on a phone and a side bar from 720 px, with one search box. Light and dark, the safe areas and the style variables come from the host context.
- **Model context:** when a person opens an item, the viewer tells the host in one line what is open (`ui/update-model-context`). The line holds ids only; the text of mails and files reaches the model through the tools that mark it as other people's content (`read_thread`, `read_drive_file`).
- **Send:** one press of Send makes both calls of `send_mail` (`src/send.ts`): the first sends nothing and returns a `confirmationId`, the second carries it. Every call of one press has the same `mutationId`. An answer that is lost is asked for again with the same payload; if it is still unclear, the viewer says so and "Check again" asks again, never sending a second time. If the person's link has no right to send, the button says "Save draft".

## Add or grow a place

1. Add a folder `src/views/<name>/` with a `view.tsx` that exports a `ViewDef` (`id`, `label`, `icon`, `Inline`, `Full`). A place that lists rows and opens one to read can use `listPlace` in `src/list-place.tsx`.
2. Add one line to `src/views/registry.ts`.
3. Add the place to `viewerPlaceSchema` in `mail-client-contract.ts`, give it a tool in `utils/mcp/viewer.ts` (visibility `["app"]`, title and the three hints) and its words to `src/i18n.ts`.

No other place changes. Words: `src/i18n.ts` has a list for each language of the app, with English as the fallback (`src/i18n.test.ts` checks them).

## See it without an AI app

- `pnpm --filter raven-viewer demo` serves a page with a phone frame (390 × 844) and a wide frame (1280 × 800) that plays the host with made-up data, inline and full screen, light and dark.
- `pnpm --filter raven-viewer shots` takes pictures of every place with Chromium into `packages/raven-viewer/shots` (not committed) and fails on sideways scrolling, a console error or a request to another address.
- `pnpm --filter raven-viewer test` runs the unit and browser tests (the browser tests need Chromium; set `CHROMIUM_PATH` if it is not at `/opt/pw-browsers/chromium`).

## Test in Claude and ChatGPT

1. Run the build (`pnpm --filter inbox-zero-ai build:ci` or `node scripts/build-mcp-app.mjs` in `apps/web`) and start the app with `NEXT_PUBLIC_MAIL_APP_ENABLED` and `MCP_MAILBOX_TOOLS_ENABLED` on. Without the built file nothing is registered and the AI apps show plain text.
2. Make the server reachable at a public https address (a tunnel for a local machine).
3. **Claude:** Settings, Connectors, add a custom connector with `<address>/mcp`, sign in, then ask "show me my emails". Claude needs `ui.domain` on the resource: the server computes it from the public address (the first 32 hex characters of the SHA-256 of `<NEXT_PUBLIC_BASE_URL>/mcp`, then `.claudemcpcontent.com`), only when the request comes from Claude. The address is the one the request came to when it is a public address of the server (`NEXT_PUBLIC_BASE_URL` or one listed in `MCP_PUBLIC_ADDRESSES`), otherwise `NEXT_PUBLIC_BASE_URL`; one warning is logged when they differ. If Claude shows an error instead of the viewer, check that `NEXT_PUBLIC_BASE_URL` is the address Claude connects to.
4. **ChatGPT:** turn on developer mode, add the same address as an app, sign in, ask the same. ChatGPT reads the same nested `_meta.ui` field and needs no domain.
5. Check: the card is inline with at most four rows; Open goes full screen where the host offers it; a mail opens and "answer this one" works; Send shows Sending then Sent.

Known limits of hosts: a host that blocks frames and objects (the ext-apps reference host does) cannot show a PDF inside the viewer; the file then opens by its link. A host without full screen leaves the card as it is and the buttons use "Open in Raven Elite".

## Before each host can list it

| Need | Claude directory | ChatGPT app directory |
| --- | --- | --- |
| Pictures | Screenshots of the card inline and full screen, from `pnpm --filter raven-viewer shots` (light and dark, phone and wide) | Screenshots of the same, per place |
| Icon | A PNG or JPEG of 64 to 128 px under 10 KB as an inline `data:` address in `serverInfo.icons` | An app icon (square, per the current submission form) |
| Privacy page | A public privacy policy page that names the mail, file and calendar data the tools read | The same page |
| Test account | A made-up account with mail, a calendar, Raven Drive files and the send right, with a login the reviewers can use | The same account |

The icon and the privacy page are not in this repository; they are inputs for the listing, not part of the viewer.

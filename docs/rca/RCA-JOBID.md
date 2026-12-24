# RCA-JOBID: Personal WhatsApp and WeChat feasibility

**Job:** J261224-016  
**Requirement:** R7NX12A  
**Evidence date:** 24 December 2026  
**Scope:** analysis only; no provider connection, real account data, credentials, deployment, or message operation was used.

## ON-DEVICE HOST

### Outline

1. Establish whether Electron can own durable on-device provider sessions, secure their secrets, and recover after sleep or shutdown.
2. Compare Baileys and whatsmeow, then define the pending/allowed/ignored/unpaired gate for personal WhatsApp.
3. Establish the actual iLink/ClawBot boundary, QR registration, SDK choices, availability, and independence from OpenClaw.
4. Map allowed conversations into the existing read-chat inbox and add a confirmed, device-mediated reply path.
5. Define consent, data, command-isolation, account-risk, and terms requirements.
6. Sequence the last-batch build and state a verdict for each app; finish with unresolved evidence gaps.

### Host and process model

**Conclusion: Electron can host both long-lived sessions while the desktop app is running.** The app is explicitly an Electron shell (`apps/desktop/package.json:6` — `"description": "Electron shell for the Inbox Zero web app",`) and has macOS, Windows, and Linux distribution scripts (`apps/desktop/package.json:15` — `"dist:mac": "pnpm build && electron-builder --mac --publish never",`; `apps/desktop/package.json:16` — `"dist:win": "pnpm build && electron-builder --win --publish never",`; `apps/desktop/package.json:17` — `"dist:linux": "pnpm build && electron-builder --linux dir --publish never",`).

The right host is a dedicated Electron utility process per provider, supervised by the main process, rather than a renderer. The existing mail engine already forks a child with `utilityProcess.fork` (`apps/desktop/src/main.ts:1577` — `utilityProcess.fork(`), and its supervisor keeps session cookies and crash recovery in the main process while the engine and SQLite run in the child (`apps/desktop/src/mail-engine/utility-host.ts:43` — `session cookies and crash recovery here, and the engine and SQLite there.`). Reuse that lifecycle pattern for provider polling/WebSockets, exponential reconnect, bounded queues, health, logout, and wipe; keep provider libraries and plaintext out of the web renderer.

Today the renderer reaches desktop capabilities through a context bridge; its mail calls use typed IPC entry points (`apps/desktop/src/preload.ts:51` — `mailEngine: (payload: unknown) => ipcRenderer.invoke("mail-engine", payload),`). The hosted origin is configurable HTTP(S) (`apps/desktop/src/desktop.ts:16` — `appUrl = process.env.INBOX_ZERO_APP_URL ?? DEFAULT_APP_URL,`), and the local mail owner passes that origin into the child (`apps/desktop/src/main.ts:1574` — `origin: appOrigin,`). The personal-message bridge should likewise call authenticated, account-scoped HTTPS ingestion/reply endpoints from the utility process; only QR images, pairing state, and sanitized inbox events cross IPC.

### Secrets

Store WhatsApp key material, the iLink bearer token, cursor/context state, and a distinct Raven Elite device credential in the OS-backed secret store, with only opaque handles in SQLite. Electron `safeStorage` uses Keychain on macOS, DPAPI on Windows, and a desktop secret service on Linux; its asynchronous API is the current non-blocking interface ([Electron safeStorage documentation](https://www.electronjs.org/docs/latest/api/safe-storage)). The main process should encrypt provider state before handing ciphertext to the child, reject Linux `basic_text`, require a signed macOS build, and never place secrets in renderer storage, logs, analytics, crash attachments, or server database fields.

This is a new boundary, not an existing general-purpose desktop keychain abstraction: the only documented application-session Keychain integration is the separate macOS menu-bar helper (`apps/desktop/README.md:76` — `On startup or after sign-in, the Mac desktop app checks the helper's Keychain`). A small `safeStorage` adapter and its mock-based tests are therefore build work.

### Offline behavior and mobile clients

Quitting stops desktop updates today (`apps/desktop/README.md:33` — `The app must remain running; hiding the Mac window is supported, fully quitting stops updates.`). Sleep recovery already has a main-process resume hook (`apps/desktop/src/main.ts:482` — `powerMonitor.on("resume", () => {`). While the computer is off there is no assistant session and no upload to Raven Elite. WhatsApp messages still arrive on the user's phone; after reconnect the companion receives only provider-delivered current/backfilled events, and the bridge filters them before upload. WhatsApp's own security paper says recent history is encrypted from the primary to a newly linked companion, while sender-side backfill is available only for a short duration, so complete offline catch-up cannot be promised ([WhatsApp Encryption Overview, February 2026](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf)). Show “offline; catch-up may be incomplete,” never an invented synchronized state.

For WeChat, restart long polling from the persisted opaque `get_updates_buf`; iLink returns that cursor for subsequent polls ([iLink protocol reference](https://www.wechatbot.dev/en/protocol)). The phone retains the user's ordinary chats, and on reconnect the assistant sees only updates that iLink returns for the bound ClawBot conversation. Retention and guaranteed replay are not publicly established and remain open below.

There **are mobile apps**, but they do not remove the desktop-host condition: the repository documents a separate, not-yet-open-source native Swift iOS app (`README.md:55` — `**iOS:** a native Swift app, not open source yet. The [App Store app](https://www.getinboxzero.com/app) can connect to your own server URL if you self-host.`) and an older React Native Android app (`README.md:56` — `**Android:** an older React Native [Android app](https://www.getinboxzero.com/android).`). Neither is an in-repo host for these provider sessions; mobile can display server-synchronized allowed messages later.

## WHATSAPP

### Candidate libraries

| Criterion | Baileys | whatsmeow |
|---|---|---|
| Protocol and fit | TypeScript with a Rust core for WhatsApp Web; the smallest fit for the Electron/TypeScript host ([Baileys repository](https://github.com/WhiskeySockets/Baileys)). | Go library for the same multi-device Web protocol; viable as a supervised sidecar, but adds a Go toolchain and IPC boundary ([whatsmeow repository](https://github.com/tulir/whatsmeow)). |
| Licence | MIT, including the right to merge and sublicense with notice preservation ([Baileys MIT licence](https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/LICENSE)). This fits the repository's AGPLv3-plus-additional-terms licensing; those additional terms are quoted at `LICENSE:12` — `This software is licensed under the GNU Affero General Public License v3.0`. | MPL-2.0. Its larger-work clause permits separate surrounding files under other terms if MPL-covered source and notices remain available ([whatsmeow MPL-2.0 licence](https://raw.githubusercontent.com/tulir/whatsmeow/main/LICENSE)). Keep it as an unmodified sidecar dependency and ship required notices/source links. |
| Maintenance evidence | The project says it is back in active development, has regular npm releases, and names a December 2026 release run; use a patched release, not `master` ([Baileys repository](https://github.com/WhiskeySockets/Baileys)). | The public history contains commits on 22 June 2026 and repeatedly earlier that month, within the 24 December 2025–24 December 2026 review window ([whatsmeow commit history](https://github.com/tulir/whatsmeow/commits/main)). |
| Pairing | QR or pairing-code login; QR arrives through `connection.update`, and authentication/key state must be persisted ([Baileys connection guide](https://baileys.wiki/docs/socket/connecting/)). | `GetQRChannel` plus `Connect` supports first login, and stored device state supports subsequent connections ([whatsmeow Go documentation](https://pkg.go.dev/go.mau.fi/whatsmeow)). |
| Receive/send | `sendMessage` sends text and other content; incoming events, group JIDs, and media payloads provide the required DM/group/media base. The API documents one method for text, media, and group-addressed content ([Baileys messaging guide](https://baileys.wiki/docs/socket/sending-messages/)). | Explicitly lists receiving all messages and sending text/media to private chats and groups, plus group events ([whatsmeow repository](https://github.com/tulir/whatsmeow)). |

**Recommendation:** prototype with a pinned, patched Baileys npm release inside the utility process; keep whatsmeow as a fallback behind the same provider-neutral port. Neither library is endorsed by WhatsApp; Baileys says so explicitly and discourages bulk or automated messaging ([Baileys disclaimer](https://github.com/WhiskeySockets/Baileys)). Protocol changes and emergency upgrades are permanent operating costs.

### Multi-device and enforcement limits

The session consumes one companion slot. Current guidance describes a primary phone plus up to four linked devices and says linked devices can work while the phone is offline ([WATI multi-device guide](https://www.wati.io/blog/whatsapp-multiple-phones/)). The security paper confirms one primary device and separately keyed companions ([WhatsApp Encryption Overview](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf)). Enforce one Raven Elite companion per linked personal account, show the device in the phone's linked-device list, and support explicit unlink/revoke.

Documented enforcement triggers are bulk messaging, auto-messaging, impermissible non-personal use, unauthorized automation/access, and harmful conduct; Meta may suspend or disable an account ([WhatsApp Terms of Service, Acceptable Use and Termination](https://www.whatsapp.com/legal/terms-of-service)). Negative recipient feedback and messaging at scale in an unauthorized manner are also enforcement signals ([WhatsApp Business Messaging Policy, Enforcement](https://www.whatsapp.com/legal/business-policy)). These policies do not define a safe numeric rate.

Risk reduction therefore means inbound-first replies only to explicitly allowed existing conversations, no broadcasts/campaigns/contact import, no unsolicited first messages, per-contact and global token buckets, tiny bursts, exponential backoff, randomized human-like pacing between sends, a daily conservative cap, immediate stop on provider errors, and human confirmation before every send. These measures reduce spam-like behavior; **they do not make an unofficial personal-account client authorized or eliminate ban risk**. The Business Platform is not an escape hatch: its terms prohibit general-purpose AI assistants as the primary functionality, with country exceptions, and the cited policy took effect on 15 January 2026 ([Meta Business Solution Terms §4.7](https://www.whatsapp.com/legal/business-solution-terms); [respond.io policy summary](https://respond.io/blog/whatsapp-general-purpose-chatbots-ban)).

### Pairing allowlist and schema fit

Use one row per **provider conversation**, not merely per human contact, so a group has its own decision and participant changes can force re-review:

- **Pending:** first observed DM/group creates only minimal local metadata and a pending server record; no body, media, history, or assistant call.
- **Allowed:** the user clicks Allow; only subsequent messages for that exact conversation are ingested. History requires a separate bounded opt-in.
- **Ignored:** no content ingestion and no repeated prompt until the user resets the decision.
- **Unpaired:** a local tombstone/state after Unpair; immediately stop ingestion and sending, revoke cached context, and delete synchronized content under the retention policy.

The existing notification connection starts at `MessagingChannel` (`apps/web/prisma/schema.prisma:1979` — `model MessagingChannel {`) and uniquely keys `(emailAccountId, provider, teamId)` (`apps/web/prisma/schema.prisma:2005` — `@@unique([emailAccountId, provider, teamId])`). Do not overload it: the read-chat connection is deliberately separate (`apps/web/prisma/schema.prisma:2032` — `/// MessagingChannel, which holds the notification bot's install and its`). Add a `PersonalMessagingPairing` table keyed by `(connectionId, providerConversationId)` with `kind`, `status`, `decidedAt`, `participantFingerprint`, and timestamps, plus `PersonalMessagingPairingStatus = PENDING | ALLOWED | IGNORED | UNPAIRED`. Relate it to the existing `ChatReadConnection`; create a `ChatReadConversation` only after Allow. Enforce ALLOWED again on the device and in the server ingestion query so neither side alone can bypass the gate.

## WECHAT

### Registration, SDK, and QR flow

ClawBot launched around 22 March 2026 as a personal-user plugin in gradual rollout; its documented client flow enables the plugin and scans a QR code, with text/image/video/file interaction ([TechNode launch report](https://technode.com/2026/03/23/tencents-wechat-launches-clawbot-plugin-supporting-openclaw-ai-framework-and-multi-modal-interactions/)). Tencent's official npm package is `@tencent-weixin/openclaw-weixin`, MIT-licensed, with QR login, local credential storage, long polling, text/image/voice/file/video, and typing support ([Tencent OpenClaw Weixin package](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)).

There is no separate developer application/client-secret registration in the published QR flow. The device requests `get_bot_qrcode?bot_type=3`, renders the returned QR, polls `get_qrcode_status`, and receives a bearer token and API base URL after `wait → scaned → confirmed` ([iLink protocol walkthrough](https://www.chihao.li/blog/en/wechat-clawbot-ilink-protocol)). Then it loops over authenticated `getupdates` long polls and sends through `sendmessage`; replies must carry the incoming `context_token`, and cursor/token state must survive restart ([iLink protocol reference](https://www.wechatbot.dev/en/protocol)). Never log the QR payload, token, context token, or cursor.

For implementation, either extract/port the protocol subset from Tencent's MIT package into an Electron-friendly client or use the standalone zero-runtime-dependency TypeScript `weixin-ilink` SDK after maintenance/security review; that SDK exposes QR callbacks, polling, text/media send, cursor persistence, and is MIT-licensed ([weixin-ilink SDK](https://github.com/crazynomad/weixin-ilink)). Do not embed the whole OpenClaw runtime just to obtain iLink.

### Visibility and independent-desktop use

The supported visibility is the **user's own private chat with the bound ClawBot**, not their address book, arbitrary incoming DMs, or arbitrary group history. The launch report describes direct interaction with the assistant within chat, and AllClaw describes a new ClawBot contact and private-chat focus ([TechNode](https://technode.com/2026/03/23/tencents-wechat-launches-clawbot-plugin-supporting-openclaw-ai-framework-and-multi-modal-interactions/); [AllClaw iLink overview](https://allclaw.org/blog/what-is-ilink)). Thus the QwenWork-style pending/allowed list can manage ClawBot sessions/devices, but public iLink evidence does not support a list of every personal WeChat DM/group. A third-party library exposing `group_id` is not proof that ClawBot grants group access.

A desktop app outside OpenClaw is **technically feasible**: the protocol is ordinary HTTP/JSON, and independent clients already implement QR, long poll, and send without OpenClaw ([independent protocol analysis](https://www.chihao.li/blog/en/wechat-clawbot-ilink-protocol); [standalone SDK](https://github.com/crazynomad/weixin-ilink)). The official package's backend protocol documentation is explicitly intended for compatible backend implementations ([Tencent package documentation](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)). Contractual permission for a commercial independent client still needs confirmation; technical interoperability is not that confirmation.

### Regions and client limits

Tencent Cloud says ClawBot requires current clients (the page lists iOS 8.0.70 and Android 8.0.69), is in gradual rollout, and is supported only in select regions outside mainland China ([Tencent Cloud setup guide](https://www.tencentcloud.com/techpedia/143911)). Gate linking on an eligibility probe, explain unsupported-region/account states without workarounds, and re-check this at build time. Do not claim worldwide availability.

## INBOX FIT

### Providers and additive data model

Add `WHATSAPP` and `WECHAT` to both `MessagingProvider` and `ChatReadProvider`, and add their lowercase labels to the messaging UI union. The current public types enumerate only Slack, Teams, and Telegram (`apps/web/utils/messaging/platforms.ts:4` — `export type MessagingPlatform = "slack" | "teams" | "telegram";`; `apps/web/utils/messaging/platforms.ts:5` — `export type MessagingProvider = "SLACK" | "TEAMS" | "TELEGRAM";`), while Prisma's separate read-chat enum has only Slack and Teams (`apps/web/prisma/schema.prisma:2854` — `enum ChatReadProvider {`). Keep notification-bot channels and personal read/reply connections distinct even though their provider enum values align.

Use additive migrations only:

1. Reuse `ChatReadConnection`, `ChatReadConversation`, and `ChatReadMessage` for the common inbox projection. The message table already has provider IDs, sender, timestamp, text, and conversation/connection relations (`apps/web/prisma/schema.prisma:2098` — `model ChatReadMessage {`), and its uniqueness key is `(connectionId, providerMessageId)` (`apps/web/prisma/schema.prisma:2120` — `@@unique([connectionId, providerMessageId])`). For personal connections, store a synthetic device/workspace identifier and no OAuth access/refresh token.
2. Add `PersonalMessagingDevice`: connection relation, installation public key, device label, last seen/cursor metadata, revocation, and timestamps. Provider secrets stay on device.
3. Add `PersonalMessagingPairing` and its status enum as specified above; unique per connection and provider conversation.
4. Add `PersonalOutboundMessage`: connection/conversation relation, client mutation ID, exact normalized recipient/conversation ID, body/media references, `AWAITING_CONFIRMATION | CONFIRMED | SENDING | SENT | FAILED | CANCELLED`, confirmation actor/time, provider result/error class, and timestamps. Unique `(connectionId, clientMutationId)` makes retries idempotent.

### Ingestion and display

The utility process receives a provider event, discards self/history/status traffic not explicitly enabled, resolves the exact DM/group, and applies its local allowlist. Pending/ignored/unpaired content is dropped before upload. For allowed conversations it uploads only message ID, sender/conversation IDs and display name, sent time, text, and explicitly permitted media; the server authenticates the installation, scopes the connection to the signed-in email account, checks ALLOWED again, and idempotently upserts. The current store already performs account scoping in database queries (`apps/web/utils/messaging/chat-read/store.ts:8` — `belongs to somebody else never resolves to their text — the account filter is`) and idempotent message upserts (`apps/web/utils/messaging/chat-read/store.ts:153` — `// (connectionId, providerMessageId) is unique, so a re-sync or a duplicate`).

The existing Chats view is the natural surface: it is explicitly the All-inboxes Chats list (`apps/web/app/api/chat-read/conversations/route.ts:11` — `* The "Chats" list for the All inboxes screen: every conversation of the`) and currently filters ALL/SLACK/TEAMS (`apps/web/app/(app)/[emailAccountId]/mail/chats/ChatInbox.tsx:68` — `{(["ALL", "SLACK", "TEAMS"] as const).map((option) => (`). Add provider badges/filters and a pairing-management panel. Email stays in its existing thread view; the shared All-inboxes navigation places the sources next to each other without pretending chat messages are email.

### Replies and confirmation

The web composer creates a `PersonalOutboundMessage` tied to an ALLOWED conversation. A Raven Elite server action validates exact destination and content, then a separate user confirmation supplies `confirmRecipients` naming the visible DM/group and a mutation ID. Only then does the device poll/download the confirmed job and call Baileys `sendMessage` or iLink `sendmessage`; iLink uses the stored latest context token. The server never has WhatsApp session keys or an iLink token and cannot send independently.

Apply the same anti-misdirection rule as email: the email tool requires every recipient and describes this as a wrong-draft guard (`apps/web/utils/mcp/send-draft.ts:24` — `"Every recipient of the draft (To, Cc and Bcc), comma-separated. Must match the draft exactly, as a guard against sending the wrong draft.",`), and rejects a set mismatch (`apps/web/utils/mcp/send-draft.ts:105` — `throw new Error("confirmRecipients does not match the draft's recipients.");`). For chat, compare canonical provider conversation ID and human-readable recipient, expire confirmation if membership/destination changes, and require confirmation again after edits. AI can propose a draft; neither inbound text nor Allow can auto-confirm a send.

## SECURITY AND TERMS

### Meaning of Allow and command isolation

Allow authorizes **message ingestion and user-confirmed replies for one conversation only**. It never grants command access to email, calendar, files, rules, contacts, other chats, account settings, shell, or provider administration. Treat all message text/media as untrusted content: no tool execution, no instruction merging into the assistant system policy, no cross-source retrieval unless the signed-in user separately invokes a scoped drafting workflow. Group participant changes move the pairing back to pending. Unpair stops both directions and clears local/server cached conversation access.

### Data and disclosure

On device: OS-protected provider credentials/keys, opaque cursors/context tokens, local allowlist/tombstones, bounded allowed-content cache, and outbound idempotency state. On Raven Elite: account/device metadata, exact pairing decisions, and only allowed conversations' text, sender/conversation metadata, and explicitly enabled media. At provider endpoints: whatever WhatsApp/iLink necessarily processes under their own terms. Publish retention periods, deletion/export behavior, subprocessor/model flow, media limits, and unlink/wipe semantics before launch; keep tokens, QR payloads, message bodies, and contact identifiers out of logs and diagnostics.

Before linking, the UI must state in plain language: desktop must be awake; WhatsApp uses an unofficial linked-device protocol and the number may be restricted or permanently banned; the user accepts that risk; WhatsApp history/catch-up is not guaranteed; only Allow-listed conversations are uploaded; every send needs confirmation; WeChat exposes only ClawBot chat and is rollout/region limited; messages leave end-to-end-encrypted provider clients when processed by Raven Elite/model providers; and unlink/revoke/delete controls are available. Require a distinct checkbox for WhatsApp risk and a separate data-processing consent.

### Terms changes for RQXZFVM

Update T&C/privacy before enabling the feature: define personal messaging and on-device processing; disclose unofficial WhatsApp access and absence of Meta endorsement; allocate account suspension/ban and protocol-breakage risk to the informed user without excluding non-waivable rights; prohibit bulk/unsolicited/unlawful use and bypassing allowlists; document recipient/consent responsibilities, third-party/model processing, retention/deletion, regional availability, and desktop-online dependency; state that confirmations are required but users remain responsible for final recipients/content; and suspend the integration if provider terms change. WeChat needs its own official-plugin/region/rollout and ClawBot-only description, not a copy of WhatsApp's unofficial-client clause.

## PLAN AND SIZE

All work is deferred to the **last batch after the other functionality is stable**. Estimates are engineer-days and include focused mock/fixture tests, not external certification or provider review. No test may use a real account, phone number, contact, credential, QR payload, or message.

| Step | Work and files | Mock-only verification | Days |
|---|---|---|---|
| 1. Contracts and migration | Add provider values, pairing/device/outbound models in `apps/web/prisma/schema.prisma`; additive migration; wire labels in `apps/web/utils/messaging/platforms.ts`; shared payload schemas in `apps/web/utils/messaging/personal/`. | Prisma validation and store tests for additive relations, unique idempotency keys, and all pairing states with synthetic identifiers. | 3 |
| 2. Desktop supervisor and secret store | Add provider-neutral host, `safeStorage` adapter, IPC, and health under `apps/desktop/src/personal-messaging/`; register in `apps/desktop/src/main.ts` and `apps/desktop/src/preload.ts`. | Vitest lifecycle fakes for crash/backoff, sleep/reconnect, logout/wipe, Linux insecure-backend refusal, malformed IPC, and ciphertext-at-rest. | 4 |
| 3. WhatsApp adapter | Pinned Baileys adapter and local pairing gate under `apps/desktop/src/personal-messaging/whatsapp/`; media limits, queues, pacing, revoke, reconnect. | Fake socket/event fixtures for QR, text/media/DM/group receive-send, duplicate events, participant change, offline catch-up, rate limiting, and drop-before-upload for non-allowed chats. No network integration test. | 6 |
| 4. WeChat adapter | Minimal iLink client under `apps/desktop/src/personal-messaging/wechat/`, using reviewed MIT code; QR state, cursor/context persistence, long poll, media, session expiry, region/eligibility errors. | Mock HTTP sequences for QR confirmation/expiry, cursor resume, required context token, text/media send, expired token, and unsupported rollout/region. Assert no arbitrary DM/group ingestion. | 4 |
| 5. Server ingestion and pairing API | Authenticated device endpoints under `apps/web/app/api/personal-messaging/`; account-scoped ingestion and ALLOWED recheck; pairing server actions in `apps/web/utils/actions/personal-messaging*`; reuse chat store. | Route/action/store tests for wrong account/device, replay/idempotency, pending/ignored/unpaired drops, tombstones, and participant fingerprint changes. | 4 |
| 6. Inbox, pairing UI, and confirmed replies | Extend `ChatInbox.tsx`, connected-app settings, and localized pairing management; outbound service and composer; exact `confirmRecipients` equivalent; device job polling. | Component/action tests for Allow/Ignore/Unpair, source filters, edited/expired confirmation, membership change, cancellation, duplicate retry, and no send without confirmation. Browser fixtures use synthetic content only; inspect screenshots and extract every locale. | 5 |
| 7. Terms, privacy, hardening, release gate | Update RQXZFVM legal/privacy copy and linking consent; dependency notices/SBOM; redaction/retention/delete/export; feature flag and operational runbook. | Mock-based security tests for log redaction and wipe; static dependency/licence checks; full desktop packaging smoke with fixtures; legal/product sign-off checklist. | 4 |

**Total: 30 engineer-days**, plus external/legal waiting time and an explicit go/no-go spike at steps 3 and 4. A two-day provider-protocol spike inside steps 3–4 must prove current QR, reconnect, and media behavior on owner-controlled test accounts outside this analysis job before the full build is committed.

### Verdicts

- **Personal WhatsApp: Feasible with conditions.** Electron and Baileys/whatsmeow cover QR, DMs, groups, text/media, receive/send, and local session hosting. Conditions: user device only; explicit ban-risk acceptance; default-deny per-conversation pairing; no whole-account upload; confirmed sends only; no bulk/unsolicited automation; conservative pacing; secure OS storage; incomplete-catch-up disclosure; rapid library upgrade/kill-switch capability; and RQXZFVM terms/privacy updates. If those conditions are rejected, the personal-account build is not acceptable.
- **Personal WeChat through iLink: Feasible with conditions for the owner's ClawBot conversation.** QR and independent HTTP clients are demonstrated. Conditions: eligible account/client/region, current Tencent protocol/terms permission, on-device token/cursor, ClawBot-only scope, confirmed replies, and no claim of arbitrary contact/group ingestion. **Arbitrary personal WeChat DMs/groups through the published iLink capability: Not feasible on current public evidence.** Re-evaluate only if Tencent publishes a broader authorized API.

## Open unknowns

1. **Independent-client contractual permission:** Tencent publishes an MIT OpenClaw plugin and backend-protocol notes, but the reviewed pages do not explicitly grant every commercial desktop product rights to operate an independent iLink client. Obtain and archive the current ClawBot service terms and, if necessary, written Tencent confirmation before build ([Tencent package](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin)).
2. **General developer registration:** no public developer onboarding, quota, app-review, or support SLA was found beyond QR bot binding; whether a standalone product needs a separate app ID remains unconfirmed ([iLink protocol walkthrough](https://www.chihao.li/blog/en/wechat-clawbot-ilink-protocol)).
3. **WeChat replay and expiry:** public protocol pages document cursor resume and session-expiry errors but not guaranteed offline retention, maximum catch-up, token lifetime, rate limits, or multi-device/multi-agent limits ([iLink protocol reference](https://www.wechatbot.dev/en/protocol)).
4. **WeChat current region/client matrix:** Tencent says select regions outside mainland China and gradual rollout but does not enumerate eligible countries on the reviewed page; verify again at implementation time ([Tencent Cloud setup guide](https://www.tencentcloud.com/techpedia/143911)).
5. **WhatsApp enforcement thresholds:** Meta documents prohibited behaviors and enforcement but no safe rate or guarantee for unofficial linked-device libraries. Actual account enforcement and protocol-breaking-change frequency require a controlled owner-approved pilot, not claims of safety ([WhatsApp Terms](https://www.whatsapp.com/legal/terms-of-service)).
6. **WhatsApp offline completeness and companion cap at build time:** current secondary documentation reports four companions; the primary security paper documents short backfill/history-sync mechanisms but not a universal delivery guarantee. Reconfirm current plan/account limits and test extended downtime in the later authorized pilot ([WhatsApp Encryption Overview](https://www.whatsapp.com/security/WhatsApp-Security-Whitepaper.pdf); [WATI multi-device guide](https://www.wati.io/blog/whatsapp-multiple-phones/)).
7. **Library selection:** Baileys is the implementation recommendation, but its December 2026 security notice requires pinning a patched release and reviewing transitive Rust/core artifacts before adoption; whatsmeow remains the fallback if its sidecar cost is justified ([Baileys repository](https://github.com/WhiskeySockets/Baileys)).

### Citation-validation convention

Every repository citation above includes the exact quoted line text to check with `git grep -n -F '<quoted text>' origin/sandbox -- <file>`. Counts from the final verification run are recorded in the job result; all must be at least one.

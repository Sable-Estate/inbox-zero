# One sign-in and one person record across Elite and Raven (ZZ51 steps 2-3)

## Direction of trust
Elite's better-auth is the only account system. Raven never authenticates a
user itself: it accepts a short-lived assertion issued by Elite for a user who
is already signed in to Elite. A person signed in to Elite reaches Raven
without a second sign-in, and signing out in Raven ends that Elite session.
The sign-in pages keep their look and steps: a Raven hand-off rides the
existing `next` parameter through them, with no extra question, screen or
setting for users.

## The browser hand-off (Elite side, built here)
- `GET /raven/continue?state=<43 chars>&code_challenge=<S256, 43 chars>` is the
  address Raven sends the browser to. A missing, repeated or malformed state or
  challenge is a plain 400. A signed-out person goes to
  `/login?next=<path and whole query>` on `NEXT_PUBLIC_BASE_URL`; after signing
  in they come straight back. A signed-in person is answered 303 to
  `<RAVEN_URL>/signin/elite/callback?code=<43 chars>&state=<as received>` with
  `Cache-Control: no-store`. The code works once and for 60 seconds; only its
  HMAC is stored (VerificationToken, `raven-code:` rows). A person switched off
  by the company, an unverified email, or a code that cannot be stored answers
  `error=unavailable` in place of the code. `driveLinkEndedAt` is a Raven Drive
  mark only and never stops the hand-off.
- `POST /api/raven/token {code, code_verifier}` with the header
  `x-raven-signature: base64url(HMAC-SHA256(<raw body>, RAVEN_SSO_SECRET))`
  answers `{assertion}`. The body limit is 16 KB; size and signature are
  checked before any database read. The code is taken with one conditional
  delete, the PKCE verifier must match the challenge, and the session must
  still be live, verified, not switched off, and (for email-code sessions)
  still allowed. Anything wrong is 400 `{error:"invalid"}` for every reason
  alike.
- `POST /api/raven/sign-out {assertion}`, signed the same way, ends the Elite
  session `sid` of `personId` and no other, also for an expired assertion. It
  answers `{signedOut:true}` even when that session had already ended or run
  out, writing nothing in that case. Anything wrong is 400 `{error:"invalid"}`.

## The assertions
- `GET /api/raven/assertion` (signed-in Elite users with a verified email only;
  unverified gets 403, no token) returns `{ assertion, person }` as before.
- The assertion is `base64url(payload).base64url(HMAC-SHA256)` signed with
  `RAVEN_SSO_SECRET` (min 32 chars). Payload: `iss` "raven-elite", `aud`
  "raven", `iat`, `exp` (5 minutes, seconds), `sid` (better-auth `Session.id`),
  `personId`, `email`, `name`. The hand-off assertion from `/api/raven/token`
  adds `emailVerified` (only true for now) and `identities`: the connected
  Google and Microsoft accounts whose own mailbox address is the person's
  sign-in address, capitals and outer spaces ignored — never a linked mailbox
  at another address, a disconnected account, or a Microsoft row whose stored
  id_token does not prove its `oid` and `tid`. No tokens, no other fields.
  Verify: `verifyRavenAssertion` in `apps/web/utils/raven/sso-assertion.ts`;
  it accepts both kinds.
- `POST /api/raven/session-check {assertion}` answers `{active}` for the Elite
  session `sid`; no cookie, the HMAC is the proof and is checked before any
  database read. It accepts an assertion past its `exp` (signature, iss, aud
  still required) so Raven can call it on each session refresh.
- With `RAVEN_SSO_SECRET` unset the assertion and session-check return 404;
  with either `RAVEN_SSO_SECRET` or `RAVEN_URL` unset the three hand-off
  addresses return 404. Both settings trim spaces and treat empty as unset.
  `RAVEN_URL` is an https origin only (http only for localhost), no path,
  query or user info; a trailing slash is dropped.
- `apps/web/utils/raven/sso-contract.fixture.json` is the made-up example both
  sides test against: the secret, a token request and a sign-out request with
  their signatures, and the assertion with its claims.

## One person record
`SharedPersonLink { userId, ravenPersonId?, linkedAt, matchedBy }`.
`linkRavenPerson` links only when exactly one Raven candidate has the same
verified email; zero, several, an unverified email or an already-linked Raven
person are refused with a reason of ids and counts only. An existing link is
kept. Nothing is merged silently.

## Not done here
Raven-side verification, session refresh and person mapping live in the Raven
repository. The joint test and switching both settings on live follow that
half, the verified-mark work, and the owner's answers on unverified work
addresses and linked-mailbox sign-in.

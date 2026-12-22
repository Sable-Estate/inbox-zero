# One sign-in and one person record across Elite and Raven (ZZ51 steps 2-3)

## Direction of trust
Elite's better-auth is the only account system. Raven never authenticates a
user itself: it accepts a short-lived assertion issued by Elite for a user who
is already signed in to Elite. Elite's own sign-in flow is not changed.

## Elite side (built here)
- `GET /api/raven/assertion` (signed-in Elite users with a verified email only;
  unverified gets 403, no token) returns `{ assertion, person }`.
- The assertion is `base64url(payload).base64url(HMAC-SHA256)` signed with
  `RAVEN_SSO_SECRET` (min 32 chars). Payload: `iss` "raven-elite", `aud`
  "raven", `iat`, `exp` (5 minutes, seconds), `sid` (better-auth `Session.id`),
  `personId`, `email`, `name`. Verify: `verifyRavenAssertion` in
  `apps/web/utils/raven/sso-assertion.ts`.
- `POST /api/raven/session-check {assertion}` answers `{active}` for the Elite
  session `sid`; no cookie, the HMAC is the proof and is checked before any
  database read. It accepts an assertion past its `exp` (signature, iss, aud
  still required) so Raven can call it on each session refresh.
- With `RAVEN_SSO_SECRET` unset both routes return 404.

## One person record
`SharedPersonLink { userId, ravenPersonId?, linkedAt, matchedBy }`.
`linkRavenPerson` links only when exactly one Raven candidate has the same
verified email; zero, several, an unverified email or an already-linked Raven
person are refused with a reason of ids and counts only. An existing link is
kept. Nothing is merged silently.

## Not done here
Raven-side verification, session refresh and person mapping live in the Raven
repository (see the PR's Raven follow-on steps).

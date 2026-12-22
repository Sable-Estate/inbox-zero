# One sign-in and one person record across Elite and Raven (ZZ51 steps 2-3)

## Direction of trust
Elite's better-auth is the only account system. Raven never authenticates a
user itself: it accepts a short-lived assertion issued by Elite for a user who
is already signed in to Elite. Elite's own sign-in flow is not changed.

## Elite side (built here)
- `GET /api/raven/assertion` (signed-in Elite users only) returns
  `{ assertion, person }`.
- The assertion is `base64url(payload).base64url(HMAC-SHA256)`, valid 5 minutes,
  signed with `RAVEN_SSO_SECRET` (min 32 chars). Raven verifies it with the same
  algorithm (`verifyRavenAssertion` in `apps/web/utils/raven/sso-assertion.ts`).
- With `RAVEN_SSO_SECRET` unset the route returns 404. It is held off because
  it needs an owner-made credential; switch on by setting the secret in both
  Elite and Raven.

## Shared person record
The person is `{ personId, email, name }`: `personId` is the Elite `User.id`,
`email` is trimmed and lower-cased. Raven keys its person by `personId`, so no
second record is created. No Elite schema change is needed.

## Not done here
Raven-side verification and mapping its existing people onto `personId` live in
the Raven repository and need the owner's go-ahead.

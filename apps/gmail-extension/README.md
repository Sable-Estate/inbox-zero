# Gmail extension (read status)

A Manifest V3 extension for Chrome and Edge. When a compose window opens in
Gmail it asks the Raven Elite server for a picture address, using the person's
own sign-in in the same browser. At the moment of sending it adds that picture
to the message. It never waits, cancels or repeats a send. Without a sign-in,
or when the server is slow or down, nothing happens and nothing is shown.

It reads only the address of the open mailbox and the compose window, and sends
nothing else. See `docs/hosting/mail-add-ons.mdx` for installing it.

## Build

```bash
RAVEN_ORIGIN=https://mail.example.com pnpm --filter @inboxzero/gmail-extension build
```

`RAVEN_ORIGIN` is the address of your server. The result is in `dist/`: zip its
contents for the Chrome Web Store.

## Gmail's page

Gmail's page is not a documented interface. Every selector is in
`src/selectors.ts`, and the tests run against a made-up page
(`src/gmail-page.test-helper.ts`). If Gmail changes, mail goes out without the
picture until the selectors are updated.

## Test

```bash
pnpm --filter @inboxzero/gmail-extension test
pnpm --filter @inboxzero/gmail-extension typecheck
```

# Gmail extension (read status)

A Manifest V3 extension for Chrome and Edge. When a compose window opens in
Gmail it asks the Raven Elite server for a picture address, using the person's
own sign-in in the same browser. At the moment of sending it adds that picture
to the message: when Send is pressed, on click, at Ctrl or Cmd+Enter, and with
the last click of a scheduled send. Only events the browser marks as trusted
count. It never waits, cancels or repeats a send. Without a sign-in,
or when the server is slow or down, nothing happens and nothing is shown.

It needs a paid plan with AI access or an own AI key.

In a pop-out window it never reads the page title: the mailbox comes from a main
Gmail page of the same account number, which the background worker remembers. A
pop-out counts every page whose address has a `view` (a pop-out, or a window
opened from a mailto link); only a page without one is a main page. A pop-out
asks again, at most five times in all and about half a second apart, only while
the worker does not know the mailbox yet and the address has an account number;
when the server says no it stops.

The worker keeps the mailbox of an account number for two minutes after a main
page last reported it, because Google renumbers accounts after a sign-out. It
also forgets it when Chrome stops the worker after it has been idle for about 30
seconds. A pop-out opened after that gets no picture, and the mail goes out as
always.

After the extension is switched off or updated, a page that is still open adds
no more pictures.

It reads only the address of the open mailbox and the compose window, and sends
nothing else. See `docs/hosting/mail-add-ons.mdx` for installing it.

## Build

```bash
RAVEN_ORIGIN=https://mail.example.com pnpm --filter @inboxzero/gmail-extension build
```

`RAVEN_ORIGIN` is the address of your server and must be the same as
`NEXT_PUBLIC_BASE_URL`. The result is in `dist/`: zip its
contents for the Chrome Web Store.

## Gmail's page

Gmail's page is not a documented interface. Every selector is in
`src/selectors.ts`, and the tests run against a made-up page
(`src/gmail-page.test-helper.ts`). If Gmail changes, mail goes out without the
picture until the selectors are updated.

It was not tried in the real Gmail. Before it is given to everyone, check
scheduled send, pop-out windows, plain-text and confidential mode, and the
labels in `selectors.ts` (English only for now). Each is marked "to be checked
in the real Gmail".

## Test

```bash
pnpm --filter @inboxzero/gmail-extension test
pnpm --filter @inboxzero/gmail-extension typecheck
```

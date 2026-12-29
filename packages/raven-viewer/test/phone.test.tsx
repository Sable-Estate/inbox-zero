import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { today } from "../src/views/today/view";
import { Composer } from "../src/views/emails/composer";
import { fakeHost, ok, permissions } from "./fake-host";
import { viewerFor, viewerWithNav } from "./viewer-context";

const css = readFileSync(
  path.resolve(import.meta.dirname, "../src/styles.css"),
  "utf8",
);

describe("on a phone", () => {
  afterEach(cleanup);

  it("keeps input text at 16 px or more and small text at 13 px or more", () => {
    expect(css).toMatch(/input,\s*textarea\s*{\s*font-size:\s*max\(16px,/);
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]);
    for (const size of sizes) {
      for (const px of size.matchAll(/(\d+(?:\.\d+)?)px/g))
        expect(Number(px[1]), size).toBeGreaterThanOrEqual(13);
    }
    // The tokens the sizes come from are floored the same way.
    expect(css).toMatch(/--fs-sm:\s*max\(13px,/);
    expect(css).toMatch(/--fs-md:\s*max\(16px,/);
  });

  it("takes safe areas from the host and from the browser's env()", () => {
    for (const side of ["top", "right", "bottom", "left"])
      expect(css).toContain(`env(safe-area-inset-${side}`);
  });

  it("opens the chat of a chat row on Today", async () => {
    const host = fakeHost({
      viewer_today: () =>
        ok({
          permissions,
          appUrl: "https://raven.test",
          answer: [
            {
              key: "chat:acct-1:c1",
              kind: "chat",
              title: "Harbor team",
              subject: "",
              preview: "Noon?",
              at: "2026-12-27T10:00:00Z",
              lateDays: null,
              emailAccountId: "acct-1",
              threadId: null,
              link: "/mail/chats?conversationId=conv-1",
            },
          ],
          answerMore: false,
          meetings: [],
          waiting: [],
          failedAccounts: [],
        }),
    });
    const Wrapper = viewerWithNav(host, "today");
    const Full = today.Full;
    render(
      <Wrapper>
        <Full />
      </Wrapper>,
    );
    fireEvent.click(await screen.findByText("Harbor team"));
    expect(host.links).toEqual([
      "https://raven.test/acct-1/mail/chats?conversationId=conv-1",
    ]);
  });

  it("shows the mailbox a mail is sent from", () => {
    const host = fakeHost({});
    const Wrapper = viewerFor(host);
    render(
      <Wrapper>
        <Composer
          seed={{
            key: "new:1",
            emailAccountId: "acct-1",
            to: "",
            cc: "",
            subject: "",
            body: "",
          }}
          from="me@example.test"
          onClose={() => undefined}
          onSent={() => undefined}
        />
      </Wrapper>,
    );
    expect(screen.getByText("From")).toBeTruthy();
    expect(screen.getByText("me@example.test")).toBeTruthy();
  });
});

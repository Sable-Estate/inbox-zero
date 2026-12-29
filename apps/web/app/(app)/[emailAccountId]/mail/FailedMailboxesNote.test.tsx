/** @vitest-environment jsdom */

import React, { type ReactNode } from "react";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { messages as en } from "@/locales/en/messages.po";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MailClient } from "@inboxzero/mail-core/engine";
import { MailEngineProvider } from "@inboxzero/mail-react/MailEngineProvider";
import { FailedMailboxesNote } from "./FailedMailboxesNote";
import { MailboxDisplayProvider } from "./MailboxDisplayContext";
import { useCombinedMailThreads } from "./use-combined-mail-threads";
import { MAILBOX_COLORS } from "@/utils/mailbox/mailbox-display";

vi.mock("@/utils/actions/imap", () => ({ syncImapMailboxNowAction: vi.fn() }));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: { emailAccounts: [] } }),
}));

(globalThis as { React?: typeof React }).React = React;

const i18n = setupI18n({ locale: "en", messages: { en } });
const displays = {
  a: { id: "a", name: "Home", color: MAILBOX_COLORS[0] },
  b: { id: "b", name: "Work", color: MAILBOX_COLORS[1] },
};
const accounts = [
  { id: "a", email: "a@example.com", name: "Home" },
  { id: "b", email: "b@example.com", name: "Work" },
] as never;

afterEach(cleanup);

describe("a mailbox that fails in All inboxes", () => {
  it.each([
    "inbox",
    "sent",
    "draft",
    "archive",
  ])("is found, and named with Try again, in %s", async (folder) => {
    const snapshot = {
      status: "ready",
      revision: { databaseEpoch: "e1", sequence: 1 },
      refreshing: false,
      error: null,
      data: {
        conversations: [],
        counts: {
          matchingConversations: 0,
          unreadConversations: 0,
          extent: "local_coverage",
        },
        nextPage: null,
        coverage: [],
        connection: "degraded",
      },
    };
    const observeMailbox = vi.fn(() => ({
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
      close: () => undefined,
    }));
    const client = {
      observeMailbox,
      requestSync: vi.fn(async () => ({ status: "scheduled" })),
      getDiagnostics: async (id: string) => ({
        connection: id === "b" ? "error" : "ready",
      }),
    } as unknown as MailClient;
    const { result } = renderHook(
      () =>
        useCombinedMailThreads({
          accounts,
          emailAccountId: "a",
          enabled: true,
          folder,
          isUnread: false,
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <I18nProvider i18n={i18n}>
            <MailEngineProvider client={client}>{children}</MailEngineProvider>
          </I18nProvider>
        ),
      },
    );
    await waitFor(() => expect(result.current.failedAccountIds).toEqual(["b"]));

    const onRetry = vi.fn();
    render(
      <I18nProvider i18n={i18n}>
        <MailboxDisplayProvider value={displays}>
          <FailedMailboxesNote
            failedAccountIds={result.current.failedAccountIds}
            onRetry={onRetry}
          />
        </MailboxDisplayProvider>
      </I18nProvider>,
    );
    expect(screen.getByText("Work couldn't be loaded")).toBeTruthy();
    expect(screen.queryByText(/Home/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows nothing when every mailbox loaded", () => {
    render(
      <I18nProvider i18n={i18n}>
        <FailedMailboxesNote failedAccountIds={[]} onRetry={() => {}} />
      </I18nProvider>,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

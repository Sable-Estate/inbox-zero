// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  expectPhoneReadyButtons,
  isShownAtWidth,
} from "@/components/email-list/touch-target.test-utils";
import type { ParsedMessage } from "@/utils/types";
import { MessageActionsMenu } from "./MessageActionsMenu";

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({
    emailAccountId: "account-1",
    provider: "google",
    userEmail: "user@example.com",
  }),
}));
vi.mock("@/utils/actions/email-account-cookie", () => ({
  setLastEmailAccountAction: vi.fn(),
}));
vi.mock("@/providers/ChatProvider", () => ({ useChat: () => ({}) }));
vi.mock("@/components/email-list/message-header-actions", () => ({
  useMessageHeaderActions: () => ({
    onReplyAll: vi.fn(),
    onForward: vi.fn(),
  }),
}));
vi.mock("@/app/(app)/[emailAccountId]/assistant/FixWithChat", () => ({
  FixWithChat: () => null,
}));
vi.mock("@/components/AddToProject", () => ({
  AddToProjectMenuItem: () => null,
}));
vi.mock("@/app/(app)/[emailAccountId]/assistant/ResultDisplay", () => ({
  getRuleResultReasonDisplay: () => null,
}));
vi.mock("@/components/RuleActions", () => ({ RuleActions: () => null }));

afterEach(cleanup);

describe("MessageActionsMenu on a phone", () => {
  function renderMenu() {
    return render(
      <MessageActionsMenu
        isLoadingPlans={false}
        message={
          {
            id: "m1",
            threadId: "t1",
            headers: {
              subject: "Hello",
              from: "a@example.com",
              to: "b@example.com",
            },
          } as unknown as ParsedMessage
        }
        plans={[]}
        showFixWithChat={false}
      />,
    );
  }

  it("gives its button a name and 44 px up to the phone width of the app", () => {
    const { container } = renderMenu();
    expectPhoneReadyButtons(container, "md");
  });

  it("holds Reply all and Forward at 700 px, where the header no longer shows them", () => {
    renderMenu();
    const trigger = screen.getByRole("button", {
      name: "More message actions",
    });
    fireEvent.keyDown(trigger, { key: "Enter" });
    for (const name of ["Reply all", "Forward"]) {
      const item = screen.getByRole("menuitem", { name });
      for (const width of [390, 640, 700, 767]) {
        expect(isShownAtWidth(item, width), `${name} at ${width}`).toBe(true);
      }
      expect(isShownAtWidth(item, 768)).toBe(false);
    }
  });
});

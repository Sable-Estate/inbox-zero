/** @vitest-environment jsdom */

import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { threadsQueryToPredicate } from "@/utils/mail-engine/threads-query";
import { useEngineMailThreads } from "./use-engine-mail-threads";
import { mailPredicateSchema } from "@inboxzero/mail-core/queries";
import {
  labelNamesToAccountScopedPredicate,
  useCombinedMailThreads,
} from "./use-combined-mail-threads";

vi.mock("./use-engine-mail-threads", () => ({
  useEngineMailThreads: vi.fn(() => ({ threads: [] })),
}));
vi.mock("swr", () => ({
  default: vi.fn(() => ({ data: undefined })),
  useSWRConfig: () => ({ fetcher: undefined }),
}));

describe("useCombinedMailThreads folder", () => {
  const accounts = [
    { id: "gmail-1", email: "a@example.com", name: null, image: null },
    { id: "outlook-1", email: "b@example.org", name: null, image: null },
  ];

  it.each([
    "sent",
    "draft",
    "archive",
    "spam",
    "trash",
    "snoozed",
    "starred",
  ])("passes %s on to the predicate for a Gmail and an Outlook mailbox", (folder) => {
    renderHook(() =>
      useCombinedMailThreads({
        accounts,
        emailAccountId: "gmail-1",
        enabled: true,
        folder,
        isUnread: false,
      }),
    );
    const call = vi.mocked(useEngineMailThreads).mock.lastCall![0];
    expect(call.accountIds).toEqual(["gmail-1", "outlook-1"]);
    expect(threadsQueryToPredicate(call.query)).toEqual(
      threadsQueryToPredicate({ type: folder }),
    );
    expect(call.query.type).toBe(folder);
  });

  it("stays on the inbox without a folder", () => {
    renderHook(() =>
      useCombinedMailThreads({
        accounts,
        emailAccountId: "gmail-1",
        enabled: true,
        isUnread: false,
      }),
    );
    expect(vi.mocked(useEngineMailThreads).mock.lastCall![0].query).toEqual({
      type: "inbox",
    });
  });
});

describe("labelNamesToAccountScopedPredicate", () => {
  it("resolves the same label name to each account's own label id", () => {
    expect(
      labelNamesToAccountScopedPredicate({
        accountIds: ["acc-1", "acc-2"],
        labelNames: ["Customers"],
        labelsByAccount: {
          "acc-1": {
            "label-a": { id: "label-a", name: "Customers", type: "user" },
          },
          "acc-2": {
            "label-b": { id: "label-b", name: "Customers", type: "user" },
          },
        },
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        {
          kind: "any",
          predicates: [
            {
              kind: "membership",
              membership: "label",
              id: "label-a",
              accountId: "acc-1",
            },
            {
              kind: "membership",
              membership: "label",
              id: "label-b",
              accountId: "acc-2",
            },
          ],
        },
      ],
    });
  });

  it("does not let the same label id on another account match a different name", () => {
    expect(
      labelNamesToAccountScopedPredicate({
        accountIds: ["acc-1", "acc-2"],
        labelNames: ["Customers"],
        labelsByAccount: {
          "acc-1": {
            shared: { id: "shared", name: "Customers", type: "user" },
          },
          "acc-2": {
            shared: { id: "shared", name: "Suppliers", type: "user" },
          },
        },
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        {
          kind: "any",
          predicates: [
            {
              kind: "membership",
              membership: "label",
              id: "shared",
              accountId: "acc-1",
            },
          ],
        },
      ],
    });
  });

  it("matches no rows while selected label mappings are unloaded", () => {
    expect(
      labelNamesToAccountScopedPredicate({
        accountIds: ["acc-1"],
        labelNames: ["Customers"],
        labelsByAccount: {},
      }),
    ).toEqual({
      kind: "all",
      predicates: [
        { kind: "role", role: "inbox" },
        { kind: "any", predicates: [] },
      ],
    });
  });

  it("chunks more than 32 account labels into schema-valid OR groups", () => {
    const accountIds = Array.from({ length: 40 }, (_, index) => `acc-${index}`);
    const labelsByAccount = Object.fromEntries(
      accountIds.map((accountId) => [
        accountId,
        {
          label: { id: `label-${accountId}`, name: "Customers", type: "user" },
        },
      ]),
    );

    const predicate = labelNamesToAccountScopedPredicate({
      accountIds,
      labelNames: ["Customers"],
      labelsByAccount,
    });

    expect(mailPredicateSchema.parse(predicate)).toEqual(predicate);
  });
});

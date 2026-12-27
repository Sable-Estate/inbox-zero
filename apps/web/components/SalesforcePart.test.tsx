// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SalesforcePart } from "@/components/SalesforcePart";
import type { SalesforcePart as Part } from "@/utils/crm/part";

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc_1" }),
}));

const account = {
  kind: "account" as const,
  id: "001A",
  name: "Northwind Made-Up",
  url: "https://made-up.my.salesforce.com/lightning/r/Account/001A/view",
  fields: { Industry: "Retail" },
};

function show(answer: Part | Error, asksToLink = false) {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const view = render(
    <SWRConfig
      value={{ fetcher, dedupingInterval: 0, provider: () => new Map() }}
    >
      <p>The page itself</p>
      <SalesforcePart endpoint="/api/x" asksToLink={asksToLink} />
    </SWRConfig>,
  );
  return { view, calls: () => calls };
}

afterEach(cleanup);

describe("Salesforce part", () => {
  it("says when to try again after a pause part way", async () => {
    show({
      status: "ok",
      retryAfterSeconds: 120,
      views: [
        {
          match: "email",
          person: null,
          account,
          deals: [],
          cases: [],
          ownerName: null,
        },
      ],
    });
    expect(await screen.findByText("Northwind Made-Up")).toBeTruthy();
    expect(
      await screen.findByText(/Salesforce asked for a pause\. Try again in/),
    ).toBeTruthy();
  });

  it("shows the account, an open deal with its amount and currency, and a link", async () => {
    show({
      status: "ok",
      views: [
        {
          match: "domain",
          person: null,
          account,
          deals: [
            {
              kind: "deal",
              id: "006A",
              name: "Spring renewal",
              url: "https://made-up.my.salesforce.com/lightning/r/Opportunity/006A/view",
              fields: {
                StageName: "Negotiation",
                Amount: 12_000,
                CurrencyIsoCode: "EUR",
                CloseDate: "2027-03-01",
              },
            },
          ],
          cases: [],
          ownerName: "Olive Owner",
        },
      ],
    });
    expect(await screen.findByText("Northwind Made-Up")).toBeTruthy();
    expect(screen.getByText("Same company")).toBeTruthy();
    expect(screen.getByText(/Negotiation/).textContent).toMatch(
      /12,000|12.000/,
    );
    expect(screen.getByText(/€|EUR/)).toBeTruthy();
    expect(screen.getAllByText("Open in Salesforce").length).toBeGreaterThan(1);
    expect(screen.getByText("Olive Owner")).toBeTruthy();
  });

  it("is not there when nothing was found", async () => {
    const { view } = show({ status: "none" });
    await vi.waitFor(() =>
      expect(view.container.querySelector("section")).toBeNull(),
    );
    expect(screen.getByText("The page itself")).toBeTruthy();
  });

  it("stays quiet on a contact page without a link, asks on a project page", async () => {
    const quiet = show({ status: "not_linked" }, false);
    await vi.waitFor(() =>
      expect(quiet.view.container.querySelector("section")).toBeNull(),
    );
    cleanup();
    show({ status: "not_linked" }, true);
    expect(await screen.findByText("Link Salesforce to see this")).toBeTruthy();
  });

  it("offers Reconnect when the link was lost", async () => {
    show({ status: "reconnect" });
    expect(await screen.findByText("Reconnect")).toBeTruthy();
  });

  it("says Salesforce didn't answer and lets the page stand, with Try again", async () => {
    const { calls } = show({ status: "slow" });
    const retry = await screen.findByText("Try again");
    expect(screen.getByText("The page itself")).toBeTruthy();
    fireEvent.click(retry);
    await vi.waitFor(() => expect(calls()).toBe(2));
  });

  it("treats a failed request like a slow one", async () => {
    show(new Error("network"));
    expect(await screen.findByText("Try again")).toBeTruthy();
    expect(screen.getByText("The page itself")).toBeTruthy();
  });
});

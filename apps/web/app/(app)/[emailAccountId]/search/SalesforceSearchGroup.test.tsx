// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SalesforceSearchGroup } from "@/app/(app)/[emailAccountId]/search/SalesforceSearchGroup";

vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));

function show(answer: unknown) {
  render(
    <SWRConfig
      value={{
        fetcher: async () => answer,
        dedupingInterval: 0,
        provider: () => new Map(),
      }}
    >
      <SalesforceSearchGroup text="northwind" emailAccountId="acc_1" />
    </SWRConfig>,
  );
}
afterEach(cleanup);

describe("Salesforce search group", () => {
  it("lists what Salesforce found, each opening in Salesforce", async () => {
    show({
      status: "ok",
      records: [
        {
          kind: "account",
          id: "001A",
          name: "Northwind Made-Up",
          url: "https://made-up.my.salesforce.com/x",
          fields: {},
        },
      ],
    });
    const link = await screen.findByText("Northwind Made-Up");
    expect(link.getAttribute("href")).toBe(
      "https://made-up.my.salesforce.com/x",
    );
  });

  it("names itself when it did not answer", async () => {
    show({ status: "slow" });
    expect(await screen.findByText("Salesforce didn't answer.")).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("says when to try again after a pause, without a retry button", async () => {
    show({ status: "busy", retryAfterSeconds: 120 });
    expect(
      await screen.findByText(/Salesforce asked for a pause\. Try again in/),
    ).toBeTruthy();
    expect(screen.queryByText("Try again")).toBeNull();
  });

  it("does not ask for text longer than the route takes", async () => {
    let asked = 0;
    render(
      <SWRConfig
        value={{
          fetcher: async () => {
            asked++;
            return { status: "none" };
          },
          provider: () => new Map(),
        }}
      >
        <SalesforceSearchGroup text={"a".repeat(201)} emailAccountId="acc_1" />
      </SWRConfig>,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(asked).toBe(0);
    expect(screen.queryByText("Salesforce")).toBeNull();
  });

  it("sends a lost link to Reconnect, as a link", async () => {
    show({ status: "reconnect" });
    const link = await screen.findByText("Reconnect");
    expect(link.closest("a")?.getAttribute("href")).toBe("/acc_1/integrations");
  });

  it("is not there without a link", async () => {
    show({ status: "not_linked" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Salesforce")).toBeNull();
  });
});

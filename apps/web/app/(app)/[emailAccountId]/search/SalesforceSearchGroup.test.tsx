// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it } from "vitest";
import { SalesforceSearchGroup } from "@/app/(app)/[emailAccountId]/search/SalesforceSearchGroup";

function show(answer: unknown) {
  render(
    <SWRConfig
      value={{
        fetcher: async () => answer,
        dedupingInterval: 0,
        provider: () => new Map(),
      }}
    >
      <SalesforceSearchGroup text="northwind" />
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

  it("is not there without a link", async () => {
    show({ status: "not_linked" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Salesforce")).toBeNull();
  });
});

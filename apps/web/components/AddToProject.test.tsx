// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { Provider } from "jotai";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({ execute: vi.fn(), isExecuting: false }),
}));
vi.mock("@/utils/actions/projects", () => ({
  addToProjectAction: {},
  createProjectAction: {},
}));
vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
  getActionErrorMessage: () => "x",
}));

import { AddToProjectMenuItem } from "@/components/AddToProject";

const target = { kind: "message", emailAccountId: "a", id: "m" } as const;

function menu(
  enabled: boolean,
  canAdd: boolean,
  source: "gmail" | "dropbox" | "microsoft_mail" = "gmail",
  offered: string[] = ["gmail", "raven_drive"],
) {
  const calls: string[] = [];
  render(
    <Provider>
      <SWRConfig
        value={{
          fetcher: async (url: string) => {
            calls.push(url);
            return {
              enabled,
              sources: enabled ? offered : [],
            };
          },
          dedupingInterval: 0,
        }}
      >
        <DropdownMenu open>
          <DropdownMenuTrigger>open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <AddToProjectMenuItem
              target={target}
              source={source}
              canAdd={canAdd}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </SWRConfig>
    </Provider>,
  );
  return calls;
}

afterEach(cleanup);

describe("Add to project in a menu", () => {
  it("is not there when the engine is off or the person has no organization: only the server flag is asked", async () => {
    const calls = menu(false, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("Add to project")).toBeNull();
    expect(calls).toEqual(["/api/user/projects/enabled"]);
  });

  it("is not there for a source whose content we may not read (Dropbox, Box), nor for a draft", async () => {
    menu(true, true, "dropbox");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("Add to project")).toBeNull();
    cleanup();
    menu(true, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("Add to project")).toBeNull();
  });

  it("is there where projects exist and the content can be read", async () => {
    menu(true, true);
    expect(await screen.findByText("Add to project")).toBeDefined();
  });

  it("is there for Outlook mail once the server offers it, and not before", async () => {
    menu(true, true, "microsoft_mail", ["microsoft_mail"]);
    expect(await screen.findByText("Add to project")).toBeDefined();
    cleanup();
    menu(true, true, "microsoft_mail");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("Add to project")).toBeNull();
  });
});

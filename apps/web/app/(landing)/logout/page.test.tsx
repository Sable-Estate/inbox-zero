/** @vitest-environment jsdom */

import React from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

const { mockLogOut, mockUseSearchParams } = vi.hoisted(() => ({
  mockLogOut: vi.fn(),
  mockUseSearchParams: vi.fn(),
}));

vi.mock("@/utils/user", () => ({ logOut: mockLogOut }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => mockUseSearchParams(),
}));
vi.mock("@/components/Loading", () => ({ Loading: () => null }));
vi.mock("@/components/layouts/ClientBasicLayout", () => ({
  ClientBasicLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

import LogoutPage from "@/app/(landing)/logout/page";

const ravenNext = `/raven/continue?state=${"s".repeat(43)}&code_challenge=${"c".repeat(43)}`;

describe("logout page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLogOut.mockResolvedValue(undefined);
    mockUseSearchParams.mockReturnValue({ get: () => null });
  });
  afterEach(cleanup);

  it("keeps the Raven hand-off address on the way back to login", async () => {
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? ravenNext : null),
    });
    render(<LogoutPage />);
    await waitFor(() => {
      expect(mockLogOut).toHaveBeenCalledWith(
        `/login?signedOut=1&next=${encodeURIComponent(ravenNext)}`,
      );
    });
  });

  it.each([
    ["another next", "/settings/profile"],
    ["an outside address", "https://outside.example.test/x"],
    ["no next", null],
  ])("lands on the plain signed-out login for %s", async (_name, next) => {
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? next : null),
    });
    render(<LogoutPage />);
    await waitFor(() => {
      expect(mockLogOut).toHaveBeenCalledWith("/login?signedOut=1");
    });
  });
});

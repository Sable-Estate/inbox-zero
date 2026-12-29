// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DevicesResponse } from "@/app/api/user/devices/route";

const mocks = vi.hoisted(() => ({
  data: undefined as unknown,
  mutate: vi.fn(),
  signOutDevice: vi.fn(),
  signOutOthers: vi.fn(),
  revokeApp: vi.fn(),
  deactivateKey: vi.fn(),
  reactivateKey: vi.fn(),
  disconnect: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  deleteOptions: undefined as any,
  deleteExecute: vi.fn(),
}));

vi.mock("@/components/LoadingContent", () => ({
  LoadingContent: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/utils/branding", () => ({ BRAND_NAME: "Raven" }));
vi.mock("@/hooks/useDevices", () => ({
  useDevices: () => ({
    data: mocks.data,
    isLoading: false,
    error: undefined,
    mutate: mocks.mutate,
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/components/Toast", () => ({
  toastSuccess: mocks.toastSuccess,
  toastError: mocks.toastError,
}));
vi.mock("@/utils/actions/devices", () => ({
  signOutDeviceAction: mocks.signOutDevice,
  signOutOtherDevicesAction: mocks.signOutOthers,
}));
vi.mock("@/utils/actions/api-key", () => ({
  revokeMcpConnectionAction: mocks.revokeApp,
  deactivateApiKeyAction: mocks.deactivateKey,
  reactivateApiKeyAction: mocks.reactivateKey,
}));
vi.mock("@/app/(app)/settings/devices/disconnect-connection", () => ({
  disconnectConnection: mocks.disconnect,
}));
vi.mock("@/hooks/useDeleteEmailAccount", () => ({
  useDeleteEmailAccount: (options: unknown) => {
    mocks.deleteOptions = options;
    return { execute: mocks.deleteExecute, isExecuting: false };
  },
}));
vi.mock("@/app/(app)/settings/devices/DevicesHistory", () => ({
  DevicesHistory: () => null,
}));

import { DevicesAndApps } from "@/app/(app)/settings/devices/DevicesAndApps";

const browser = (name: string, os: string) =>
  ({ kind: "browser", browser: name, os }) as const;

function overview(partial: Partial<DevicesResponse> = {}): DevicesResponse {
  return {
    canManageAiApps: true,
    devices: [],
    aiApps: [],
    accessKeys: [],
    connections: [],
    ...partial,
  };
}

const devices = [
  {
    id: "s-here",
    signedInAt: "2026-12-12T09:00:00.000Z",
    device: browser("Chrome", "Windows"),
    isCurrent: true,
  },
  {
    id: "s-phone",
    signedInAt: "2026-12-10T09:00:00.000Z",
    device: { kind: "iphone-app" } as const,
    isCurrent: false,
  },
  {
    id: "s-mac",
    signedInAt: "2026-12-01T09:00:00.000Z",
    device: { kind: "mac-app" } as const,
    isCurrent: false,
  },
];

const calendar = {
  kind: "calendar",
  id: "cal-1",
  provider: "google",
  emailAccountId: "mailbox-2",
  mailboxEmail: "second@example.com",
  isPrimaryMailbox: false,
  name: "Google Calendar",
  address: "cal@example.com",
  status: "connected",
  reconnectPath: "/mailbox-2/calendars",
} as const;

describe("Devices and connected apps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mutate.mockResolvedValue(undefined);
    for (const mock of [
      mocks.signOutDevice,
      mocks.signOutOthers,
      mocks.revokeApp,
      mocks.deactivateKey,
      mocks.reactivateKey,
    ]) {
      mock.mockResolvedValue({ data: {} });
    }
    mocks.disconnect.mockResolvedValue(true);
  });
  afterEach(cleanup);

  it("empty lists say so in one line each and show no button", () => {
    mocks.data = overview();
    render(<DevicesAndApps />);

    expect(screen.getByText("You are not signed in anywhere.")).toBeTruthy();
    expect(screen.getByText("No AI apps are connected.")).toBeTruthy();
    expect(screen.getByText("Nothing is connected yet.")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("this device has no button; the phone and others each have Sign out", () => {
    mocks.data = overview({ devices: [...devices] });
    render(<DevicesAndApps />);

    expect(screen.getByText("This device")).toBeTruthy();
    expect(screen.getByText("Chrome on Windows, in use now")).toBeTruthy();
    expect(screen.getByText("iPhone app")).toBeTruthy();
    expect(screen.getByText("Mac app")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Sign out" })).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: "Sign out all other devices" }),
    ).toBeTruthy();
    expect(
      screen.getByText("AI apps stay connected when you sign a device out."),
    ).toBeTruthy();
  });

  it("Sign out: the row goes at once, the result is read out, focus moves to the next row", async () => {
    mocks.data = overview({ devices: [...devices] });
    render(<DevicesAndApps />);
    const [phoneButton, macButton] = screen.getAllByRole("button", {
      name: "Sign out",
    });
    phoneButton.focus();

    await act(async () => {
      fireEvent.click(phoneButton);
    });

    expect(mocks.signOutDevice).toHaveBeenCalledWith({ sessionId: "s-phone" });
    expect(screen.queryByText("iPhone app")).toBeNull();
    expect(document.activeElement).toBe(macButton);
    expect(screen.getByRole("status").textContent).toBe(
      "Signed out. That device stops within a minute.",
    );
    expect(mocks.toastSuccess).toHaveBeenCalled();
  });

  it("a failed sign out brings the row back with one plain sentence", async () => {
    mocks.signOutDevice.mockResolvedValue({ serverError: "boom" });
    mocks.data = overview({ devices: [...devices] });
    render(<DevicesAndApps />);

    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Sign out" })[0]);
    });

    await waitFor(() => expect(screen.getByText("iPhone app")).toBeTruthy());
    expect(screen.getByRole("status").textContent).toBe(
      "Couldn't sign out that device. Try again.",
    );
    expect(mocks.toastError).toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it("signed in by email code: AI apps and keys are listed without a dead button, with one line why", () => {
    mocks.data = overview({
      canManageAiApps: false,
      aiApps: [{ id: "app-1", name: "Notes helper" }],
      accessKeys: [
        { id: "key-1", name: "Report", emailAccountId: "mailbox-1" },
      ],
      connections: [{ ...calendar }],
    });
    render(<DevicesAndApps />);

    expect(screen.getByText("Notes helper")).toBeTruthy();
    expect(screen.getByText("Access key: Report")).toBeTruthy();
    expect(screen.getByText(/You signed in with an email code/)).toBeTruthy();
    // Only the calendar can still be disconnected.
    expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(
      1,
    );
  });

  it("access key: Disconnect offers Undo, and Undo turns the same key on again", async () => {
    mocks.data = overview({
      accessKeys: [
        { id: "key-1", name: "Report", emailAccountId: "mailbox-2" },
      ],
      connections: [{ ...calendar }],
    });
    render(<DevicesAndApps />);

    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    });

    expect(mocks.deactivateKey).toHaveBeenCalledWith("mailbox-2", {
      id: "key-1",
    });
    const toast = mocks.toastSuccess.mock.calls[0][0];
    expect(toast.description).toBe("Disconnected");
    expect(toast.action.label).toBe("Undo");

    await act(async () => {
      await toast.action.onClick();
    });

    expect(mocks.reactivateKey).toHaveBeenCalledWith("mailbox-2", {
      id: "key-1",
    });
  });

  describe("when Undo does not work", () => {
    async function pressUndo() {
      mocks.data = overview({
        accessKeys: [
          { id: "key-1", name: "Report", emailAccountId: "mailbox-2" },
        ],
        connections: [{ ...calendar }],
      });
      render(<DevicesAndApps />);
      await act(async () => {
        fireEvent.click(
          screen.getAllByRole("button", { name: "Disconnect" })[0],
        );
      });
      const toast = mocks.toastSuccess.mock.calls[0][0];
      await act(async () => {
        await toast.action.onClick();
      });
    }

    it("shows the reason of a refusal", async () => {
      mocks.reactivateKey.mockResolvedValue({
        serverError:
          "This access key has run out, so it can't be turned back on.",
      });
      await pressUndo();
      expect(mocks.toastError).toHaveBeenCalledWith({
        description:
          "This access key has run out, so it can't be turned back on.",
      });
    });

    it("shows the short text for a general error", async () => {
      mocks.reactivateKey.mockResolvedValue({
        serverError: "An unknown error occurred.",
      });
      await pressUndo();
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Couldn't undo that. Try again.",
      });
    });

    it("shows the short text for a rejected call", async () => {
      mocks.reactivateKey.mockRejectedValue(new Error("network"));
      await pressUndo();
      expect(mocks.toastError).toHaveBeenCalledWith({
        description: "Couldn't undo that. Try again.",
      });
    });
  });

  it("a disconnected calendar offers Connect again, not Undo; its row is for its own mailbox", async () => {
    mocks.data = overview({ connections: [{ ...calendar }] });
    render(<DevicesAndApps />);

    expect(screen.getByText(/second@example.com/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    });

    expect(mocks.disconnect).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "mailbox-2", id: "cal-1" }),
    );
    expect(mocks.toastSuccess.mock.calls[0][0].action.label).toBe(
      "Connect again",
    );
  });

  it("a row that needs linking says so; a mailbox says Remove", () => {
    const second = {
      ...calendar,
      kind: "mailbox",
      id: "mailbox-1",
      emailAccountId: "mailbox-1",
      name: "Gmail",
      address: "first@example.com",
    } as const;
    mocks.data = overview({
      connections: [
        second,
        {
          ...calendar,
          kind: "mailbox",
          id: "mailbox-2",
          name: "Gmail",
          address: "second@example.com",
          status: "needs-linking",
        },
      ],
    });
    render(<DevicesAndApps />);

    expect(screen.getByText(/Needs to be linked again/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("the only mailbox has no Remove button", () => {
    mocks.data = overview({
      connections: [{ ...calendar, kind: "mailbox", id: "mailbox-2" }],
    });
    render(<DevicesAndApps />);

    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("never shows the words the person should not have to learn", () => {
    mocks.data = overview({
      devices: [...devices],
      aiApps: [{ id: "app-1", name: "Notes helper" }],
      accessKeys: [
        { id: "key-1", name: "Report", emailAccountId: "mailbox-2" },
      ],
      connections: [{ ...calendar }],
    });
    const { container } = render(<DevicesAndApps />);

    expect(container.textContent).not.toMatch(
      /\b(MCP|OAuth|session|scope|token)s?\b/i,
    );
  });

  it("signed in by email code: other devices can still be signed out", () => {
    mocks.data = overview({ canManageAiApps: false, devices: [...devices] });
    render(<DevicesAndApps />);

    expect(
      screen.getAllByRole("button", { name: /Sign out/ }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/to sign out other devices/)).toBeNull();
  });

  it("a paused tool says Paused, not that it needs linking", () => {
    mocks.data = overview({
      connections: [{ ...calendar, kind: "tool", status: "paused" }],
    });
    render(<DevicesAndApps />);

    expect(screen.getByText(/Paused/)).toBeTruthy();
    expect(screen.queryByText(/Needs to be linked again/)).toBeNull();
  });

  it("a mailbox row stays until the removal worked, so a failure leaves it and its action mounted", async () => {
    mocks.data = overview({
      connections: [
        {
          ...calendar,
          kind: "mailbox",
          id: "mailbox-1",
          emailAccountId: "mailbox-1",
          name: "Other",
          address: "first@example.com",
        },
        {
          ...calendar,
          kind: "mailbox",
          id: "mailbox-2",
          name: "Gmail",
          address: "second@example.com",
        },
      ],
    });
    render(<DevicesAndApps />);

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" }).at(-1)!);
    expect(mocks.deleteExecute).toHaveBeenCalledWith({
      emailAccountId: "mailbox-2",
    });
    expect(screen.getByText("Gmail")).toBeTruthy();

    act(() => mocks.deleteOptions.onRemoved());
    expect(screen.queryByText("Gmail")).toBeNull();
  });
});

// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  data: undefined as unknown,
  options: undefined as any,
  mutate: vi.fn(),
  execute: vi.fn(),
  actionOptions: undefined as any,
}));

vi.mock("swr", () => ({
  default: (_key: string, options: unknown) => {
    state.options = options;
    return { data: state.data, mutate: state.mutate };
  },
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: (_action: unknown, options: unknown) => {
    state.actionOptions = options;
    return { execute: state.execute, isExecuting: false };
  },
}));
vi.mock("@/utils/actions/drive-preference", () => ({
  updateRavenDrivePreferenceAction: vi.fn(),
}));
vi.mock("@/components/Toast", () => ({ toastError: vi.fn() }));

import { RavenDriveSection } from "@/app/(app)/settings/RavenDriveSection";

const ready = {
  configured: true,
  enabled: true,
  ready: true,
  linkEnded: false,
};

describe("settings: Raven Drive", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("is absent when the server has no drive, and while loading", () => {
    state.data = { configured: false };
    const { container, rerender } = render(<RavenDriveSection />);
    expect(container.innerHTML).toBe("");
    state.data = undefined;
    rerender(<RavenDriveSection />);
    expect(container.innerHTML).toBe("");
  });

  it("off keeps the files and only stores the choice", () => {
    state.data = { ...ready, enabled: true };
    render(<RavenDriveSection />);
    fireEvent.click(screen.getByRole("switch", { name: "Raven Drive" }));
    expect(state.execute).toHaveBeenCalledWith({ enabled: false });

    cleanup();
    state.data = { ...ready, enabled: false };
    render(<RavenDriveSection />);
    expect(screen.getByText("Your files are kept.")).toBeTruthy();
  });

  it("on sets up again: says so and asks every few seconds, for two minutes at most", () => {
    vi.useFakeTimers();
    state.data = { ...ready, ready: false };
    render(<RavenDriveSection />);
    expect(screen.getByText("Raven Drive is being set up")).toBeTruthy();
    expect(state.options.refreshInterval(state.data)).toBe(3000);
    expect(state.options.refreshInterval({ ...ready })).toBe(0);

    act(() => {
      vi.advanceTimersByTime(2 * 60 * 1000 + 1);
    });
    expect(state.options.refreshInterval(state.data)).toBe(0);
    expect(screen.queryByText("Raven Drive is being set up")).toBeNull();
    expect(
      screen.getByText(
        "Setting up is taking longer. It will finish on its own.",
      ),
    ).toBeTruthy();
  });

  it("switching on starts a fresh two minutes", () => {
    vi.useFakeTimers();
    state.data = { ...ready, enabled: false, ready: false };
    render(<RavenDriveSection />);
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(
      state.options.refreshInterval({ ...ready, enabled: true, ready: false }),
    ).toBe(0);
    state.actionOptions.onSuccess({ input: { enabled: true } });
    expect(state.mutate).toHaveBeenCalled();
  });

  it("link ended shows who to ask, with no switch", () => {
    state.data = { ...ready, linkEnded: true };
    render(<RavenDriveSection />);
    expect(screen.getByText("Ask your administrator")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(state.options.refreshInterval(state.data)).toBe(0);
  });
});

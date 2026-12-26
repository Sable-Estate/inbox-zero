/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SentMessageOpenStatus } from "@/components/email-list/SentMessageOpenStatus";

describe("SentMessageOpenStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-11T14:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("describes an unopened message", () => {
    render(
      <SentMessageOpenStatus
        open={{ firstOpenedAt: null, lastOpenedAt: null, openCount: 0 }}
      />,
    );
    expect(screen.getByText("No open seen")).toBeTruthy();
    expect(screen.getByText("Some mail apps don't report it")).toBeTruthy();
    expect(screen.queryByText(/Not opened yet/)).toBeNull();
  });

  it("says delivery only when just an automatic load was seen", () => {
    render(
      <SentMessageOpenStatus
        open={{
          firstOpenedAt: null,
          lastOpenedAt: null,
          openCount: 0,
          autoLoadedAt: "2026-09-11T12:00:00.000Z",
        }}
      />,
    );
    expect(
      screen.getByText("Delivered. Can't tell if it was read"),
    ).toBeTruthy();
  });

  it("says opened by someone with more than one recipient", () => {
    render(
      <SentMessageOpenStatus
        recipientCount={2}
        open={{
          firstOpenedAt: "2026-09-11T12:00:00.000Z",
          lastOpenedAt: "2026-09-11T12:00:00.000Z",
          openCount: 1,
        }}
      />,
    );
    expect(
      screen.getByText("Opened by someone about 2 hours ago"),
    ).toBeTruthy();
  });

  it("describes a single open", () => {
    render(
      <SentMessageOpenStatus
        open={{
          firstOpenedAt: "2026-09-11T12:00:00.000Z",
          lastOpenedAt: "2026-09-11T12:00:00.000Z",
          openCount: 1,
        }}
      />,
    );
    expect(screen.getByText("Opened about 2 hours ago")).toBeTruthy();
  });

  it("describes repeated opens", () => {
    render(
      <SentMessageOpenStatus
        open={{
          firstOpenedAt: "2026-09-11T10:00:00.000Z",
          lastOpenedAt: "2026-09-11T12:00:00.000Z",
          openCount: 3,
        }}
      />,
    );
    expect(
      screen.getByText("Opened 3 times · Last opened about 2 hours ago"),
    ).toBeTruthy();
  });
});

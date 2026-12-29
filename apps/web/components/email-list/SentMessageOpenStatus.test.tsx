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

  const noOpen = { firstOpenedAt: null, lastOpenedAt: null, openCount: 0 };

  it("says not delivered in the warning colour, with text for screen readers", () => {
    const { container } = render(
      <SentMessageOpenStatus
        notDeliveredAt="2026-09-11T12:00:00.000Z"
        repliedAt="2026-09-11T13:00:00.000Z"
        open={noOpen}
      />,
    );
    expect(screen.getAllByText("Not delivered").length).toBeGreaterThan(0);
    expect(container.querySelector(".text-amber-600")).not.toBeNull();
    expect(container.querySelector(".sr-only")?.textContent).toContain(
      "Not delivered",
    );
    expect(screen.getByText("Replied about 1 hour ago")).toBeTruthy();
  });

  it("says plain Not delivered when every recipient failed", () => {
    render(
      <SentMessageOpenStatus
        recipientCount={2}
        notDeliveredAt="2026-09-11T12:00:00.000Z"
      />,
    );
    expect(screen.getAllByText("Not delivered").length).toBeGreaterThan(0);
  });

  it("names the failed address and shows the answer beside it in one line", () => {
    render(
      <SentMessageOpenStatus
        recipientCount={2}
        notDeliveredAt="2026-09-11T12:00:00.000Z"
        notDeliveredToSome={{ address: "ann@example.com" }}
        repliedAt="2026-09-11T13:00:00.000Z"
      />,
    );
    expect(
      screen.getAllByText(
        "Not delivered to ann@example.com · Replied about 1 hour ago",
      ).length,
    ).toBeGreaterThan(0);
  });

  it("says Not delivered to everyone when the failed address is not known", () => {
    render(
      <SentMessageOpenStatus
        recipientCount={2}
        notDeliveredAt="2026-09-11T12:00:00.000Z"
        notDeliveredToSome={{}}
      />,
    );
    expect(
      screen.getAllByText("Not delivered to everyone").length,
    ).toBeGreaterThan(0);
  });

  it("shows replied without any picture row", () => {
    render(<SentMessageOpenStatus repliedAt="2026-09-11T12:00:00.000Z" />);
    expect(screen.getByText("Replied about 2 hours ago")).toBeTruthy();
  });

  it("shows nothing without a row, a notice or an answer", () => {
    const { container } = render(<SentMessageOpenStatus />);
    expect(container.textContent).toBe("");
  });

  it("prefers the file opening to the picture and lists the picture in the hint", () => {
    render(
      <SentMessageOpenStatus
        open={{
          ...noOpen,
          firstOpenedAt: "2026-09-11T12:00:00.000Z",
          lastOpenedAt: "2026-09-11T12:00:00.000Z",
          openCount: 1,
          fileFirstOpenedAt: "2026-09-11T13:00:00.000Z",
          fileLastOpenedAt: "2026-09-11T13:00:00.000Z",
          fileOpenCount: 1,
        }}
      />,
    );
    expect(screen.getByText("File opened about 1 hour ago")).toBeTruthy();
    expect(screen.getByText("Opened about 2 hours ago")).toBeTruthy();
  });

  it("says file opened by someone with several recipients", () => {
    render(
      <SentMessageOpenStatus
        recipientCount={3}
        open={{
          ...noOpen,
          fileFirstOpenedAt: "2026-09-11T12:00:00.000Z",
          fileOpenCount: 1,
        }}
      />,
    );
    expect(
      screen.getByText("File opened by someone about 2 hours ago"),
    ).toBeTruthy();
  });

  it("in the compact list shows only File opened or Opened", () => {
    const { container, rerender } = render(
      <SentMessageOpenStatus
        compact
        notDeliveredAt="2026-09-11T12:00:00.000Z"
      />,
    );
    expect(container.textContent).toBe("");
    rerender(<SentMessageOpenStatus compact open={noOpen} />);
    expect(container.textContent).toBe("");
    rerender(
      <SentMessageOpenStatus
        compact
        open={{ ...noOpen, fileFirstOpenedAt: "2026-09-11T12:00:00.000Z" }}
      />,
    );
    expect(container.textContent).toContain("File opened");
  });
});

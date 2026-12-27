// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: unknown }) => children,
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce(
        (acc, part, index) => acc + part + String(values[index] ?? ""),
        "",
      ),
    i18n: { _: (message: { message?: string }) => message.message ?? "" },
  }),
}));
vi.mock("@lingui/core/macro", () => ({
  msg: (strings: TemplateStringsArray) => ({ message: strings[0] }),
}));

import { CalendarList } from "./CalendarList";
import { WeeklyHoursEditor, useWeeklyHours } from "./WeeklyHoursEditor";

afterEach(cleanup);

describe("calendars: every switch and field has a name", () => {
  it("names the switch of each calendar after the calendar", () => {
    render(
      <CalendarList
        disabled={false}
        onToggleCalendar={vi.fn()}
        calendars={
          [
            {
              id: "cal-1",
              name: "Harbor team",
              isEnabled: true,
              primary: false,
              description: null,
              timezone: null,
            },
            {
              id: "cal-2",
              name: "Dock plans",
              isEnabled: false,
              primary: false,
              description: null,
              timezone: null,
            },
          ] as never
        }
      />,
    );
    expect(
      screen.getByRole("switch", { name: "Use Harbor team" }),
    ).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Use Dock plans" })).toBeTruthy();
  });

  it("names the start and end time of each range after its day", () => {
    function Editor() {
      const controller = useWeeklyHours([
        { weekday: 1, startMinutes: 540, endMinutes: 1020 },
      ] as never);
      return <WeeklyHoursEditor controller={controller} />;
    }
    render(<Editor />);
    for (const field of document.querySelectorAll('input[type="time"]')) {
      expect(field.getAttribute("aria-label")).toMatch(
        /^(Start|End) time, \w+/,
      );
    }
    expect(
      document.querySelectorAll('input[type="time"]').length,
    ).toBeGreaterThan(0);
  });
});

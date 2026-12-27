import { expect } from "vitest";

/**
 * Every button that a phone shows has a name for screen readers and a touch
 * area of at least 44 px. A button hidden on a phone is left out.
 */
export function expectPhoneReadyButtons(
  container: HTMLElement,
  width: "sm" | "md" = "sm",
) {
  const buttons = [
    ...container.querySelectorAll<HTMLElement>('button, [role="button"]'),
  ].filter((button) => !button.closest(`.max-${width}\\:hidden`));
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) {
    const name =
      button.getAttribute("aria-label") || button.textContent?.trim() || "";
    const described = `${button.outerHTML.slice(0, 120)}`;
    expect(name, `no name: ${described}`).not.toBe("");
    expect(button.className, `touch area: ${described}`).toContain(
      `max-${width}:min-h-11`,
    );
    expect(button.className, `touch area: ${described}`).toContain(
      `max-${width}:min-w-11`,
    );
  }
  return buttons.map(
    (button) => button.getAttribute("aria-label") || button.textContent?.trim(),
  );
}

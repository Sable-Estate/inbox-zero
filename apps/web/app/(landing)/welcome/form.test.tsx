// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { messages as en } from "@/locales/en/messages.po";
import { messages as fr } from "@/locales/fr/messages.po";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  completed: vi.fn(
    async (): Promise<{ serverError?: string } | undefined> => undefined,
  ),
  toastError: vi.fn(),
  isPremium: false,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("posthog-js/react", () => ({
  usePostHog: () => ({ capture: vi.fn() }),
}));
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_POSTHOG_ONBOARDING_SURVEY_ID: undefined },
}));
vi.mock("@/utils/actions/onboarding", () => ({
  completedOnboardingAction: mocks.completed,
  saveOnboardingAnswersAction: vi.fn(),
}));
vi.mock("@/hooks/useAnalytics", () => ({
  useOnboardingAnalytics: () => ({
    onStart: vi.fn(),
    onStepViewed: vi.fn(),
    onNext: vi.fn(),
    onSkip: vi.fn(),
    onComplete: vi.fn(),
  }),
}));
vi.mock("@/components/Toast", () => ({ toastError: mocks.toastError }));
vi.mock("@/hooks/useSignupEvent", () => ({ useSignUpEvent: vi.fn() }));
vi.mock("@/hooks/usePremium", () => ({
  usePremium: () => ({ isPremium: mocks.isPremium }),
}));

import { OnboardingForm } from "./form";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderForm(locale: "en" | "fr" = "en") {
  const i18n = setupI18n({ locale, messages: { en, fr } });
  return render(
    <I18nProvider i18n={i18n}>
      <OnboardingForm questionIndex={0} />
    </I18nProvider>,
  );
}

describe("welcome questions", () => {
  it("can be closed, which finishes them and goes on", async () => {
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith("/welcome-upgrade"),
    );
    expect(mocks.completed).toHaveBeenCalledOnce();
  });

  it("names the Close button in the language of the page", () => {
    renderForm("fr");
    expect(screen.getByRole("button", { name: "Fermer" })).toBeTruthy();
  });

  it("closes once however often it is pressed while it works", async () => {
    let finish: () => void = () => {};
    mocks.completed.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve(undefined))),
    );
    renderForm();
    const close = screen.getByRole("button", { name: "Close" });
    fireEvent.click(close);
    fireEvent.click(close);
    expect(close.hasAttribute("disabled")).toBe(true);
    finish();
    await waitFor(() => expect(mocks.push).toHaveBeenCalledOnce());
    expect(mocks.completed).toHaveBeenCalledOnce();
  });

  it.each([
    ["throws", () => mocks.completed.mockRejectedValueOnce(new Error("down"))],
    [
      "answers with an error",
      () => mocks.completed.mockResolvedValueOnce({ serverError: "down" }),
    ],
  ])("shows a message and can be pressed again when closing %s", async (_name, fail) => {
    fail();
    renderForm();
    const close = screen.getByRole("button", { name: "Close" });
    fireEvent.click(close);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledOnce());
    expect(mocks.push).not.toHaveBeenCalled();
    expect(close.hasAttribute("disabled")).toBe(false);
  });
});

// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  completed: vi.fn(async () => undefined),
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
vi.mock("@/hooks/useSignupEvent", () => ({ useSignUpEvent: vi.fn() }));
vi.mock("@/hooks/usePremium", () => ({
  usePremium: () => ({ isPremium: mocks.isPremium }),
}));

import { OnboardingForm } from "./form";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("welcome questions", () => {
  it("can be closed, which finishes them and goes on", async () => {
    render(<OnboardingForm questionIndex={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith("/welcome-upgrade"),
    );
    expect(mocks.completed).toHaveBeenCalledOnce();
  });
});

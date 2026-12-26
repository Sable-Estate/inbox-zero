/** @vitest-environment jsdom */

import React, { type ReactNode } from "react";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { msg } from "@lingui/core/macro";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useProjectError } from "./useProjectError";
import { PROJECT_UNAVAILABLE } from "@/utils/projects/messages";

(globalThis as { React?: typeof React }).React = React;

const unavailable = msg`This page isn't available`;
const i18n = setupI18n({
  locale: "xx",
  messages: {
    xx: { [unavailable.id]: "Translated sentence" },
  },
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <I18nProvider i18n={i18n}>{children}</I18nProvider>
);

describe("useProjectError", () => {
  it("shows a known sentence in the person's language", () => {
    const { result } = renderHook(() => useProjectError(), { wrapper });
    expect(result.current({ serverError: PROJECT_UNAVAILABLE })).toBe(
      "Translated sentence",
    );
  });

  it("shows an unknown text as it is", () => {
    const { result } = renderHook(() => useProjectError(), { wrapper });
    expect(result.current({ serverError: "Something else" })).toBe(
      "Something else",
    );
  });
});

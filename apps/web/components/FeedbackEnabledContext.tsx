"use client";

import { createContext, useContext, type ReactNode } from "react";

const FeedbackEnabledContext = createContext(false);

/** Whether the server has feedback set up, so its window exists to open. */
export function FeedbackEnabledProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return (
    <FeedbackEnabledContext.Provider value={enabled}>
      {children}
    </FeedbackEnabledContext.Provider>
  );
}

export function useFeedbackEnabled() {
  return useContext(FeedbackEnabledContext);
}

"use client";

import { useEffect, useState } from "react";

/** The Files screen stacks to a single pane at the app's phone width. */
export const FILES_PHONE_BREAKPOINT = 820;

export function useIsPhone() {
  const [isPhone, setIsPhone] = useState(false);

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${FILES_PHONE_BREAKPOINT}px)`);
    const onChange = () => setIsPhone(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return isPhone;
}

"use client";

import { createContext, useContext } from "react";
import type { MailboxDisplay } from "@/utils/mailbox/mailbox-display";

const MailboxDisplayContext = createContext<Record<string, MailboxDisplay>>({});

export const MailboxDisplayProvider = MailboxDisplayContext.Provider;

export function useMailboxDisplays() {
  return useContext(MailboxDisplayContext);
}

"use client";

import { createContext, useContext } from "react";

export type EmailMeta = {
  messageId: string;
  from: string;
  subject: string;
  snippet: string;
  date: string;
  isUnread: boolean;
  externalUrl?: string;
};

export type EmailLookup = Map<string, EmailMeta>;

const EmailLookupContext = createContext<EmailLookup>(new Map());

export const EmailLookupProvider = EmailLookupContext.Provider;

export function useEmailLookup() {
  return useContext(EmailLookupContext);
}

// Thread IDs that tool results in this chat returned. Null outside a chat,
// where every ID is trusted.
const KnownThreadIdsContext = createContext<Set<string> | null>(null);

export const KnownThreadIdsProvider = KnownThreadIdsContext.Provider;

export function useKnownThreadIds() {
  return useContext(KnownThreadIdsContext);
}

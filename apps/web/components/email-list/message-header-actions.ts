"use client";

import { createContext, useContext } from "react";

/**
 * The header's rarer reply actions. On a phone they leave the header and sit
 * in the message's More menu, which reads them from here.
 */
export type MessageHeaderActions = {
  onReplyAll?: () => void;
  onForward?: () => void;
};

export const MessageHeaderActionsContext = createContext<MessageHeaderActions>(
  {},
);

export function useMessageHeaderActions() {
  return useContext(MessageHeaderActionsContext);
}

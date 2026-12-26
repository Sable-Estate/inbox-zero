import { startComposeWatcher } from "./compose";

startComposeWatcher({
  document,
  origin: __RAVEN_ORIGIN__,
  requestAddress: async (mailbox) => {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "address",
        mailbox,
      })) as { address?: string | null } | undefined;
      return reply?.address ?? null;
    } catch {
      return null;
    }
  },
});

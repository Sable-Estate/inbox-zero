import { startComposeWatcher } from "./compose";
import { isPopOutWindow, readAccountNumber } from "./selectors";

const account = readAccountNumber(location.pathname);

startComposeWatcher({
  document,
  origin: __RAVEN_ORIGIN__,
  popOut: isPopOutWindow(location.search) && account !== null,
  requestAddress: async (mailbox) => {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "address",
        mailbox,
        account,
      })) as { address?: string | null } | undefined;
      return reply?.address ?? null;
    } catch {
      return null;
    }
  },
});

import { startComposeWatcher } from "./compose";
import { isPopOutWindow, readAccountNumber } from "./selectors";

const account = readAccountNumber(location.pathname);
const popOut = isPopOutWindow(location.search);

startComposeWatcher({
  document,
  origin: __RAVEN_ORIGIN__,
  popOut,
  requestAddress: async (mailbox) => {
    try {
      const reply = (await chrome.runtime.sendMessage({
        type: "address",
        mailbox,
        account,
        popOut,
      })) as { address?: string | null; retry?: boolean } | undefined;
      return { address: reply?.address ?? null, retry: reply?.retry === true };
    } catch {
      return { address: null };
    }
  },
  isActive: () => !!chrome.runtime?.id,
});

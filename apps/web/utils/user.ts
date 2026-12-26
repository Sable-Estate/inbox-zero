"use client";

import { SIGNED_OUT_ELSEWHERE_COOKIE } from "@/utils/config";
import { clearOfflineMailCache } from "@/utils/offline/clear-mail-cache";
import { signOut } from "@/utils/auth-client";
import { clearLastEmailAccountAction } from "@/utils/actions/email-account-cookie";
import { redirectToSafeUrl } from "@/utils/redirect";
import { closeActiveMailEngine } from "@/utils/mail-engine/active-client";
import { wipeLocalMailbox } from "@/utils/mail-engine/wipe-local-mailbox";
import { clearLocalReplyDrafts } from "@/utils/mail-engine/reply-drafts";
import { clearAnsweredThreads } from "@/store/answered-threads";
import { clearPersistedSwrCache } from "@/utils/swr-persistence";

export async function logOut(callbackUrl?: string) {
  await closeActiveMailEngine();
  clearLastEmailAccountAction();
  clearPersistedSwrCache();
  clearAnsweredThreads();
  clearLocalReplyDrafts();
  await clearOfflineMailCache();
  await wipeLocalMailbox();

  await signOut({
    fetchOptions: {
      onSuccess: () => {
        clearSignedOutMarker();
        redirectToSafeUrl(callbackUrl);
      },
      onError: () => {
        clearSignedOutMarker();
        redirectToSafeUrl(callbackUrl);
      },
    },
  });
}

// Last, just before leaving: an action still in flight could set it again.
function clearSignedOutMarker() {
  document.cookie = `${SIGNED_OUT_ELSEWHERE_COOKIE}=; Max-Age=0; path=/`;
}

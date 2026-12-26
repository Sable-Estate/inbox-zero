"use client";

import { useLingui } from "@lingui/react/macro";
import { useAction } from "next-safe-action/hooks";
import { toastError, toastSuccess } from "@/components/Toast";
import { deleteEmailAccountAction } from "@/utils/actions/user";
import { getActionErrorMessage } from "@/utils/error";
import { clearLocalMailAccountState } from "@/utils/mail-engine/clear-local-mail-account";
import { clearOfflineMailCacheForAccount } from "@/utils/offline/clear-mail-cache";
import { logOut } from "@/utils/user";

/**
 * Deleting a mailbox removes its data here, wipes its copy on this device and,
 * for the main mailbox, signs out. Shared by the accounts page and the
 * Devices page so both behave the same.
 */
export function useDeleteEmailAccount({
  emailAccount,
  onAccountDeleted,
  onRemoved,
  onFailed,
}: {
  emailAccount: { id: string; isPrimary: boolean };
  onAccountDeleted: () => void;
  onRemoved?: () => void;
  onFailed?: () => void;
}) {
  const { t } = useLingui();

  return useAction(deleteEmailAccountAction, {
    onSuccess: async () => {
      toastSuccess({
        title: t`Email account deleted`,
        description: t`The email account has been deleted successfully.`,
      });
      onRemoved?.();
      onAccountDeleted();
      if (emailAccount.isPrimary) {
        await logOut("/login");
      } else {
        try {
          await clearLocalMailAccountState(emailAccount.id);
        } catch {
          toastError({
            title: t`Local mailbox still on this device`,
            description: t`The account was deleted. Sign out to finish removing its mail from this device.`,
          });
        }
        await clearOfflineMailCacheForAccount(emailAccount.id);
      }
    },
    onError: (error) => {
      toastError({
        title: t`Error deleting email account`,
        description: getActionErrorMessage(error.error),
      });
      onAccountDeleted();
      onFailed?.();
    },
  });
}

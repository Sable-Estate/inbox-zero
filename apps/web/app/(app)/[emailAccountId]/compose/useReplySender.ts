import useSWR from "swr";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import type { GetSendAsResponse } from "@/app/api/user/send-as/route";
import type { GetSignatureResponse } from "@/app/api/user/signature/route";
import type { SendAsAddress } from "@/utils/email/send-as";
import { getAccountScopedKey } from "@/utils/swr";

type SenderIdentity = {
  address: string;
  sendAs: SendAsAddress[];
  signatureHtml: string;
  footerHtml: string;
  signatures: GetSignatureResponse["signatures"];
};

/**
 * What the form needs to write as the mailbox a reply is sent from: its
 * address, aliases and signatures. Home's are already loaded; another
 * mailbox's load inside the open form, so typing never waits for them.
 */
export function useReplySender({
  accountId,
  isOtherMailbox,
  fromAccounts,
  home,
}: {
  accountId: string;
  isOtherMailbox: boolean;
  fromAccounts?: GetEmailAccountsResponse["emailAccounts"];
  home: SenderIdentity;
}): SenderIdentity & { loaded: boolean } {
  const { data: signature, error: signatureError } =
    useSWR<GetSignatureResponse>(
      isOtherMailbox
        ? getAccountScopedKey("/api/user/signature", accountId)
        : null,
      { keepPreviousData: false },
    );
  const { data: sendAs, error: sendAsError } = useSWR<GetSendAsResponse>(
    isOtherMailbox ? getAccountScopedKey("/api/user/send-as", accountId) : null,
    { keepPreviousData: false },
  );
  if (!isOtherMailbox) return { ...home, loaded: true };
  return {
    address:
      fromAccounts?.find((account) => account.id === accountId)?.email ?? "",
    sendAs: sendAs?.addresses ?? [],
    signatureHtml: signature?.signatureHtml ?? "",
    footerHtml: signature?.footerHtml ?? "",
    signatures: signature?.signatures ?? [],
    // A failed lookup still lets the reply go out, without a signature.
    loaded:
      Boolean(signature || signatureError) && Boolean(sendAs || sendAsError),
  };
}

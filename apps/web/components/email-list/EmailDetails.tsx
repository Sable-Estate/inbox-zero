import Link from "next/link";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  ContactLinkedin,
  useContactLinkedin,
} from "@/components/email-list/ContactLinkedin";
import type { ThreadMessage } from "@/components/email-list/types";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import {
  extractEmailAddress,
  extractNameFromEmail,
  splitRecipientList,
} from "@/utils/email";

// Spans rather than divs so the details can sit inside the header's toggle
// button.
export function EmailDetails({
  message,
  children,
}: {
  message: ThreadMessage;
  /** Shown after the date, such as the control that hides these details. */
  children?: React.ReactNode;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const headers = message.headers;
  const { data: linkedin, mutate } = useContactLinkedin(
    [headers?.from, headers?.to, headers?.cc, headers?.bcc].flatMap((value) =>
      value ? splitRecipientList(value).map((r) => extractEmailAddress(r)) : [],
    ),
  );

  const details = [
    { key: "from", label: t`From`, value: headers?.from },
    { key: "to", label: t`To`, value: headers?.to },
    { key: "cc", label: t`Cc`, value: headers?.cc },
    { key: "bcc", label: t`Bcc`, value: headers?.bcc },
  ];

  return (
    <span className="grid grid-cols-[3rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-left text-sm leading-6">
      {details.map(
        ({ key, label, value }) =>
          value && (
            <span key={key} className="contents">
              <span className="text-muted-foreground">{label}</span>
              <span className="break-words">
                {splitRecipientList(value).map((recipient, index) => (
                  <span key={`${index}-${recipient}`}>
                    {index > 0 && ", "}
                    <Recipient recipient={recipient} />
                    {linkedin?.contacts[
                      extractEmailAddress(recipient).toLowerCase()
                    ] && (
                      <Link
                        className="ml-1 text-xs text-muted-foreground underline hover:text-foreground"
                        href={prefixPath(
                          emailAccountId,
                          `/contacts/${encodeURIComponent(
                            linkedin.contacts[
                              extractEmailAddress(recipient).toLowerCase()
                            ].contactId,
                          )}`,
                        )}
                        onClick={(event: React.MouseEvent) =>
                          event.stopPropagation()
                        }
                      >
                        <Trans>Open contact</Trans>
                      </Link>
                    )}
                    <ContactLinkedin
                      address={extractEmailAddress(recipient)}
                      lookup={
                        linkedin?.contacts[
                          extractEmailAddress(recipient).toLowerCase()
                        ]
                      }
                      name={
                        extractNameFromEmail(recipient) ||
                        extractEmailAddress(recipient)
                      }
                      onChanged={(next) => {
                        const address =
                          extractEmailAddress(recipient).toLowerCase();
                        mutate(
                          (current) =>
                            current?.contacts[address]
                              ? {
                                  contacts: {
                                    ...current.contacts,
                                    [address]: {
                                      ...current.contacts[address],
                                      linkedin: next,
                                    },
                                  },
                                }
                              : current,
                          { revalidate: false },
                        );
                      }}
                    />
                  </span>
                ))}
              </span>
            </span>
          ),
      )}
      <span className="col-span-full flex items-center gap-2 text-muted-foreground">
        {new Date(headers?.date ?? message.date).toLocaleString(i18n.locale, {
          dateStyle: "full",
          timeStyle: "short",
        })}
        {children}
      </span>
    </span>
  );
}

function Recipient({ recipient }: { recipient: string }) {
  const email = extractEmailAddress(recipient);
  const name = extractNameFromEmail(recipient);

  if (!email || !name || name === email) {
    return (
      <span className="font-medium text-foreground">{email || recipient}</span>
    );
  }

  return (
    <>
      <span className="font-medium text-foreground">{name}</span>{" "}
      <span className="text-muted-foreground">&lt;{email}&gt;</span>
    </>
  );
}

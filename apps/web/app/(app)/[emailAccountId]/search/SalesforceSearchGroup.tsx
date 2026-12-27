"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import useSWR from "swr";
import type { GetSalesforceSearchResponse } from "@/app/api/search/salesforce/route";
import { SalesforcePauseNote } from "@/components/SalesforcePauseNote";
import { Button } from "@/components/ui/button";
import { MAX_CRM_QUERY_LENGTH } from "@/utils/crm/types";
import { prefixPath } from "@/utils/path";

// Salesforce answers on its own, live, as the signed-in person; the other
// groups never wait for it, and it names itself when it did not answer.
export function SalesforceSearchGroup({
  text,
  emailAccountId,
}: {
  text: string;
  emailAccountId: string;
}) {
  const { t } = useLingui();
  const labels = {
    account: t`Account`,
    contact: t`Contact`,
    lead: t`Lead`,
    deal: t`Deal`,
    case: t`Case`,
  };
  const { data, error, isLoading, mutate } =
    useSWR<GetSalesforceSearchResponse>(
      // Longer text is not asked for: the route refuses it.
      text.length > MAX_CRM_QUERY_LENGTH
        ? null
        : `/api/search/salesforce?text=${encodeURIComponent(text)}`,
      { revalidateOnFocus: false, shouldRetryOnError: false },
    );
  if (isLoading || (!data && !error)) return null;
  const status = error || !data ? "error" : data.status;
  if (status === "none" || status === "not_set_up" || status === "not_linked") {
    return null;
  }

  return (
    <section className="mt-6" aria-label={t`Salesforce`}>
      <h2 className="flex items-baseline gap-2 text-sm font-semibold">
        <Trans>Salesforce</Trans>
        {data?.status === "ok" ? ` (${data.records.length})` : null}
      </h2>
      {data?.status === "ok" ? (
        <ul className="mt-2 overflow-hidden rounded-lg border">
          {data.records.map((record) => (
            <li
              key={`${record.kind}:${record.id}`}
              className="flex items-baseline gap-2 border-b px-3 py-2 text-sm last:border-b-0"
            >
              <span className="text-xs text-muted-foreground">
                {labels[record.kind]}
              </span>
              <a
                href={record.url}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium underline"
              >
                {record.name}
              </a>
            </li>
          ))}
        </ul>
      ) : data?.status === "busy" ? (
        <SalesforcePauseNote seconds={data.retryAfterSeconds} />
      ) : (
        <p className="mt-2 flex items-center gap-2 text-sm" role="status">
          <span>
            {status === "reconnect" ? (
              <Trans>The link to Salesforce was lost.</Trans>
            ) : (
              <Trans>Salesforce didn&apos;t answer.</Trans>
            )}
          </span>
          {status === "reconnect" ? (
            <Link
              href={prefixPath(emailAccountId, "/integrations")}
              className="underline"
            >
              <Trans>Reconnect</Trans>
            </Link>
          ) : (
            <Button variant="outline" size="sm" onClick={() => mutate()}>
              <Trans>Try again</Trans>
            </Button>
          )}
        </p>
      )}
    </section>
  );
}

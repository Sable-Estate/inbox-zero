"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import useSWR from "swr";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import type { CrmView, SalesforcePart as Part } from "@/utils/crm/part";
import type { CrmRecord } from "@/utils/crm/types";
import { prefixPath } from "@/utils/path";

// The same part sits on a contact page and on a project page; `endpoint` is
// the only difference. It reads live as the signed-in person.
export function SalesforcePart({
  endpoint,
  asksToLink,
}: {
  endpoint: string;
  // A project page tells someone without a link to link; a contact page stays quiet.
  asksToLink: boolean;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { data, error, isLoading, mutate } = useSWR<Part>(endpoint, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  });

  if (isLoading || (!data && !error)) return null;
  const status = error || !data ? "error" : data.status;
  if (status === "none" || status === "not_set_up") return null;
  if (status === "not_linked" && !asksToLink) return null;

  const integrations = prefixPath(emailAccountId, "/integrations");
  return (
    <section
      aria-label={t`Salesforce`}
      className="border-b border-border px-4 py-3 text-sm"
    >
      <h3 className="mb-1 text-xs font-medium uppercase text-muted-foreground">
        <Trans>Salesforce</Trans>
      </h3>
      {status === "ok" && data?.status === "ok" && (
        <div className="space-y-3">
          {data.views.map((view) => (
            <View key={view.account?.id ?? view.person?.id} view={view} />
          ))}
          {data.retryAfterSeconds ? (
            <PauseNote seconds={data.retryAfterSeconds} />
          ) : null}
        </div>
      )}
      {status === "not_linked" && (
        <p>
          <Link href={integrations} className="underline">
            <Trans>Link Salesforce to see this</Trans>
          </Link>
        </p>
      )}
      {status === "reconnect" && (
        <p className="flex items-center gap-2">
          <span>
            <Trans>The link to Salesforce was lost.</Trans>
          </span>
          <Link href={integrations} className="underline">
            <Trans>Reconnect</Trans>
          </Link>
        </p>
      )}
      {(status === "slow" || status === "error" || status === "busy") && (
        <p className="flex items-center gap-2" role="status">
          <span>
            {status === "busy" ? (
              <Trans>Salesforce asked for a pause.</Trans>
            ) : (
              <Trans>Salesforce didn&apos;t answer.</Trans>
            )}
          </span>
          <Button variant="outline" size="sm" onClick={() => mutate()}>
            <Trans>Try again</Trans>
          </Button>
        </p>
      )}
    </section>
  );
}

function PauseNote({ seconds }: { seconds: number }) {
  const minutes = Math.ceil(seconds / 60);
  return (
    <p className="text-xs text-muted-foreground" role="status">
      <Trans>Salesforce asked for a pause. Try again in {minutes} min.</Trans>
    </p>
  );
}

function View({ view }: { view: CrmView }) {
  const { t } = useLingui();
  return (
    <div className="space-y-1">
      {view.match === "domain" && (
        <p className="text-xs text-muted-foreground">
          <Trans>Same company</Trans>
        </p>
      )}
      {view.person && (
        <Line record={view.person} detail={detailOf(view.person)} />
      )}
      {view.account && (
        <Line record={view.account} detail={view.account.fields.Industry} />
      )}
      {view.ownerName && (
        <p>
          <span className="text-muted-foreground">{t`Owner`}: </span>
          {view.ownerName}
        </p>
      )}
      {view.deals.length > 0 && (
        <ul aria-label={t`Open deals`}>
          {view.deals.map((deal) => (
            <li key={deal.id} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{deal.name}</span>
              <span className="text-muted-foreground">
                {[deal.fields.StageName, amountOf(deal), deal.fields.CloseDate]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <OpenLink record={deal} />
            </li>
          ))}
        </ul>
      )}
      {view.cases.length > 0 && (
        <ul aria-label={t`Open cases`}>
          {view.cases.map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{item.name}</span>
              <span className="text-muted-foreground">
                {item.fields.Status}
              </span>
              <OpenLink record={item} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Line({
  record,
  detail,
}: {
  record: CrmRecord;
  detail?: string | number | boolean | null;
}) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium">{record.name}</span>
      {detail ? <span className="text-muted-foreground">{detail}</span> : null}
      <OpenLink record={record} />
    </p>
  );
}

function OpenLink({ record }: { record: CrmRecord }) {
  return (
    <a
      href={record.url}
      target="_blank"
      rel="noopener noreferrer"
      className="underline"
    >
      <Trans>Open in Salesforce</Trans>
    </a>
  );
}

function detailOf(record: CrmRecord) {
  return record.fields.Title ?? record.fields.Company ?? null;
}

function amountOf(deal: CrmRecord) {
  const amount = deal.fields.Amount;
  if (typeof amount !== "number") return null;
  const currency = deal.fields.CurrencyIsoCode;
  try {
    return new Intl.NumberFormat(undefined, {
      style: typeof currency === "string" ? "currency" : "decimal",
      currency: typeof currency === "string" ? currency : undefined,
    }).format(amount);
  } catch {
    return `${amount} ${currency ?? ""}`.trim();
  }
}

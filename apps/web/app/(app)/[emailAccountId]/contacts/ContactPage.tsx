"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { parseAsString, useQueryStates } from "nuqs";
import useSWR from "swr";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChevronLeftIcon } from "lucide-react";
import type { GetPersonResponse } from "@/app/api/user/people/[contactId]/route";
import { ContactLinkedin } from "@/components/email-list/ContactLinkedin";
import { SalesforcePart } from "@/components/SalesforcePart";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { cn } from "@/utils";
import { prefixPath } from "@/utils/path";
import { useIsPhone } from "../storage/use-is-phone";
import { ActivityTab } from "./ActivityTab";
import { OpenItemsTab } from "./OpenItemsTab";
import { ProjectsTab } from "./ProjectsTab";
import { SamePersonCard } from "./SamePersonCard";

const TABS = ["everything", "emails", "files", "projects", "open"] as const;
type Tab = (typeof TABS)[number];

export function ContactPage({ contactId }: { contactId: string }) {
  const { t } = useLingui();
  const router = useRouter();
  const isPhone = useIsPhone();
  const { emailAccountId } = useAccount();
  const shownTab = useRef<string | null>(null);
  // Another person's page has its own row to scroll.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the person changes
  useEffect(() => {
    shownTab.current = null;
  }, [contactId]);
  const [params, setParams] = useQueryStates({
    tab: parseAsString.withDefault("everything"),
  });
  const { data, mutate, isLoading } = useSWR<GetPersonResponse>(
    `/api/user/people/${encodeURIComponent(contactId)}`,
    { revalidateOnFocus: false },
  );

  // A person joined into another keeps working under the old id; the address
  // then changes to the new one, without a reload.
  const canonical = data?.status === "ok" ? data.data.id : null;
  useEffect(() => {
    if (canonical && canonical !== contactId)
      router.replace(
        prefixPath(
          emailAccountId,
          `/contacts/${encodeURIComponent(canonical)}`,
        ),
      );
  }, [canonical, contactId, emailAccountId, router]);

  const listHref = prefixPath(emailAccountId, "/contacts");
  const back = isPhone && (
    <Button
      asChild
      variant="ghost"
      size="icon"
      className="min-h-[44px] min-w-[44px]"
    >
      <Link href={listHref} aria-label={t`Back`}>
        <ChevronLeftIcon className="size-5" />
      </Link>
    </Button>
  );

  if (isLoading || !data)
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="px-3 pt-2">{back}</div>
        <p className="px-4 py-6 text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      </div>
    );
  if (data.status !== "ok")
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="px-3 pt-2">{back}</div>
        {data.status === "unreachable" ? (
          <div
            role="status"
            className="m-4 flex items-center gap-2 rounded-md border border-border bg-muted/40 px-4 py-2 text-sm"
          >
            <span className="min-w-0 flex-1">
              <Trans>Contacts can&apos;t be reached right now</Trans>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => mutate()}
              className={cn(isPhone && "min-h-[44px]")}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : (
          <p className="px-4 py-8 text-sm text-muted-foreground">
            <Trans>This page isn&apos;t available</Trans>
          </p>
        )}
      </div>
    );

  const person = data.data;
  const label = person.name ?? person.addresses[0] ?? t`Unknown`;
  const tabs = TABS.filter((tab) => tab !== "projects" || person.projectsTab);
  const tab: Tab = (tabs as readonly string[]).includes(params.tab)
    ? (params.tab as Tab)
    : "everything";
  const labels: Record<Tab, string> = {
    everything: t`Everything`,
    emails: t`Emails`,
    files: t`Files`,
    projects: t`Projects`,
    open: t`Open items`,
  };
  const first = person.name?.split(/\s+/)[0] ?? person.addresses[0] ?? t`them`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border px-4 py-3">
        <div className="flex items-start gap-2">
          {back}
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-2xl font-semibold">{label}</h2>
            {person.names.length > 0 && (
              <p className="mt-0.5 text-sm text-muted-foreground">
                {person.names.join(" · ")}
              </p>
            )}
          </div>
        </div>
        <div className="mt-2 text-sm">
          {person.addresses.length > 1 && (
            <h3 className="text-xs font-medium text-muted-foreground">
              <Trans>Addresses, same person</Trans>
            </h3>
          )}
          <ul>
            {person.addresses.map((address) => (
              <li key={address} className="break-all">
                {address}
              </li>
            ))}
          </ul>
          <div className="mt-1">
            <ContactLinkedin
              address={person.addresses[0] ?? label}
              name={label}
              lookup={{
                contactId: person.id,
                linkedin: person.linkedin && {
                  ...person.linkedin,
                  from: "hand" as const,
                },
              }}
              onChanged={(next) =>
                mutate(
                  {
                    status: "ok",
                    data: { ...person, linkedin: next && { url: next.url } },
                  },
                  { revalidate: false },
                )
              }
              onSettled={() => mutate()}
            />
          </div>
        </div>
        {person.samePerson && (
          <SamePersonCard
            contactId={person.id}
            suggestion={person.samePerson}
            isPhone={isPhone}
          />
        )}
      </div>

      <SalesforcePart
        endpoint={`/api/user/people/${encodeURIComponent(person.id)}/salesforce`}
        asksToLink={false}
      />

      <div
        className="flex overflow-x-auto border-b border-border px-2 min-[430px]:gap-1 min-[430px]:px-3"
        role="tablist"
      >
        {tabs.map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            ref={(el) => {
              // On a phone the row scrolls: the chosen tab, also one named in
              // the address, is brought into view once per change.
              if (!el || tab !== value || shownTab.current === value) return;
              shownTab.current = value;
              el.scrollIntoView?.({ inline: "center", block: "nearest" });
            }}
            onClick={() => setParams({ tab: value })}
            className={cn(
              "min-h-[44px] shrink-0 border-b-2 border-transparent px-2 text-xs text-muted-foreground min-[430px]:px-3 min-[430px]:text-sm hover:text-foreground",
              tab === value && "border-primary font-medium text-foreground",
            )}
          >
            {labels[value]}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "everything" && (
          <ActivityTab
            contactId={person.id}
            kind="timeline"
            first={first}
            isPhone={isPhone}
          />
        )}
        {tab === "emails" && (
          <ActivityTab
            contactId={person.id}
            kind="emails"
            first={first}
            isPhone={isPhone}
          />
        )}
        {tab === "files" && (
          <ActivityTab
            contactId={person.id}
            kind="files"
            first={first}
            isPhone={isPhone}
          />
        )}
        {tab === "projects" && (
          <ProjectsTab contactId={person.id} isPhone={isPhone} />
        )}
        {tab === "open" && (
          <OpenItemsTab contactId={person.id} first={first} isPhone={isPhone} />
        )}
      </div>
    </div>
  );
}

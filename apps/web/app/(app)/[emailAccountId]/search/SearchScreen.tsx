"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useQueryState } from "nuqs";
import {
  ChevronDownIcon,
  Loader2Icon,
  MessagesSquareIcon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Avatar,
  AvatarFallbackColor,
  AvatarImage,
} from "@/components/ui/avatar";
import { toastError } from "@/components/Toast";
import { useAccounts } from "@/hooks/useAccounts";
import { getAccountLinkingUrl } from "@/utils/account-linking";
import type { IndexFreshness } from "@/utils/engine/freshness";
import { redirectToSafeUrl } from "@/utils/redirect";
import type {
  SearchItem,
  SearchItemWhy,
  SearchEmailLocation,
  SearchSourceStatus,
} from "@/utils/search/search-everything";
import { collapseEmailConversations } from "@/utils/search/search-conversations";
import { searchItemOpenTarget } from "@/utils/search/search-open";
import { useRouter } from "next/navigation";
import { prefixPath } from "@/utils/path";
import {
  createSearchStreamRunner,
  groupSearchItems,
  initialSearchStreamState,
  searchSourceNotice,
  sortSearchItemsNewestFirst,
  type SearchGroupKind,
  type SearchStreamState,
} from "@/utils/search/search-stream";
import {
  hasServerCriteria,
  parseSearchQuery,
  removeSearchWord,
  searchWordToken,
} from "@/utils/search/search-words";
import {
  buildSearchApiQuery,
  buildSearchApiUrl,
  readSearchPageState,
  resolveInWordAccountIds,
  writeSearchPageState,
  type SearchKindFilter,
  type SearchPageState,
} from "@/utils/search/search-url";
import { cn } from "@/utils";
import { SalesforceSearchGroup } from "@/app/(app)/[emailAccountId]/search/SalesforceSearchGroup";
import { extractEmailAddress, extractNameFromEmail } from "@/utils/email";

export function SearchScreen({ emailAccountId }: { emailAccountId: string }) {
  const router = useRouter();
  const { t } = useLingui();
  const [qParam, setQParam] = useQueryState("q");
  const [kindParam, setKindParam] = useQueryState("kind");
  const [accountsParam, setAccountsParam] = useQueryState("accounts");
  const [threadParam, setThreadParam] = useQueryState("thread");
  const pageState = useMemo(
    () =>
      readSearchPageState(
        new URLSearchParams({
          ...(qParam ? { q: qParam } : {}),
          ...(kindParam ? { kind: kindParam } : {}),
          ...(accountsParam ? { accounts: accountsParam } : {}),
          ...(threadParam ? { thread: threadParam } : {}),
        }),
      ),
    [qParam, kindParam, accountsParam, threadParam],
  );
  const updatePageState = (changed: SearchPageState) => {
    // A conversation stays only while nothing else on the page changes.
    const sameSearch =
      changed.q === pageState.q &&
      changed.kind === pageState.kind &&
      changed.accountIds.join(",") === pageState.accountIds.join(",");
    const next =
      changed.thread && changed.thread === pageState.thread && !sameSearch
        ? { ...changed, thread: undefined }
        : changed;
    const params = writeSearchPageState(next);
    setQParam(params.get("q"));
    setKindParam(params.get("kind"));
    setAccountsParam(params.get("accounts"));
    setThreadParam(params.get("thread"));
  };

  const searchAddress = prefixPath(
    emailAccountId,
    `/search?${writeSearchPageState(pageState).toString()}`,
  );

  const { data: accountsData } = useAccounts();
  const mailboxes = useMemo(
    () =>
      (accountsData?.emailAccounts ?? [])
        .filter((account) => account.account.disconnectedAt === null)
        .map(({ id, email, name, image }) => ({ id, email, name, image })),
    [accountsData],
  );

  const parsed = useMemo(() => parseSearchQuery(pageState.q), [pageState.q]);
  const inResolution = useMemo(
    () => resolveInWordAccountIds(parsed, mailboxes),
    [parsed, mailboxes],
  );
  const hasFile = parsed.words.some((word) => word.key === "has");

  const pickerIds = pageState.accountIds;
  const inIds = inResolution.ids;
  const effectiveAccountIds =
    pickerIds.length > 0 && inIds.length > 0
      ? pickerIds.filter((id) => inIds.includes(id))
      : pickerIds.length > 0
        ? pickerIds
        : inIds.length > 0
          ? inIds
          : undefined;
  const noMailboxMatch =
    inResolution.unmatched.length > 0 ||
    (effectiveAccountIds !== undefined && effectiveAccountIds.length === 0);

  let apiUrl: string | null = null;
  if (pageState.thread) {
    apiUrl = buildSearchApiUrl({ thread: pageState.thread });
  } else if (
    pageState.q.trim() &&
    hasServerCriteria(parsed) &&
    !noMailboxMatch
  ) {
    apiUrl = buildSearchApiUrl(
      buildSearchApiQuery(parsed, effectiveAccountIds),
    );
  }

  const [state, setState] = useState<SearchStreamState>(
    initialSearchStreamState,
  );
  const runnerRef = useRef<ReturnType<typeof createSearchStreamRunner> | null>(
    null,
  );
  if (!runnerRef.current) runnerRef.current = createSearchStreamRunner();

  const searched = useRef(false);
  useEffect(() => {
    const runner = runnerRef.current;
    if (!runner) return;
    if (!apiUrl) return;
    // A new search begins at the top, so that its rows sort as they would have.
    if (searched.current) scrollToTop(rootRef.current);
    searched.current = true;
    runner.start(apiUrl, setState);
    return () => runner.stop();
  }, [apiUrl]);

  // Coming back from a mail, the list returns to where it was left, once.
  const placeRestored = useRef(false);
  useEffect(() => {
    if (state.phase !== "done" || placeRestored.current) return;
    placeRestored.current = true;
    restorePlace(searchAddress, rootRef.current);
  }, [state.phase, searchAddress]);

  const searchAgain = () => {
    if (!apiUrl) return;
    runnerRef.current?.start(apiUrl, setState);
  };

  const arrivedItems = hasFile
    ? state.items.filter((item) => item.kind === "file")
    : state.items;
  const done = state.phase === "done";
  // Rows stay where they arrived while the index and the apps still answer, so
  // nothing moves under a reader; once both are in, each group goes by date,
  // unless the reader has scrolled, has the focus in the list or is touching it:
  // then they stay for this answer. A new search sorts again.
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const touching = useRef(false);
  const orderKept = useRef<boolean | null>(null);
  // A finger that lifts anywhere, also off the list, is gone.
  useEffect(() => {
    const lift = () => {
      touching.current = false;
    };
    window.addEventListener("touchend", lift);
    window.addEventListener("touchcancel", lift);
    return () => {
      window.removeEventListener("touchend", lift);
      window.removeEventListener("touchcancel", lift);
    };
  }, []);
  if (!done) orderKept.current = null;
  else if (orderKept.current === null)
    orderKept.current = readerIsInList(
      rootRef.current,
      listRef.current,
      touching.current,
    );
  const sorted = done && !orderKept.current;
  const items = sorted
    ? sortSearchItemsNewestFirst(arrivedItems)
    : arrivedItems;
  // Events come only from the index, so its group and chip wait for the index
  // to say its event source was read.
  const indexOn = state.sources.some(
    (source) =>
      source.id === "index" &&
      source.state === "ok" &&
      source.indexGroups?.some((group) => group.kind === "event"),
  );
  const groups = groupSearchItems(items)
    .filter(
      (group) =>
        (pageState.kind === "all" || group.kind === pageState.kind) &&
        (group.kind !== "event" || indexOn),
    )
    .map((group) => ({
      ...group,
      rows: conversationRows(group.items, pageState.thread),
    }));
  // Counts follow the rows on screen: one conversation is one row.
  const visibleCount = groups.reduce(
    (sum, group) => sum + group.rows.length,
    0,
  );
  const running = state.phase === "running" && Boolean(apiUrl);
  const broken = state.phase === "broken";
  const signedOut = broken && state.httpStatus === 401;

  const kindCount = (kind: SearchKindFilter) =>
    kind === "all"
      ? arrivedItems.length
      : arrivedItems.filter((item) => item.kind === kind).length;

  const reconnect = async (source: SearchSourceStatus) => {
    if (!source.emailAccountId) return;
    if (source.provider === "imap") {
      router.push(prefixPath(source.emailAccountId, "/permissions/consent"));
      return;
    }
    try {
      const url = await getAccountLinkingUrl(
        source.provider === "microsoft" ? "microsoft" : "google",
        { reconnectEmailAccountId: source.emailAccountId },
      );
      redirectToSafeUrl(url, { allowExternal: true });
    } catch {
      toastError({ description: t`Could not start reconnecting` });
    }
  };

  const selectedMailboxIds =
    pickerIds.length > 0 ? pickerIds : mailboxes.map((mailbox) => mailbox.id);
  const toggleMailbox = (id: string) => {
    const next = selectedMailboxIds.includes(id)
      ? selectedMailboxIds.filter((candidate) => candidate !== id)
      : [...selectedMailboxIds, id];
    updatePageState({
      ...pageState,
      accountIds: next.length === mailboxes.length ? [] : next,
    });
  };

  const groupLabels: Record<SearchGroupKind, string> = {
    email: t`Emails`,
    chat: t`Messages`,
    file: t`Files`,
    event: t`Events`,
  };

  const indexGroups =
    state.sources.find((source) => source.id === "index")?.indexGroups ?? [];
  // A live source that has more than it gave makes the group's count a floor.
  const liveHasMore = (kind: SearchGroupKind) =>
    indexGroups.length > 0 &&
    state.sources.some(
      (source) =>
        source.id !== "index" &&
        source.hasMore &&
        source.kind === (kind === "email" ? "mail" : `${kind}s`),
    );
  const groupCountLabel = (kind: SearchGroupKind, shown: number) => {
    const group = indexGroups.find((candidate) => candidate.kind === kind);
    if (!group?.more) return liveHasMore(kind) ? `${shown}+` : `${shown}`;
    if (group.total === null || group.total <= shown) return `${shown}+`;
    return t`${shown} of about ${group.total.toLocaleString()}`;
  };
  // Only the groups on screen count; a group the index has more of adds its
  // own total, any other adds its rows.
  const headingGroups = groups
    .filter((group) => group.rows.length > 0)
    .map((group) => ({
      kind: group.kind,
      shown: group.rows.length,
      index: indexGroups.find((candidate) => candidate.kind === group.kind),
    }));
  const headingFloor = headingGroups.some(({ kind, shown, index }) =>
    index?.more
      ? index.total === null || index.total <= shown
      : liveHasMore(kind),
  );
  const headingMore = headingGroups.some(({ index }) => index?.more);
  const headingTotal = headingGroups.reduce(
    (sum, { shown, index }) =>
      sum +
      (index?.more && index.total !== null
        ? Math.max(index.total, shown)
        : shown),
    0,
  );
  const headingCount = headingFloor
    ? `${visibleCount}+`
    : headingMore
      ? t`${visibleCount} of about ${headingTotal.toLocaleString()}`
      : `${visibleCount}`;

  return (
    <div
      ref={rootRef}
      className="mx-auto w-full max-w-[1000px] min-w-0 px-4 py-6"
    >
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            ["all", t`All`],
            ["email", groupLabels.email],
            ["chat", groupLabels.chat],
            ["file", groupLabels.file],
            ...(indexOn ? [["event", groupLabels.event]] : []),
          ] as [SearchKindFilter, string][]
        ).map(([kind, label]) => (
          <button
            key={kind}
            type="button"
            aria-pressed={pageState.kind === kind}
            onClick={() => updatePageState({ ...pageState, kind })}
            className={cn(
              "rounded-lg border px-3 py-1 text-sm transition-colors",
              pageState.kind === kind
                ? "border-foreground bg-foreground text-background"
                : "border-border text-muted-foreground hover:bg-muted",
            )}
          >
            {label}
            <span className="ml-1.5 text-xs opacity-75">{kindCount(kind)}</span>
          </button>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="ml-auto">
              {pickerIds.length === 0 ? (
                t`All mailboxes`
              ) : (
                <Plural
                  value={pickerIds.length}
                  one="# mailbox"
                  other="# mailboxes"
                />
              )}
              <ChevronDownIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
            {mailboxes.map((mailbox) => (
              <DropdownMenuCheckboxItem
                key={mailbox.id}
                checked={selectedMailboxIds.includes(mailbox.id)}
                onCheckedChange={() => toggleMailbox(mailbox.id)}
                onSelect={(event) => event.preventDefault()}
              >
                <Avatar className="size-5">
                  <AvatarImage alt="" src={mailbox.image || undefined} />
                  <AvatarFallbackColor
                    className="text-[10px]"
                    content={
                      (mailbox.name || mailbox.email)
                        .trim()
                        .at(0)
                        ?.toUpperCase() || "A"
                    }
                  />
                </Avatar>
                <span className="truncate">
                  {mailbox.name || mailbox.email}
                </span>
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {parsed.words.length > 0 ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {parsed.words.map((word, index) => (
            <span
              key={`${searchWordToken(word)}-${index}`}
              className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs"
            >
              {searchWordToken(word)}
              <button
                type="button"
                aria-label={t`Remove ${searchWordToken(word)}`}
                onClick={() =>
                  updatePageState({
                    ...pageState,
                    q: removeSearchWord(pageState.q, index),
                  })
                }
                className="rounded p-0.5 hover:bg-accent"
              >
                <XIcon className="size-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {!pageState.q.trim() && !pageState.thread ? (
        <div className="py-16 text-center">
          <h1 className="text-lg font-semibold">
            <Trans>Search everything</Trans>
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            <Trans>
              Search your mail, messages and files. Try words like from:dana or
              in:work, and add has:file to a word to see only files.
            </Trans>
          </p>
        </div>
      ) : (
        <>
          {pageState.thread ? (
            <div className="mt-4 flex items-center gap-2">
              <h1 className="text-lg font-semibold" aria-live="polite">
                <Trans>Whole conversation</Trans>
              </h1>
              <button
                type="button"
                aria-label={t`Back to search`}
                onClick={() =>
                  updatePageState({ ...pageState, thread: undefined })
                }
                className="rounded p-1 text-muted-foreground hover:bg-accent"
              >
                <XIcon className="size-4" />
              </button>
            </div>
          ) : (
            <h1 className="mt-4 text-lg font-semibold" aria-live="polite">
              {headingCount === `${visibleCount}` ? (
                <Plural value={visibleCount} one="# result" other="# results" />
              ) : (
                <Trans>{headingCount} results</Trans>
              )}{" "}
              <Trans>for “{pageState.q}”</Trans>
            </h1>
          )}

          {hasFile ? (
            <p className="mt-1 text-xs text-muted-foreground">
              <Trans>has:file is applied to the results shown.</Trans>
            </p>
          ) : null}
          {inResolution.unmatched.map((value) => (
            <p key={value} className="mt-1 text-xs text-muted-foreground">
              <Trans>No mailbox matches “{value}”.</Trans>
            </p>
          ))}

          {state.sources.map((source) => {
            const notice = searchSourceNotice(source);
            if (!notice) return null;
            return (
              <p
                key={source.id}
                className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
              >
                {notice.kind === "slow" ? (
                  <Trans>{source.label} was too slow.</Trans>
                ) : notice.kind === "link_expired" ? (
                  <>
                    <Trans>{source.label}: sign-in expired.</Trans>
                    {source.emailAccountId ? (
                      <Button
                        variant="link"
                        size="sm"
                        className="h-auto p-0 text-xs"
                        onClick={() => reconnect(source)}
                      >
                        <Trans>Connect again</Trans>
                      </Button>
                    ) : null}
                  </>
                ) : notice.kind === "busy" ? (
                  <>
                    <Trans>{source.label} is busy.</Trans>
                    {notice.retryAfterSeconds ? (
                      <Plural
                        value={notice.retryAfterSeconds}
                        one="Try again in # second"
                        other="Try again in # seconds"
                      />
                    ) : (
                      <Trans>Try again soon</Trans>
                    )}
                  </>
                ) : (
                  <Trans>{source.label} had an error.</Trans>
                )}
              </p>
            );
          })}

          <IndexFreshnessNotice
            freshness={
              state.sources.find((source) => source.id === "index")?.freshness
            }
          />

          {signedOut ? (
            <div className="py-10 text-center" role="alert">
              <p className="text-sm">
                <Trans>Your sign-in expired.</Trans>
              </p>
              <Link
                href="/login"
                className="mt-2 inline-block text-sm underline underline-offset-4"
              >
                <Trans>Sign in again</Trans>
              </Link>
            </div>
          ) : (
            <>
              {broken ? (
                <div
                  className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2"
                  role="alert"
                >
                  <p className="text-sm">
                    <Trans>The answer broke off.</Trans>
                  </p>
                  <Button variant="outline" size="sm" onClick={searchAgain}>
                    <Trans>Search again</Trans>
                  </Button>
                </div>
              ) : null}
              {!apiUrl ? (
                <p className="mt-4 text-sm text-muted-foreground">
                  {noMailboxMatch ? (
                    <Trans>Try another mailbox, or remove the in: word.</Trans>
                  ) : (
                    <Trans>Add a word to search for.</Trans>
                  )}
                </p>
              ) : running && visibleCount === 0 ? (
                <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2Icon className="size-4 animate-spin" />
                  <Trans>Searching…</Trans>
                </p>
              ) : visibleCount === 0 && done ? (
                <div className="py-10 text-center">
                  <p className="text-sm">
                    <Trans>No results for “{pageState.q}”.</Trans>
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    <Trans>Try fewer words, a name, or another mailbox.</Trans>
                  </p>
                </div>
              ) : (
                <>
                  {sorted && visibleCount > 1 ? (
                    <p className="mt-2 text-xs text-muted-foreground">
                      <Trans>Newest first</Trans>
                    </p>
                  ) : null}
                  <div
                    ref={listRef}
                    onTouchStart={() => {
                      touching.current = true;
                    }}
                  >
                    {groups.map((group) =>
                      group.items.length === 0 && !running ? null : (
                        <section key={group.kind} className="mt-6">
                          <h2 className="flex items-baseline gap-2 text-sm font-semibold">
                            {groupLabels[group.kind]} (
                            {groupCountLabel(group.kind, group.rows.length)})
                            {running ? (
                              <span className="text-xs font-normal text-muted-foreground">
                                <Trans>so far</Trans>
                              </span>
                            ) : null}
                          </h2>
                          <ul className="mt-2 overflow-hidden rounded-lg border">
                            {group.rows.map(({ item, mailCount }) => (
                              <li key={`${item.kind}:${item.id}`}>
                                <ResultRow
                                  item={item}
                                  mailCount={mailCount}
                                  searchAddress={searchAddress}
                                  onOpenMail={() =>
                                    rememberPlace(
                                      searchAddress,
                                      rootRef.current,
                                    )
                                  }
                                  activeEmailAccountId={emailAccountId}
                                  mailboxes={mailboxes}
                                  onOpenConversation={(thread) =>
                                    updatePageState({ ...pageState, thread })
                                  }
                                />
                              </li>
                            ))}
                          </ul>
                        </section>
                      ),
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
      {pageState.kind === "all" && parsed.text ? (
        <SalesforceSearchGroup
          text={parsed.text}
          emailAccountId={emailAccountId}
        />
      ) : null}
    </div>
  );
}

function ResultRow({
  item,
  mailCount,
  searchAddress,
  onOpenMail,
  activeEmailAccountId,
  mailboxes,
  onOpenConversation,
}: {
  item: SearchItem;
  mailCount: number;
  searchAddress: string;
  onOpenMail: () => void;
  activeEmailAccountId: string;
  mailboxes: {
    id: string;
    email: string;
    name: string | null;
    image: string | null;
  }[];
  onOpenConversation: (thread: string) => void;
}) {
  const { t } = useLingui();
  const target = searchItemOpenTarget(
    item,
    activeEmailAccountId,
    searchAddress,
  );
  const mailbox =
    item.kind === "email"
      ? mailboxes.find((candidate) => item.accounts.includes(candidate.email))
      : undefined;
  const meta = [
    // A live row carries "Name <address>"; the address only stands where there is no name.
    peopleNames(item.people),
    item.event ? formatEventWhen(item.event) : formatResultDate(item.date),
    item.event?.place ?? "",
    item.accounts.join(", "),
  ]
    .filter(Boolean)
    .join(" · ");

  const content = (
    <span className="flex min-w-0 flex-1 items-start gap-3">
      {mailbox ? (
        <Avatar className="mt-0.5 size-5 shrink-0">
          <AvatarImage alt="" src={mailbox.image || undefined} />
          <AvatarFallbackColor
            className="text-[10px]"
            content={
              (mailbox.name || mailbox.email).trim().at(0)?.toUpperCase() || "A"
            }
          />
        </Avatar>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">
          {item.title || t`No title`}
          {mailCount > 1 ? (
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              <Plural value={mailCount} one="# mail" other="# mails" />
            </span>
          ) : null}
        </span>
        {meta ? (
          <span className="block truncate text-xs text-muted-foreground">
            {meta}
          </span>
        ) : null}
        {item.snippet ? (
          <span className="block truncate text-xs text-muted-foreground">
            {item.snippet}
          </span>
        ) : null}
        {target.type === "none" && target.folder ? (
          <span className="block truncate text-xs text-muted-foreground">
            <Trans>Folder: {target.folder}</Trans>
          </span>
        ) : null}
        {item.why ? (
          <span className="block truncate text-xs text-muted-foreground">
            <WhyLine why={item.why} />
          </span>
        ) : null}
      </span>
    </span>
  );

  const rowClassName =
    "flex min-w-0 flex-1 items-start px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none";

  const conversation = item.conversation ? (
    <button
      type="button"
      aria-label={t`Whole conversation`}
      title={t`Whole conversation`}
      onClick={() => onOpenConversation(item.conversation as string)}
      className="mt-2 mr-2 shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
    >
      <MessagesSquareIcon className="size-4" />
    </button>
  ) : null;

  let row: ReactNode;
  if (target.type === "internal") {
    row = (
      <Link href={target.href} className={rowClassName} onClick={onOpenMail}>
        {content}
      </Link>
    );
  } else if (target.type === "external") {
    row = (
      <a
        href={target.href}
        target="_blank"
        rel="noopener noreferrer"
        className={rowClassName}
      >
        {content}
      </a>
    );
  } else {
    row = <div className={rowClassName}>{content}</div>;
  }

  const otherMailboxes =
    item.open.kind === "email"
      ? otherLocations(item.open.locations, activeEmailAccountId)
      : [];

  return (
    <div className="flex w-full min-w-0 items-start">
      {row}
      {otherMailboxes.map((location) => {
        const other = searchItemOpenTarget(
          item,
          location.emailAccountId,
          searchAddress,
        );
        if (other.type !== "internal") return null;
        return (
          <Link
            key={`${location.emailAccountId}:${location.messageId}`}
            href={other.href}
            onClick={onOpenMail}
            title={t`Open in ${location.account}`}
            className="mt-2 mr-2 max-w-32 shrink-0 truncate rounded p-1 text-xs text-muted-foreground hover:bg-accent"
          >
            {location.account}
          </Link>
        );
      })}
      {conversation}
    </div>
  );
}

function WhyLine({ why }: { why: SearchItemWhy }) {
  switch (why.kind) {
    case "title":
      return <Trans>Matched the title</Trans>;
    case "label":
      return <Trans>Matched the label {why.name}</Trans>;
    case "person":
      return <Trans>Matched the person {why.name}</Trans>;
    case "fileName":
      return <Trans>Matched the file name</Trans>;
    case "inside":
      return <Trans>Found inside</Trans>;
  }
}

function IndexFreshnessNotice({ freshness }: { freshness?: IndexFreshness }) {
  if (!freshness) return null;
  if (freshness.catchingUp) {
    return (
      <p className="mt-1 text-xs text-muted-foreground">
        <Trans>Older email is still being indexed.</Trans>
      </p>
    );
  }
  if (freshness.behind && freshness.through) {
    return (
      <p className="mt-1 text-xs text-muted-foreground">
        <Trans>Indexed up to {formatFreshnessTime(freshness.through)}</Trans>
      </p>
    );
  }
  return null;
}

function formatFreshnessTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(parsed);
}

function formatResultDate(date: string | null): string {
  if (!date) return "";
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(parsed);
}

// The same person once, by address; two people with one name both show.
function peopleNames(people: string[]) {
  const byPerson = new Map<string, string>();
  for (const person of people) {
    const key = (extractEmailAddress(person) || person).toLowerCase();
    if (!byPerson.has(key)) byPerson.set(key, extractNameFromEmail(person));
  }
  return [...byPerson.values()].join(", ");
}

// The whole-conversation view lists every mail; a search shows each
// conversation once.
function conversationRows(items: SearchItem[], thread: string | undefined) {
  return thread
    ? items.map((item) => ({ item, mailCount: 1 }))
    : collapseEmailConversations(items);
}

// The row itself opens the active mailbox's copy, else the first; the rest are
// offered beside it.
function otherLocations(
  locations: SearchEmailLocation[],
  activeEmailAccountId: string,
) {
  const shown =
    locations.find((loc) => loc.emailAccountId === activeEmailAccountId) ??
    locations[0];
  const seen = new Set([shown?.emailAccountId]);
  return locations.filter((loc) => {
    if (seen.has(loc.emailAccountId)) return false;
    seen.add(loc.emailAccountId);
    return true;
  });
}

function placeKey(address: string) {
  return `search-place:${address}`;
}

function rememberPlace(address: string, root: HTMLElement | null) {
  const offsets: number[] = [];
  for (let el: HTMLElement | null = root; el; el = el.parentElement)
    offsets.push(el.scrollTop);
  try {
    sessionStorage.setItem(
      placeKey(address),
      JSON.stringify({ offsets, window: window.scrollY }),
    );
  } catch {
    // A full or blocked store only loses the place.
  }
}

function restorePlace(address: string, root: HTMLElement | null) {
  try {
    const stored = sessionStorage.getItem(placeKey(address));
    if (!stored) return;
    sessionStorage.removeItem(placeKey(address));
    const place = JSON.parse(stored) as { offsets: number[]; window: number };
    let index = 0;
    for (let el: HTMLElement | null = root; el; el = el.parentElement)
      el.scrollTop = place.offsets[index++] ?? 0;
    window.scrollTo({ top: place.window });
  } catch {
    // Without a readable place the list simply starts at the top.
  }
}

function scrollToTop(root: HTMLElement | null) {
  for (let el: HTMLElement | null = root; el; el = el.parentElement)
    el.scrollTop = 0;
  window.scrollTo({ top: 0 });
}

// Focus and finger count only in the results: a filter button that was just
// pressed holds the focus too, and that is no reader.
function readerIsInList(
  root: HTMLElement | null,
  list: HTMLElement | null,
  touching: boolean,
) {
  if (touching) return true;
  if (list?.contains(document.activeElement)) return true;
  for (let el: HTMLElement | null = root; el; el = el.parentElement)
    if (el.scrollTop > 0) return true;
  return window.scrollY > 0;
}

// An event's day and time in the browser's zone. An all-day event fills whole
// UTC days, so its day is read in UTC and is the same day in every zone.
function formatEventWhen(event: NonNullable<SearchItem["event"]>): string {
  if (!event.start) return "";
  const start = new Date(event.start);
  if (Number.isNaN(start.getTime())) return "";
  if (event.allDay) {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: "UTC",
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(start);
  }
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(start);
}

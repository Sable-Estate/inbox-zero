"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { GetEngineTagSuggestionsResponse } from "@/app/api/engine/tags/suggestions/route";
import { watch } from "@/components/AddToProject";
import { toastError, toastUndo } from "@/components/Toast";
import { TagChip } from "@/components/tags/TagChips";
import { useTagContext } from "@/components/tags/use-tag-text";
import {
  refreshAllTags,
  suggestionsKey,
  useSuggestionsRefreshing,
} from "@/components/tags/use-tags";
import {
  decideTagSuggestionAction,
  refuseProjectSuggestionAction,
  undoSuggestionDecisionsAction,
} from "@/utils/actions/engine-tags";
import {
  addToProjectAction,
  undoAddToProjectAction,
} from "@/utils/actions/projects";
import { placeKey, type TagPlace } from "@/utils/engine/tags/place-types";
import { getActionErrorMessage } from "@/utils/error";

type Suggestion = GetEngineTagSuggestionsResponse["suggestions"][number];
type Result = { serverError?: string; validationErrors?: unknown } | undefined;

// A tag or a project the engine thinks fits the open email or the file, as a
// chip with a dotted edge: a press on the name is Yes, the x is No. Quiet: it
// loads after the page, and when nothing comes or the call fails, nothing shows.
export function PlaceSuggestions({
  place,
  enabled,
}: {
  place: TagPlace;
  enabled: boolean;
}) {
  const { t } = useLingui();
  const ctx = useTagContext();
  const { data } = useSWR<GetEngineTagSuggestionsResponse>(
    enabled && place.kind !== "conversation" ? suggestionsKey(place) : null,
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
  // Answered and not yet read back: hidden at once, shown again if not saved.
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  const busy = useRef(new Set<string>());
  const refreshing = useSuggestionsRefreshing(place);

  // An answer is forgotten once fresh data no longer holds that suggestion, so
  // a later suggestion of the same tag or project shows again.
  if (data) {
    const held = new Set(data.suggestions.map((s) => keyOf(place, s)));
    const read = [...answered].filter(
      (key) =>
        key.startsWith(`${placeKey(place)}|`) &&
        !held.has(key) &&
        !busy.current.has(key),
    );
    if (read.length)
      setAnswered(
        (now) => new Set([...now].filter((key) => !read.includes(key))),
      );
  }

  const shown = (data?.suggestions ?? []).filter(
    (s) => !answered.has(keyOf(place, s)),
  );
  if (shown.length === 0 || refreshing) return null;

  const run = async (s: Suggestion, work: () => Promise<boolean>) => {
    const key = keyOf(place, s);
    if (busy.current.has(key)) return;
    busy.current.add(key);
    setAnswered((now) => new Set(now).add(key));
    const kept = await work().catch(() => false);
    if (!kept) setAnswered(without(key));
    busy.current.delete(key);
    await refreshAllTags(ctx.mutate, [place]);
  };

  // Gone from the screen only while the answer is on its way; whatever the
  // engine says next is read from the server again.
  const showAgain = (s: Suggestion) => setAnswered(without(keyOf(place, s)));

  const undoDecision = (s: Suggestion, decisionIds: string[]) => async () => {
    const result = await attempt(() =>
      undoSuggestionDecisionsAction({ decisionIds }),
    );
    if (failed(result)) return toastFailure(result);
    if (result?.data?.complete === false)
      toastError({ description: t`Only a part was undone.` });
    showAgain(s);
    await refreshAllTags(ctx.mutate, [place]);
  };

  const decide = (s: Suggestion, action: "accept" | "refuse") => {
    if (s.kind === "project" && action === "accept")
      return run(s, () => addToProject(s));
    return run(s, async () => {
      const result =
        s.kind === "tag"
          ? await attempt(() =>
              decideTagSuggestionAction({ place, tagId: s.id, action }),
            )
          : await attempt(() =>
              refuseProjectSuggestionAction({ place, projectId: s.id }),
            );
      const decisionIds = decisionsOf(result);
      if (!decisionIds.length) {
        toastFailure(result);
        return false;
      }
      const partly =
        (result as { data?: { complete?: boolean } } | undefined)?.data
          ?.complete === false;
      toastUndo({
        message: partly
          ? t`Only a part was saved. It may be suggested again.`
          : action === "accept"
            ? ctx.text.accepted
            : ctx.text.refused,
        onUndo: undoDecision(s, decisionIds),
      });
      return true;
    });
  };

  const addToProject = async (s: Extract<Suggestion, { kind: "project" }>) => {
    const target =
      place.kind === "email"
        ? {
            kind: "thread" as const,
            emailAccountId: place.emailAccountId,
            id: place.threadId,
          }
        : place.kind === "file"
          ? { kind: "file" as const, storageFileId: place.fileId }
          : null;
    if (!target) return false;
    const result = await attempt(() =>
      addToProjectAction({ projectId: s.id, target }),
    );
    const added = result?.data;
    if (!added) {
      toastFailure(result);
      return false;
    }
    const stop = new AbortController();
    toastUndo({
      message:
        place.kind === "email"
          ? t`Adding this conversation to ${s.name}`
          : t`Adding to ${s.name}`,
      onUndo: async () => {
        stop.abort();
        if (added.rowIds.length) {
          const undone = await attempt(() =>
            undoAddToProjectAction({ projectId: s.id, rowIds: added.rowIds }),
          );
          if (failed(undone)) return toastFailure(undone);
        }
        showAgain(s);
        await refreshAllTags(ctx.mutate, [place]);
      },
    });
    watch(
      s,
      new Set(added.itemIds),
      { done: t`Added to ${s.name}`, failed: t`Couldn't be added` },
      stop.signal,
    ).catch(() => undefined);
    return true;
  };

  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {shown.map((s) =>
        s.kind === "tag" ? (
          <TagChip
            key={keyOf(place, s)}
            tag={{ id: s.id, name: s.name, kind: s.tagKind, suggested: true }}
            onAccept={() => decide(s, "accept")}
            onRemove={() => decide(s, "refuse")}
          />
        ) : (
          <TagChip
            key={keyOf(place, s)}
            tag={{
              id: s.id,
              name: t`Add to ${s.name} · ${plural(s.people, {
                one: "only you see it",
                other: "# people see it",
              })}`,
              kind: "project",
              suggested: true,
            }}
            labels={{
              accept: t`Add to ${s.name}`,
              refuse: t`Don't suggest ${s.name}`,
            }}
            onAccept={() => decide(s, "accept")}
            onRemove={() => decide(s, "refuse")}
          />
        ),
      )}
    </span>
  );
}

function keyOf(place: TagPlace, s: Suggestion) {
  return `${placeKey(place)}|${s.kind}|${s.id}`;
}

function without(key: string) {
  return (now: Set<string>) => {
    const next = new Set(now);
    next.delete(key);
    return next;
  };
}

async function attempt<T extends Result>(work: () => Promise<T>) {
  try {
    return await work();
  } catch {
    return;
  }
}

function failed(result: Result) {
  return !result || Boolean(result.serverError || result.validationErrors);
}

function decisionsOf(result: unknown) {
  const data = (
    result as
      | { data?: { decisionId?: string; decisionIds?: string[] } }
      | undefined
  )?.data;
  return data?.decisionIds ?? (data?.decisionId ? [data.decisionId] : []);
}

function toastFailure(result: Result) {
  toastError({
    description: getActionErrorMessage({
      serverError: result?.serverError,
    } as Parameters<typeof getActionErrorMessage>[0]),
  });
}

"use client";

import { useLingui } from "@lingui/react/macro";
import { useSyncExternalStore } from "react";
import { useSWRConfig } from "swr";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import type { GetWorkflowsResponse } from "@/app/api/user/workflows/route";
import { toastError, toastSuccess, toastUndo } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  cleanUpGoneWorkflowAction,
  copyWorkflowAction,
  hideWorkflowAction,
  removeWorkflowAction,
  restoreWorkflowAction,
  shareWorkflowAction,
  switchWorkflowAction,
} from "@/utils/actions/workflows";
import type { Problem, Outcome } from "@/utils/workflows/service";
import type { WorkflowView } from "@/utils/workflows/view";

export const WORKFLOWS_KEY = "/api/user/workflows";

// Workflows deleted on this screen: hidden at once, and kept hidden through
// list refreshes until the real delete (or Undo) is done.
const hidden = new Set<string>();
const listeners = new Set<() => void>();
let hiddenSnapshot: string[] = [];

export function useHiddenIds() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => hiddenSnapshot,
    () => hiddenSnapshot,
  );
}

function setHidden(id: string, isHidden: boolean) {
  if (isHidden) hidden.add(id);
  else hidden.delete(id);
  hiddenSnapshot = [...hidden];
  for (const listener of listeners) listener();
}

export function workflowKey(id: string, emailAccountId: string) {
  return `/api/user/workflows/${encodeURIComponent(id)}?emailAccountId=${encodeURIComponent(emailAccountId)}`;
}

// A server action that gave no answer reads as "unreachable".
export async function run<T>(
  action: () => Promise<{ data?: Outcome<T> } | undefined>,
): Promise<Outcome<T>> {
  try {
    const result = await action();
    return result?.data ?? { ok: false, problem: "unreachable" };
  } catch {
    return { ok: false, problem: "unreachable" };
  }
}

export function useWorkflowOperations() {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { mutate } = useSWRConfig();

  const refresh = (id?: string) =>
    Promise.all([
      mutate(WORKFLOWS_KEY),
      id ? mutate(workflowKey(id, emailAccountId)) : undefined,
      id
        ? mutate(`/api/user/workflows/${encodeURIComponent(id)}/versions`)
        : undefined,
    ]);

  const problemText = (problem: Problem) => {
    switch (problem) {
      case "mailbox_missing":
        return t`The mailbox it uses isn't linked any more`;
      case "gone":
        return t`This workflow is gone`;
      case "changed":
        return t`Changed in another window`;
      case "setting_up":
        return t`Raven Elite is still setting up. Try again in a few minutes.`;
      default:
        return t`Couldn't reach Raven Elite. Try again.`;
    }
  };

  // The change is kept; only the person can still take a waiting letter back.
  const warnIfMailMayGo = (result: Outcome<unknown>) => {
    if (result.ok && result.mailMayStillGo)
      toastError({
        description: t`Done, but one letter may still be sent. To take it back, open the last run of this workflow and press Undo.`,
      });
  };

  // The switch shows the new state at once and is set back if it fails.
  const switchOne = async (workflow: WorkflowView, on: boolean) => {
    const shown = on
      ? workflow.confirmed
        ? "ready"
        : "needs_confirmation"
      : "off";
    const set = (state: WorkflowView["state"]) =>
      Promise.all([
        patchList(mutate, workflow.id, { state }),
        patchOne(mutate, workflowKey(workflow.id, emailAccountId), { state }),
      ]);
    await set(shown);
    const result = await run(() =>
      switchWorkflowAction(emailAccountId, { id: workflow.id, on }),
    );
    if (!result.ok) {
      // No answer is not "it failed": read again and see what is true now.
      const now =
        result.problem === "unreachable"
          ? await readNow(workflow.id, emailAccountId)
          : null;
      if (!now || (now.state !== "off") !== on) {
        await set(workflow.state);
        toastError({ description: problemText(result.problem) });
      }
      await refresh(workflow.id);
      return;
    }
    warnIfMailMayGo(result);
    await refresh(workflow.id);
    toastUndo({
      message: on ? t`Switched on` : t`Switched off`,
      onUndo: async () => {
        await set(workflow.state);
        const back = await run(() =>
          switchWorkflowAction(emailAccountId, {
            id: workflow.id,
            on: workflow.state !== "off",
          }),
        );
        if (!back.ok) toastError({ description: problemText(back.problem) });
        await refresh(workflow.id);
      },
    });
  };

  const shareOne = async (workflow: WorkflowView, shared: boolean) => {
    const result = await run(() =>
      shareWorkflowAction(emailAccountId, { id: workflow.id, shared }),
    );
    if (!result.ok) {
      toastError({ description: problemText(result.problem) });
      return;
    }
    toastUndo({
      message: shared
        ? t`Shared with everyone in your organization`
        : t`Stopped sharing. Colleagues can't see it any more.`,
      onUndo: async () => {
        const back = await run(() =>
          shareWorkflowAction(emailAccountId, {
            id: workflow.id,
            shared: !shared,
          }),
        );
        if (!back.ok) toastError({ description: problemText(back.problem) });
        else if (!shared)
          toastSuccess({
            description: t`Shared again. Colleagues have to switch it on again.`,
          });
        await refresh(workflow.id);
      },
    });
  };

  const goBackTo = async (workflow: WorkflowView, version: number) => {
    const result = await run(() =>
      restoreWorkflowAction(emailAccountId, {
        id: workflow.id,
        version,
        from: workflow.version,
      }),
    );
    let restored = result.ok ? result.value : null;
    if (!result.ok && result.problem === "unreachable") {
      const now = await readNow(workflow.id, emailAccountId);
      if (now && now.version === workflow.version + 1) restored = now;
    }
    if (!restored) {
      toastError({
        description: problemText(result.ok ? "unreachable" : result.problem),
      });
      return null;
    }
    const done = restored;
    warnIfMailMayGo(result);
    toastUndo({
      message: t`Went back to version ${version}`,
      onUndo: async () => {
        const back = await run(() =>
          restoreWorkflowAction(emailAccountId, {
            id: workflow.id,
            version: workflow.version,
            from: done.version,
          }),
        );
        if (!back.ok) toastError({ description: problemText(back.problem) });
        await refresh(workflow.id);
      },
    });
    await refresh(workflow.id);
    return done;
  };

  // Delete is final in the engine. It is switched off and hidden at once, and
  // the real delete goes when the notice is gone, exactly once and never after
  // Undo. A tab closed before that leaves it in the list, switched off.
  const deleteOne = async (workflow: WorkflowView, onHidden?: () => void) => {
    const wasOn = workflow.state !== "off";
    setHidden(workflow.id, true);
    const hidden = await run(() =>
      hideWorkflowAction(emailAccountId, { id: workflow.id }),
    );
    if (!hidden.ok) {
      setHidden(workflow.id, false);
      toastError({ description: problemText(hidden.problem) });
      return;
    }
    onHidden?.();
    warnIfMailMayGo(hidden);
    let sent = false;
    toastUndo({
      message: t`Workflow deleted`,
      onGone: async () => {
        sent = true;
        const removed = await run(() =>
          removeWorkflowAction(emailAccountId, { id: workflow.id }),
        );
        setHidden(workflow.id, false);
        if (
          !removed.ok &&
          removed.problem !== "gone" &&
          !(await goneAfterNoAnswer(workflow.id, removed.problem))
        )
          toastError({
            description: t`Couldn't delete it. It is still here, switched off.`,
          });
        await mutate(WORKFLOWS_KEY);
      },
      onUndo: async () => {
        if (sent) {
          toastError({ description: t`This workflow is gone` });
          return;
        }
        if (wasOn) {
          const back = await run(() =>
            switchWorkflowAction(emailAccountId, {
              id: workflow.id,
              on: true,
            }),
          );
          if (!back.ok) toastError({ description: problemText(back.problem) });
        }
        setHidden(workflow.id, false);
        await refresh(workflow.id);
      },
    });
  };

  // After a save: Undo puts the old version back, or after a first save
  // deletes the workflow, but only while it still has the saved version.
  const offerSavedUndo = (saved: WorkflowView, restoreTo?: number) => {
    const needsOk = saved.outgoing && !saved.confirmed;
    toastUndo({
      message:
        restoreTo !== undefined || needsOk
          ? t`Workflow saved`
          : t`Workflow saved and switched on`,
      onUndo: async () => {
        const back =
          restoreTo !== undefined
            ? await run(() =>
                restoreWorkflowAction(emailAccountId, {
                  id: saved.id,
                  version: restoreTo,
                  from: saved.version,
                }),
              )
            : await run(() =>
                removeWorkflowAction(emailAccountId, {
                  id: saved.id,
                  ifVersion: saved.version,
                }),
              );
        if (
          !back.ok &&
          !(
            restoreTo === undefined &&
            (await goneAfterNoAnswer(saved.id, back.problem))
          )
        )
          toastError({
            description:
              restoreTo === undefined && back.problem === "changed"
                ? t`It was changed meanwhile, so it stays.`
                : t`Couldn't undo. Look at the workflow.`,
          });
        await refresh(saved.id);
      },
    });
  };

  // A delete that got no answer may still have gone through. When the
  // workflow is found gone, the server takes back waiting mail and removes the
  // Raven Drive copy, as it does after an answered delete.
  const goneAfterNoAnswer = async (id: string, problem: Problem) => {
    if (problem === "gone") return true;
    if (!(await isGoneNow(id, emailAccountId, problem))) return false;
    const cleanUp = () =>
      run(() => cleanUpGoneWorkflowAction(emailAccountId, { id }));
    if (!(await cleanUp()).ok && !(await cleanUp()).ok)
      // biome-ignore lint/suspicious/noConsole: the browser has no logger; only the id is written
      console.warn("Workflow clean-up failed", id);
    return true;
  };

  const copyOne = async (workflow: WorkflowView, requestId: string) => {
    const result = await run(() =>
      copyWorkflowAction(emailAccountId, {
        id: workflow.id,
        requestId,
        name: workflow.name,
      }),
    );
    if (!result.ok) {
      toastError({ description: problemText(result.problem) });
      return null;
    }
    await mutate(WORKFLOWS_KEY);
    return result.value;
  };

  return {
    switchOne,
    shareOne,
    goBackTo,
    deleteOne,
    offerSavedUndo,
    copyOne,
    refresh,
    problemText,
  };
}

type Mutate = ReturnType<typeof useSWRConfig>["mutate"];

export async function readNow(
  id: string,
  emailAccountId: string,
): Promise<WorkflowView | null> {
  try {
    const response = await fetch(workflowKey(id, emailAccountId));
    const body = (await response.json()) as
      | { ok: true; value: { workflow: WorkflowView } }
      | { ok: false };
    return body.ok ? body.value.workflow : null;
  } catch {
    return null;
  }
}

// A delete that got no answer may still have happened: read again.
async function isGoneNow(id: string, emailAccountId: string, problem: Problem) {
  if (problem === "gone") return true;
  if (problem !== "unreachable") return false;
  try {
    const response = await fetch(workflowKey(id, emailAccountId));
    const body = (await response.json()) as { ok: boolean; problem?: Problem };
    return !body.ok && body.problem === "gone";
  } catch {
    return false;
  }
}

function patchOne(
  mutate: Mutate,
  key: string,
  patch: Partial<Pick<WorkflowView, "state">>,
) {
  return mutate<GetWorkflowResponse>(
    key,
    (current) =>
      current?.ok
        ? {
            ...current,
            value: {
              ...current.value,
              workflow: { ...current.value.workflow, ...patch },
            },
          }
        : current,
    { revalidate: false },
  );
}

function patchList(
  mutate: Mutate,
  id: string,
  patch: Partial<Pick<WorkflowView, "state">>,
) {
  return mutate<GetWorkflowsResponse>(
    WORKFLOWS_KEY,
    (current) =>
      current?.ok
        ? {
            ...current,
            value: {
              ...current.value,
              workflows: current.value.workflows.map((w) =>
                w.id === id ? { ...w, ...patch } : w,
              ),
            },
          }
        : current,
    { revalidate: false },
  );
}

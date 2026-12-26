"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { WorkflowIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import type { GetWorkflowsResponse } from "@/app/api/user/workflows/route";
import { LoadingContent } from "@/components/LoadingContent";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import type { WorkflowView } from "@/utils/workflows/view";
import { AllowSendingDialog } from "./AllowSendingDialog";
import { useLastRuns } from "./use-last-runs";
import {
  useHiddenIds,
  useWorkflowOperations,
  WORKFLOWS_KEY,
} from "./workflow-operations";
import { runSummaryWords, triggerWords } from "./workflow-words";

export function WorkflowsList() {
  const { emailAccountId } = useAccount();
  const { data, error, isLoading, mutate } =
    useSWR<GetWorkflowsResponse>(WORKFLOWS_KEY);
  const hidden = useHiddenIds();

  const workflows =
    data?.ok === true
      ? data.value.workflows.filter((w) => !hidden.includes(w.id))
      : [];
  const known = useLastRuns(workflows.map((w) => w.id));
  const [asking, setAsking] = useState<WorkflowView | null>(null);

  const newHref = prefixPath(emailAccountId, "/workflows/new");

  if (data && !data.ok) {
    return data.problem === "unreachable" ? (
      <div className="rounded-lg border p-6 text-center">
        <p className="text-sm">
          <Trans>Couldn't load your workflows</Trans>
        </p>
        <Button className="mt-3 max-[820px]:min-h-11" onClick={() => mutate()}>
          <Trans>Try again</Trans>
        </Button>
      </div>
    ) : (
      <p className="text-muted-foreground text-sm">
        <Trans>Workflows aren't available here</Trans>
      </p>
    );
  }

  return (
    <LoadingContent loading={isLoading} error={data ? undefined : error}>
      {data?.ok && workflows.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-12 text-center">
          <WorkflowIcon className="size-8 text-muted-foreground" />
          <p className="text-muted-foreground text-sm">
            {data.value.settingUp ? (
              <Trans>
                Raven Elite is still setting up. Try again in a few minutes.
              </Trans>
            ) : (
              <Trans>A workflow is a list of steps that run for you.</Trans>
            )}
          </p>
          <Button asChild className="max-[820px]:min-h-11">
            <Link href={newHref}>
              <Trans>New workflow</Trans>
            </Link>
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex justify-end">
            <Button asChild className="max-[820px]:min-h-11 max-[820px]:w-full">
              <Link href={newHref}>
                <Trans>New workflow</Trans>
              </Link>
            </Button>
          </div>
          <ul className="space-y-2">
            {workflows.map((workflow) => (
              <WorkflowRow
                key={workflow.id}
                workflow={workflow}
                mine={known[workflow.id]?.mine ?? null}
                last={known[workflow.id]?.last ?? null}
                onAllow={() => setAsking(workflow)}
              />
            ))}
          </ul>
        </div>
      )}
      {asking && (
        <AllowSendingDialog
          workflow={asking}
          onDone={() => setAsking(null)}
          onNotNow={() => setAsking(null)}
        />
      )}
    </LoadingContent>
  );
}

function WorkflowRow({
  workflow,
  mine,
  last,
  onAllow,
}: {
  workflow: WorkflowView;
  mine: boolean | null;
  last: Parameters<typeof runSummaryWords>[1];
  onAllow: () => void;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const { switchOne } = useWorkflowOperations();
  const href = prefixPath(
    emailAccountId,
    `/workflows/${encodeURIComponent(workflow.id)}`,
  );
  const first = workflow.steps[0]?.instruction ?? "";
  const missing = workflow.missing_mailboxes.length > 0;

  return (
    <li className="flex items-center gap-3 rounded-lg border bg-card p-3">
      <Link
        href={href}
        className="min-w-0 flex-1 rounded-md hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-[820px]:min-h-11"
      >
        <span className="block truncate font-medium text-sm">
          {workflow.name}
        </span>
        <span className="block truncate text-muted-foreground text-sm">
          {triggerWords(i18n, workflow.trigger)}
          {first ? ` · ${first}` : ""}
        </span>
        <span className="block truncate text-muted-foreground text-xs">
          {mine === false && (
            <>
              <Trans>Shared with you</Trans>
              {" · "}
            </>
          )}
          {runSummaryWords(i18n, last ?? { state: "none" })}
        </span>
        {workflow.state === "needs_confirmation" && !missing && (
          <span className="block text-amber-700 text-xs dark:text-amber-400">
            <Trans>Needs your OK again</Trans>
          </span>
        )}
        {missing && (
          <span className="block text-amber-700 text-xs dark:text-amber-400">
            <Trans>The mailbox it uses isn't linked any more</Trans>
          </span>
        )}
      </Link>
      {workflow.state === "needs_confirmation" && !missing && (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 max-[820px]:min-h-11"
          onClick={onAllow}
        >
          <span className="sr-only">{workflow.name}: </span>
          <Trans>Allow sending</Trans>
        </Button>
      )}
      {missing && mine === true && (
        <Button
          asChild
          variant="outline"
          size="sm"
          className="shrink-0 max-[820px]:min-h-11"
        >
          <Link href={`${href}/edit`}>
            <Trans>Choose another</Trans>
          </Link>
        </Button>
      )}
      <label
        htmlFor={`switch-${workflow.id}`}
        className="flex shrink-0 cursor-pointer items-center justify-center max-[820px]:min-h-11 max-[820px]:min-w-11"
      >
        <Switch
          id={`switch-${workflow.id}`}
          aria-label={t`Switch ${workflow.name} on or off`}
          checked={workflow.state !== "off"}
          onCheckedChange={(on) => switchOne(workflow, on)}
        />
      </label>
    </li>
  );
}

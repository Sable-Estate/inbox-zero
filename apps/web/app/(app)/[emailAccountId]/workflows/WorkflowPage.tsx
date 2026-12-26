"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeftIcon, MoreHorizontalIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import useSWR from "swr";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import type { GetWorkflowRunsResponse } from "@/app/api/user/workflows/[workflowId]/runs/route";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError, toastInfo, toastSuccess } from "@/components/Toast";
import { PageHeading, PageSubHeading } from "@/components/Typography";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { useAccount } from "@/providers/EmailAccountProvider";
import { startRunAction, undoSendAction } from "@/utils/actions/workflows";
import { prefixPath } from "@/utils/path";
import { isOutgoing } from "@/utils/workflows/body";
import type { RunView, WorkflowView } from "@/utils/workflows/view";
import { AllowSendingDialog } from "./AllowSendingDialog";
import { run, useWorkflowOperations, workflowKey } from "./workflow-operations";
import {
  formatTime,
  STEP_LABELS,
  stepStateWords,
  triggerWords,
} from "./workflow-words";

const SHOWN_AT_FIRST = 5;
const POLL_MS = 5000;
const POLL_LIMIT_MS = 3 * 60_000;

export function WorkflowPage({ workflowId }: { workflowId: string }) {
  const { emailAccountId } = useAccount();
  const { data, error, isLoading, mutate } = useSWR<GetWorkflowResponse>(
    workflowKey(workflowId, emailAccountId),
  );

  return (
    <div className="min-[821px]:max-w-2xl">
      <Link
        href={prefixPath(emailAccountId, "/workflows")}
        className="mb-4 inline-flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground max-[820px]:min-h-11 max-[820px]:w-full"
      >
        <ArrowLeftIcon className="size-4" />
        <Trans>Back</Trans>
      </Link>
      <LoadingContent loading={isLoading} error={data ? undefined : error}>
        {data && !data.ok ? (
          <Problem problem={data.problem} onRetry={() => mutate()} />
        ) : data ? (
          <Loaded
            workflow={data.value.workflow}
            canShare={data.value.canShare}
            canRun={data.value.canRun}
          />
        ) : null}
      </LoadingContent>
    </div>
  );
}

function Problem({
  problem,
  onRetry,
}: {
  problem: string;
  onRetry: () => void;
}) {
  if (problem === "unreachable")
    return (
      <div className="rounded-lg border p-6 text-center">
        <p className="text-sm">
          <Trans>Couldn't load this workflow</Trans>
        </p>
        <Button className="mt-3 max-[820px]:min-h-11" onClick={onRetry}>
          <Trans>Try again</Trans>
        </Button>
      </div>
    );
  if (problem === "off")
    return (
      <p className="text-muted-foreground text-sm">
        <Trans>Workflows aren't available here</Trans>
      </p>
    );
  if (problem === "setting_up")
    return (
      <p className="text-muted-foreground text-sm">
        <Trans>
          Raven Elite is still setting up. Try again in a few minutes.
        </Trans>
      </p>
    );
  return (
    <p className="text-sm">
      <Trans>This workflow is gone</Trans>
    </p>
  );
}

function Loaded({
  workflow,
  canShare,
  canRun,
}: {
  workflow: WorkflowView;
  canShare: boolean;
  canRun: boolean;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const router = useRouter();
  const ops = useWorkflowOperations();
  const [asking, setAsking] = useState(false);
  const base = prefixPath(
    emailAccountId,
    `/workflows/${encodeURIComponent(workflow.id)}`,
  );
  const mine = workflow.mine === true;
  const missing = workflow.missing_mailboxes.length > 0;
  const copyRequest = useRef(crypto.randomUUID());
  const [pollUntil, setPollUntil] = useState(0);

  const makeCopy = async () => {
    const copy = await ops.copyOne(workflow, copyRequest.current);
    if (copy)
      router.push(
        prefixPath(
          emailAccountId,
          `/workflows/${encodeURIComponent(copy.id)}/edit`,
        ),
      );
  };

  return (
    <div className="space-y-6">
      <div>
        <PageHeading>{workflow.name}</PageHeading>
        <PageSubHeading className="mt-1">
          {triggerWords(i18n, workflow.trigger)}
          {workflow.mine === false && (
            <>
              {" · "}
              <Trans>Shared with you</Trans>
            </>
          )}
        </PageSubHeading>
        {workflow.kind === "rule" && (
          <p className="mt-1 text-muted-foreground text-sm">
            <Trans>
              Made from an email rule. The rule itself stays as it is.
            </Trans>
          </p>
        )}
      </div>

      {missing && (
        <div className="rounded-lg border border-amber-500/50 p-3 text-sm">
          <p>
            <Trans>The mailbox it uses isn't linked any more</Trans>
          </p>
          {mine && (
            <Button
              asChild
              variant="outline"
              className="mt-2 max-[820px]:min-h-11"
            >
              <Link href={`${base}/edit`}>
                <Trans>Choose another</Trans>
              </Link>
            </Button>
          )}
        </div>
      )}

      {workflow.state === "needs_confirmation" && !missing && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/50 p-3 text-sm max-[820px]:flex-col max-[820px]:items-stretch">
          <p>
            <Trans>Needs your OK again</Trans>
          </p>
          <Button
            variant="outline"
            className="max-[820px]:min-h-11"
            onClick={() => setAsking(true)}
          >
            <Trans>Allow sending</Trans>
          </Button>
        </div>
      )}

      <label
        htmlFor="workflow-switch"
        className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border p-3 max-[820px]:min-h-11"
      >
        <span className="text-sm">
          <Trans>On</Trans>
        </span>
        <Switch
          id="workflow-switch"
          aria-label={t`Switch ${workflow.name} on or off`}
          checked={workflow.state !== "off"}
          onCheckedChange={(on) => ops.switchOne(workflow, on)}
        />
      </label>

      <ol className="space-y-2">
        {workflow.steps.map((step, index) => (
          <li key={step.id} className="rounded-lg border p-3 text-sm">
            <span className="font-medium">
              {index + 1}. {i18n._(STEP_LABELS[step.do])}
            </span>
            {(step.do === "post" || step.do === "invite") && (
              <span className="ml-2 text-muted-foreground">
                <Trans>Not possible yet</Trans>
              </span>
            )}
            <p className="mt-1 whitespace-pre-wrap">{step.instruction}</p>
            {isOutgoing(step.do) && step.to && (
              <p className="mt-1 text-muted-foreground">
                <Trans>To: {step.to.join(", ")}</Trans>
              </p>
            )}
          </li>
        ))}
      </ol>

      <div className="flex gap-2 max-[820px]:flex-col">
        {mine ? (
          <Button
            asChild
            size="lg"
            className="max-[820px]:min-h-11 max-[820px]:w-full"
          >
            <Link href={`${base}/edit`}>
              <Trans>Edit</Trans>
            </Link>
          </Button>
        ) : (
          <Button
            size="lg"
            className="max-[820px]:min-h-11 max-[820px]:w-full"
            onClick={makeCopy}
          >
            <Trans>Make my own copy</Trans>
          </Button>
        )}
        {canRun && (
          <RunNowButton
            workflowId={workflow.id}
            onStarted={() => setPollUntil(Date.now() + POLL_LIMIT_MS)}
          />
        )}
        {mine && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="lg"
                aria-label={t`More`}
                className="max-[820px]:min-h-11 max-[820px]:w-full"
              >
                <MoreHorizontalIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem asChild>
                <Link href={`${base}/versions`}>
                  <Trans>Earlier versions</Trans>
                </Link>
              </DropdownMenuItem>
              {canShare && (
                <>
                  <DropdownMenuItem
                    onClick={() => ops.shareOne(workflow, true)}
                  >
                    <Trans>Share with colleagues</Trans>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => ops.shareOne(workflow, false)}
                  >
                    <Trans>Stop sharing</Trans>
                  </DropdownMenuItem>
                </>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() =>
                  ops.deleteOne(workflow, () =>
                    router.push(prefixPath(emailAccountId, "/workflows")),
                  )
                }
              >
                <Trans>Delete</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {!canRun && (
        <p className="text-muted-foreground text-sm">
          <Trans>
            Workflows don't start by themselves yet. A connected AI app can read
            and follow them.
          </Trans>
        </p>
      )}

      <Runs workflowId={workflow.id} canUndo={canRun} pollUntil={pollUntil} />

      {asking && (
        <AllowSendingDialog
          workflow={workflow}
          onDone={() => setAsking(false)}
          onNotNow={() => setAsking(false)}
        />
      )}
    </div>
  );
}

function RunNowButton({
  workflowId,
  onStarted,
}: {
  workflowId: string;
  onStarted: () => void;
}) {
  const { emailAccountId } = useAccount();
  const { t } = useLingui();
  // One id for each press, kept when the press is repeated after no answer.
  const clickId = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const startProblemText = (problem: string) => {
    switch (problem) {
      case "off":
        return t`Raven Elite is switched off, so nothing was started.`;
      case "gone":
        return t`This workflow is gone, so nothing was started.`;
      case "not_started":
        return t`Raven Elite did not start it, so nothing was started.`;
      default:
        return t`Couldn't reach Raven Elite, so nothing was started. Try again.`;
    }
  };
  return (
    <Button
      variant="outline"
      size="lg"
      loading={busy}
      className="max-[820px]:min-h-11 max-[820px]:w-full"
      onClick={async () => {
        setBusy(true);
        const result = await run(() =>
          startRunAction(emailAccountId, {
            id: workflowId,
            clickId: clickId.current,
          }),
        );
        setBusy(false);
        if (result.ok) {
          clickId.current = crypto.randomUUID();
          onStarted();
          toastSuccess({ description: t`Started` });
        } else if (result.problem === "starting") {
          toastInfo({
            title: t`It's starting`,
            description: t`The first press is still at work. Nothing is started twice.`,
          });
        } else {
          toastError({ description: startProblemText(result.problem) });
        }
      }}
    >
      <Trans>Run now</Trans>
    </Button>
  );
}

function Runs({
  workflowId,
  canUndo,
  pollUntil,
}: {
  workflowId: string;
  canUndo: boolean;
  pollUntil: number;
}) {
  const { i18n, t } = useLingui();
  const { emailAccountId } = useAccount();
  const [shown, setShown] = useState(SHOWN_AT_FIRST);
  const [more, setMore] = useState<RunView[]>([]);
  const [undone, setUndone] = useState<Set<string>>(new Set());
  const [before, setBefore] = useState<string | null | undefined>(undefined);
  const url = `/api/user/workflows/${encodeURIComponent(workflowId)}/runs`;
  const { data, mutate } = useSWR<GetWorkflowRunsResponse>(url, {
    refreshInterval: (latest) =>
      Date.now() < pollUntil &&
      latest?.ok &&
      latest.value.runs[0]?.finished === false
        ? POLL_MS
        : 0,
  });

  if (!data) return null;
  if (!data.ok)
    return (
      <p className="text-muted-foreground text-sm">
        <Trans>Couldn't load the runs</Trans>
      </p>
    );
  const runs = [...data.value.runs, ...more];
  const next = before === undefined ? data.value.before : before;
  const showMore = async () => {
    if (shown + SHOWN_AT_FIRST > runs.length && next) {
      const response = await fetch(`${url}?before=${encodeURIComponent(next)}`);
      const page = (await response.json()) as GetWorkflowRunsResponse;
      if (page.ok) {
        setMore((m) => [...m, ...page.value.runs]);
        setBefore(page.value.before);
      }
    }
    setShown((n) => n + SHOWN_AT_FIRST);
  };

  const undo = async (runId: string, stepId: string) => {
    const answer = await run(async () => {
      const r = await undoSendAction(emailAccountId, { runId, stepId });
      return r?.data
        ? { data: { ok: true as const, value: r.data } }
        : undefined;
    });
    const result = answer.ok ? answer.value : "failed";
    if (result === "failed") {
      toastInfo({
        title: t`Couldn't take it back`,
        description: t`The letter may still be sent.`,
        action: { label: t`Try again`, onClick: () => undo(runId, stepId) },
      });
      return;
    }
    if (result === "cancelled")
      setUndone((done) => new Set(done).add(`${runId}:${stepId}`));
    toastSuccess({
      description:
        result === "cancelled"
          ? t`Cancelled. It was not sent.`
          : t`It was too late to undo`,
    });
    await mutate();
  };

  return (
    <section>
      <h2 className="font-medium text-sm">
        <Trans>Last runs</Trans>
      </h2>
      {runs.length === 0 ? (
        <p className="mt-2 text-muted-foreground text-sm">
          <Trans>Not run yet</Trans>
        </p>
      ) : (
        <ul className="mt-2 space-y-2">
          {runs.slice(0, shown).map((r) => (
            <li key={r.id} className="rounded-lg border p-3 text-sm">
              <p className="text-muted-foreground">
                {formatTime(i18n, r.createdAt)}
                {r.byHand && (
                  <>
                    {" · "}
                    <Trans>Run by hand</Trans>
                  </>
                )}
              </p>
              <ol className="mt-1 space-y-1">
                {r.steps.map((step, index) => (
                  <li
                    key={step.id}
                    className="flex items-center justify-between gap-2"
                  >
                    <span>
                      {index + 1}. {i18n._(STEP_LABELS[step.do])}:{" "}
                      {stepStateWords(i18n, step)}
                    </span>
                    {canUndo &&
                      !undone.has(`${r.id}:${step.id}`) &&
                      step.status === "claimed" &&
                      isOutgoing(step.do) && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="max-[820px]:min-h-11"
                          onClick={() => undo(r.id, step.id)}
                        >
                          <Trans>Undo</Trans>
                        </Button>
                      )}
                  </li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      )}
      {(runs.length > shown || next) && (
        <Button
          variant="outline"
          className="mt-2 max-[820px]:min-h-11 max-[820px]:w-full"
          onClick={showMore}
        >
          <Trans>Show more</Trans>
        </Button>
      )}
    </section>
  );
}

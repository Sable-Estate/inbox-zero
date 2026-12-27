"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeftIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import type { GetWorkflowVersionsResponse } from "@/app/api/user/workflows/[workflowId]/versions/route";
import { LoadingContent } from "@/components/LoadingContent";
import { PageHeading } from "@/components/Typography";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import { useWorkflowOperations, workflowKey } from "./workflow-operations";
import { formatTime, STEP_LABELS, triggerWords } from "./workflow-words";

// Earlier versions, newest first; with `version` one of them opens to read.
export function WorkflowVersions({
  workflowId,
  version,
}: {
  workflowId: string;
  version?: number;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const router = useRouter();
  const ops = useWorkflowOperations();
  const base = prefixPath(
    emailAccountId,
    `/workflows/${encodeURIComponent(workflowId)}`,
  );
  const { data, error, isLoading, mutate } =
    useSWR<GetWorkflowVersionsResponse>(
      `/api/user/workflows/${encodeURIComponent(workflowId)}/versions`,
    );
  const { data: current } = useSWR<GetWorkflowResponse>(
    workflowKey(workflowId, emailAccountId),
  );

  const versions = data?.ok ? data.value : [];
  const open = version ? versions.find((v) => v.version === version) : null;
  const now = current?.ok ? current.value.workflow : null;

  return (
    <div className="min-[821px]:max-w-2xl">
      <Link
        href={version ? `${base}/versions` : base}
        className="mb-4 inline-flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground max-[820px]:min-h-11 max-[820px]:w-full"
      >
        <ArrowLeftIcon className="size-4" />
        <Trans>Back</Trans>
      </Link>
      <LoadingContent loading={isLoading} error={data ? undefined : error}>
        {data && !data.ok && data.problem === "unreachable" && (
          <div className="space-y-3">
            <p className="text-sm">
              <Trans>Couldn't load the earlier versions</Trans>
            </p>
            <Button className="max-[820px]:min-h-11" onClick={() => mutate()}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        )}
        {data && !data.ok && data.problem !== "unreachable" && (
          <p className="text-sm">
            {data.problem === "off" ? (
              <Trans>Workflows aren't available here</Trans>
            ) : data.problem === "setting_up" ? (
              <Trans>
                Raven Elite is still setting up. Try again in a few minutes.
              </Trans>
            ) : (
              <Trans>This workflow is gone</Trans>
            )}
          </p>
        )}
        {data?.ok && !version && (
          <div className="space-y-4">
            <PageHeading>
              <Trans>Earlier versions</Trans>
            </PageHeading>
            <ul className="space-y-2">
              {versions.map((v) => (
                <li key={v.version}>
                  <Link
                    href={`${base}/versions/${v.version}`}
                    className="block rounded-lg border p-3 text-sm hover:bg-accent max-[820px]:min-h-11"
                  >
                    <span className="font-medium">
                      <Trans>Version {v.version}</Trans>
                    </span>
                    {now?.version === v.version && (
                      <span className="ml-2 text-muted-foreground">
                        <Trans>Current</Trans>
                      </span>
                    )}
                    <span className="block text-muted-foreground">
                      {v.name}
                      {v.created_at && ` · ${formatTime(i18n, v.created_at)}`}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
        {data?.ok && version && !open && (
          <p className="text-sm">
            <Trans>This workflow is gone</Trans>
          </p>
        )}
        {open && (
          <div className="space-y-4">
            <PageHeading>
              <Trans>Version {open.version}</Trans>
            </PageHeading>
            <p className="text-muted-foreground text-sm">
              {open.name} · {triggerWords(i18n, open.trigger)}
              {open.created_at && ` · ${formatTime(i18n, open.created_at)}`}
            </p>
            <ol className="space-y-2">
              {open.steps.map((step, index) => (
                <li key={step.id} className="rounded-lg border p-3 text-sm">
                  <span className="font-medium">
                    {index + 1}. {i18n._(STEP_LABELS[step.do])}
                  </span>
                  <p className="mt-1 whitespace-pre-wrap">{step.instruction}</p>
                  {step.to && (
                    <p className="mt-1 text-muted-foreground">
                      <Trans>To: {step.to.join(", ")}</Trans>
                    </p>
                  )}
                </li>
              ))}
            </ol>
            {now && now.version !== open.version && (
              <Button
                size="lg"
                className="max-[820px]:min-h-11 max-[820px]:w-full"
                aria-label={t`Go back to this one`}
                onClick={async () => {
                  const restored = await ops.goBackTo(now, open.version);
                  if (restored) router.push(base);
                }}
              >
                <Trans>Go back to this one</Trans>
              </Button>
            )}
          </div>
        )}
      </LoadingContent>
    </div>
  );
}

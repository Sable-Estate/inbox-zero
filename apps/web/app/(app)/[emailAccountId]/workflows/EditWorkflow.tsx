"use client";

import { Trans } from "@lingui/react/macro";
import Link from "next/link";
import useSWR from "swr";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import { LoadingContent } from "@/components/LoadingContent";
import { PageHeading } from "@/components/Typography";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import { fromView } from "./editor-state";
import { workflowKey } from "./workflow-operations";
import { WorkflowEditor } from "./WorkflowEditor";

export function EditWorkflow({ workflowId }: { workflowId: string }) {
  const { emailAccountId } = useAccount();
  const { data, error, isLoading, mutate } = useSWR<GetWorkflowResponse>(
    workflowKey(workflowId, emailAccountId),
    { revalidateOnFocus: false },
  );
  const workflow = data?.ok ? data.value.workflow : null;

  return (
    <LoadingContent loading={isLoading} error={data ? undefined : error}>
      {data && !data.ok && (
        <div className="space-y-3">
          <p className="text-sm">
            {data.problem === "unreachable" ? (
              <Trans>Couldn't load this workflow</Trans>
            ) : (
              <Trans>This workflow is gone</Trans>
            )}
          </p>
          {data.problem === "unreachable" ? (
            <Button className="max-[820px]:min-h-11" onClick={() => mutate()}>
              <Trans>Try again</Trans>
            </Button>
          ) : (
            <Button asChild className="max-[820px]:min-h-11">
              <Link href={prefixPath(emailAccountId, "/workflows")}>
                <Trans>Back</Trans>
              </Link>
            </Button>
          )}
        </div>
      )}
      {workflow &&
        (workflow.mine === false ? (
          <p className="text-sm">
            <Trans>Make your own copy to change it.</Trans>
          </p>
        ) : (
          <div className="space-y-4">
            <PageHeading>
              <Trans>Edit</Trans>
            </PageHeading>
            <WorkflowEditor
              key={workflow.version}
              initial={fromView(workflow)}
              existing={workflow}
            />
          </div>
        ))}
    </LoadingContent>
  );
}

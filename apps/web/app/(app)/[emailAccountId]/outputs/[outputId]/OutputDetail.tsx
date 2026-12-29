"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeftIcon } from "lucide-react";
import { useAction } from "next-safe-action/hooks";
import Link from "next/link";
import { useRouter } from "next/navigation";
import useSWR, { useSWRConfig } from "swr";
import type { GetOutputResponse } from "@/app/api/user/outputs/[outputId]/route";
import { toastError, toastSuccess, toastUndo } from "@/components/Toast";
import { LoadingContent } from "@/components/LoadingContent";
import { SavedOutputText } from "@/components/outputs/saved-output-text";
import {
  PageHeading,
  PageSubHeading,
  SectionHeader,
} from "@/components/Typography";
import { Button } from "@/components/ui/button";
import { useWorkflowsEnabled } from "@/hooks/useWorkflowsEnabled";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  deleteOutputAction,
  restoreOutputAction,
} from "@/utils/actions/outputs";
import { getActionErrorMessage } from "@/utils/error";
import { savedOutputSourceOpenTarget } from "@/utils/outputs/source-open-target";
import { prefixPath } from "@/utils/path";
import { formatTime } from "../../workflows/workflow-words";
import { OUTPUTS_LIST_KEY } from "../outputs-list-key";

export function OutputDetail({ outputId }: { outputId: string }) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const router = useRouter();
  const workflowsEnabled = useWorkflowsEnabled();

  const { mutate } = useSWRConfig();
  const outputKey = `/api/user/outputs/${outputId}`;

  const { data, error, isLoading } = useSWR<GetOutputResponse>(outputKey);

  // Undo is pressed after this screen has closed, so it can't rely on
  // useAction, whose callbacks end with the component.
  const undoDelete = async () => {
    const result = await restoreOutputAction(emailAccountId, {
      outputId,
    }).catch(() => null);
    const problem = result
      ? getActionErrorMessage(result, "")
      : t`Please try again`;
    if (problem) {
      toastError({ title: t`Couldn't restore`, description: problem });
      return;
    }
    await Promise.all([mutate(OUTPUTS_LIST_KEY), mutate(outputKey)]);
  };

  const { execute: executeDelete, isExecuting: isDeleting } = useAction(
    deleteOutputAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        // The list would otherwise reuse an answer it got a moment ago.
        mutate(OUTPUTS_LIST_KEY);
        router.push(prefixPath(emailAccountId, "/outputs"));
        toastUndo({
          message: t`Output deleted`,
          onUndo: undoDelete,
        });
      },
      onError: (actionError) => {
        toastError({ description: getActionErrorMessage(actionError.error) });
      },
    },
  );

  const onCopy = async () => {
    if (!data?.text) return;
    try {
      await navigator.clipboard.writeText(data.text);
      toastSuccess({ description: t`Copied to clipboard` });
    } catch {
      toastError({ description: t`Couldn't copy to clipboard` });
    }
  };

  return (
    <div className="min-[821px]:max-w-2xl">
      <Link
        href={prefixPath(emailAccountId, "/outputs")}
        className="mb-4 inline-flex items-center gap-1 text-muted-foreground text-sm hover:text-foreground max-[820px]:min-h-11 max-[820px]:w-full"
      >
        <ArrowLeftIcon className="size-4" />
        <Trans>Back</Trans>
      </Link>

      <LoadingContent loading={isLoading} error={error}>
        {data && (
          <div className="space-y-6">
            <div>
              <PageHeading>{data.title}</PageHeading>
              <PageSubHeading className="mt-1">
                {data.appName ? (
                  <Trans>From {data.appName}</Trans>
                ) : (
                  <Trans>From the assistant</Trans>
                )}
                {" · "}
                {formatTime(i18n, data.madeAt)}
              </PageSubHeading>
            </div>

            <SavedOutputText text={data.text} />

            <div className="flex gap-2 max-[820px]:flex-col">
              {workflowsEnabled && (
                <Button
                  asChild
                  size="lg"
                  className="max-[820px]:min-h-11 max-[820px]:w-full"
                >
                  <Link
                    href={prefixPath(
                      emailAccountId,
                      `/workflows/new?output=${encodeURIComponent(outputId)}`,
                    )}
                  >
                    <Trans>Make a workflow</Trans>
                  </Link>
                </Button>
              )}
              <Button
                variant="outline"
                size="lg"
                className="max-[820px]:min-h-11 max-[820px]:w-full"
                onClick={onCopy}
              >
                <Trans>Copy</Trans>
              </Button>
              <Button
                variant="destructiveSoft"
                size="lg"
                className="max-[820px]:min-h-11 max-[820px]:w-full"
                loading={isDeleting}
                disabled={isDeleting}
                onClick={() => executeDelete({ outputId })}
              >
                <Trans>Delete</Trans>
              </Button>
            </div>

            {data.sources.length > 0 && (
              <div>
                <SectionHeader>
                  <Trans>Sources</Trans>
                </SectionHeader>
                <div className="mt-2 space-y-1">
                  {data.sources.map((source, index) => (
                    <SourceRow
                      key={source.available ? source.id : `gone-${index}`}
                      source={source}
                      emailAccountId={emailAccountId}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </LoadingContent>
    </div>
  );
}

type SavedOutputSourceRow = NonNullable<GetOutputResponse>["sources"][number];

function SourceRow({
  source,
  emailAccountId,
}: {
  source: SavedOutputSourceRow;
  emailAccountId: string;
}) {
  const rowClassName =
    "flex items-center rounded-md border px-3 py-2 text-sm hover:bg-accent max-[820px]:min-h-11 max-[820px]:w-full";

  if (!source.available) {
    return (
      <div className={`${rowClassName} text-muted-foreground`}>
        <Trans>No longer available</Trans>
      </div>
    );
  }

  const target = savedOutputSourceOpenTarget(source, emailAccountId);
  const label = source.title || <Trans>Untitled</Trans>;

  if (target?.type === "internal") {
    return (
      <Link href={target.href} className={rowClassName}>
        {label}
      </Link>
    );
  }
  if (target?.type === "external") {
    return (
      <a
        href={target.href}
        target="_blank"
        rel="noopener noreferrer"
        className={rowClassName}
      >
        {label}
      </a>
    );
  }
  return <div className={rowClassName}>{label}</div>;
}

"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { FileTextIcon } from "lucide-react";
import Link from "next/link";
import useSWRInfinite from "swr/infinite";
import type { GetOutputsResponse } from "@/app/api/user/outputs/route";
import { LoadingContent } from "@/components/LoadingContent";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { prefixPath } from "@/utils/path";
import { formatTime } from "../workflows/workflow-words";
import { getOutputsPageKey } from "./outputs-list-key";

export function OutputsList() {
  const { emailAccountId } = useAccount();
  const { i18n } = useLingui();
  const outputs = useSWRInfinite<GetOutputsResponse>(getOutputsPageKey, {
    // A deleted or restored output can stand on any page, not only the first.
    revalidateAll: true,
  });

  const items = outputs.data?.flatMap((page) => page.outputs) ?? [];
  const nextCursor = outputs.data?.at(-1)?.nextCursor;

  return (
    <LoadingContent
      loading={outputs.isLoading}
      error={outputs.data ? undefined : outputs.error}
    >
      {items.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed py-12 text-center">
          <FileTextIcon className="size-8 text-muted-foreground" />
          <p className="text-muted-foreground text-sm">
            <Trans>
              Nothing saved yet. Ask the assistant something and press Save.
            </Trans>
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((output) => (
            <Link
              key={output.id}
              href={prefixPath(emailAccountId, `/outputs/${output.id}`)}
              className="block rounded-lg border bg-card p-3 hover:bg-accent"
            >
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium text-sm">{output.title}</span>
                <time className="shrink-0 text-muted-foreground text-xs">
                  {formatTime(i18n, output.madeAt)}
                </time>
              </div>
              <p className="mt-1 text-muted-foreground text-sm">
                {output.appName ? (
                  <Trans>From {output.appName}</Trans>
                ) : (
                  <Trans>From the assistant</Trans>
                )}
                {output.sourceCount > 0 && (
                  <>
                    {" · "}
                    <Plural
                      value={output.sourceCount}
                      one="# source"
                      other="# sources"
                    />
                  </>
                )}
              </p>
            </Link>
          ))}
          {nextCursor && (
            <Button
              variant="outline"
              className="max-[820px]:min-h-11 max-[820px]:w-full"
              onClick={() => outputs.setSize(outputs.size + 1)}
            >
              <Trans>Show more</Trans>
            </Button>
          )}
        </div>
      )}
    </LoadingContent>
  );
}

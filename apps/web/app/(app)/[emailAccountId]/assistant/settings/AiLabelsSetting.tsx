"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { useAction } from "next-safe-action/hooks";
import { Toggle } from "@/components/Toggle";
import { enableAiLabelsAction } from "@/utils/actions/rule";
import { createSettingActionErrorHandler } from "@/utils/actions/error-handling";
import { SettingCard } from "@/components/SettingCard";
import { useEmailAccountFull } from "@/hooks/useEmailAccountFull";
import { usePremium } from "@/hooks/usePremium";
import { Skeleton } from "@/components/ui/skeleton";
import { LoadingContent } from "@/components/LoadingContent";

export function AiLabelsSetting() {
  const { t } = useLingui();
  const { data, isLoading, error, mutate } = useEmailAccountFull();
  const { hasAiAccess, isLoading: isLoadingPremium } = usePremium();

  const { execute } = useAction(
    enableAiLabelsAction.bind(null, data?.id ?? ""),
    {
      onSuccess: () => {
        mutate();
      },
      onError: createSettingActionErrorHandler({
        mutate,
        prefix: t`There was an error`,
      }),
    },
  );

  const handleToggle = useCallback(
    (enable: boolean) => {
      if (!data) return;
      mutate({ ...data, aiLabelsEnabled: enable }, false);
      execute({ enable });
    },
    [data, mutate, execute],
  );

  const loading = isLoading || isLoadingPremium;
  const enabled = hasAiAccess && (data?.aiLabelsEnabled ?? true);

  return (
    <SettingCard
      title={<Trans>AI labels</Trans>}
      description={
        loading || hasAiAccess
          ? t`When off, these keep working: rules with fixed conditions, learned patterns, labels carried along a conversation, and workflows. These stop: matching by a rule's written instructions, finding new cold senders, sender categories, and label names with a variable. To Reply and the other states are no longer set, nor the automatic drafts that hang on them.`
          : t`AI labels need AI access on your plan.`
      }
      right={
        <LoadingContent
          loading={loading}
          error={error}
          loadingComponent={<Skeleton className="h-8 w-32" />}
        >
          <Toggle
            name="ai-labels"
            enabled={enabled}
            onChange={handleToggle}
            disabled={!hasAiAccess}
          />
        </LoadingContent>
      }
    />
  );
}

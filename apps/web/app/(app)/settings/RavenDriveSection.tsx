"use client";

import { useEffect, useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import useSWR from "swr";
import { useAction } from "next-safe-action/hooks";
import type { RavenDrivePreferenceResponse } from "@/app/api/user/raven-drive/preference/route";
import { updateRavenDrivePreferenceAction } from "@/utils/actions/drive-preference";
import { getActionErrorMessage } from "@/utils/error";
import { toastError } from "@/components/Toast";
import { Switch } from "@/components/ui/switch";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";

const POLL_EVERY_MS = 3000;
const POLL_FOR_MS = 2 * 60 * 1000;

// The switch is 24px tall; the pseudo-element grows the tap area to 44px.
const TOUCH_TARGET =
  "relative after:absolute after:inset-x-0 after:-inset-y-2.5 after:content-['']";

export function RavenDriveSection() {
  const { t } = useLingui();
  const [pollUntil, setPollUntil] = useState(() => Date.now() + POLL_FOR_MS);
  // Re-renders when the two minutes are over, so the text doesn't stay stuck.
  const [pollOver, setPollOver] = useState(false);
  useEffect(() => {
    setPollOver(false);
    const timer = setTimeout(
      () => setPollOver(true),
      Math.max(0, pollUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pollUntil]);
  const { data, mutate } = useSWR<RavenDrivePreferenceResponse>(
    "/api/user/raven-drive/preference",
    {
      refreshInterval: (latest) =>
        latest?.configured &&
        latest.status === "setting-up" &&
        Date.now() < pollUntil
          ? POLL_EVERY_MS
          : 0,
    },
  );
  const { execute, isExecuting } = useAction(updateRavenDrivePreferenceAction, {
    onSuccess: ({ input }) => {
      if (input.enabled) setPollUntil(Date.now() + POLL_FOR_MS);
      mutate();
    },
    onError: ({ error }) =>
      toastError({ description: getActionErrorMessage(error) }),
  });

  if (!data?.configured) return null;

  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle id="raven-drive-setting-title">
          <Trans>Raven Drive</Trans>
        </ItemTitle>
        <ItemDescription
          id="raven-drive-setting-description"
          className="line-clamp-none"
        >
          <Description data={data} pollOver={pollOver} />
        </ItemDescription>
      </ItemContent>
      {data.status === "link-ended" ? null : (
        <ItemActions>
          <Switch
            className={TOUCH_TARGET}
            aria-label={t`Raven Drive`}
            aria-describedby="raven-drive-setting-description"
            checked={data.status !== "off"}
            disabled={isExecuting}
            onCheckedChange={(enabled) => execute({ enabled })}
          />
        </ItemActions>
      )}
    </Item>
  );
}

function Description({
  data,
  pollOver,
}: {
  data: Extract<RavenDrivePreferenceResponse, { configured: true }>;
  pollOver: boolean;
}) {
  if (data.status === "link-ended")
    return <Trans>Ask your administrator</Trans>;
  if (data.status === "off") return <Trans>Your files are kept.</Trans>;
  if (data.status === "ready") return <Trans>Your own space for files.</Trans>;
  if (data.status === "unavailable")
    return <Trans>Your drive isn't ready yet. Ask your administrator.</Trans>;
  if (data.status === "not-linked")
    return (
      <Trans>
        No drive is linked yet. Turn this off and on to try again, or ask your
        administrator.
      </Trans>
    );
  if (!pollOver) return <Trans>Raven Drive is being set up</Trans>;
  return <Trans>Setting up is taking longer. It will finish on its own.</Trans>;
}

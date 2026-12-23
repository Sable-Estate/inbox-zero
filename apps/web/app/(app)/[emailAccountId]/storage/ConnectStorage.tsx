"use client";

import { useState } from "react";
import useSWR from "swr";
import { useAction } from "next-safe-action/hooks";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { toastError, toastSuccess } from "@/components/Toast";
import { useAccount } from "@/providers/EmailAccountProvider";
import { disconnectStorageAction } from "@/utils/actions/storage";
import { captureException, getActionErrorMessage } from "@/utils/error";
import { fetchWithAccount } from "@/utils/fetch";
import { redirectToSafeUrl } from "@/utils/redirect";
import type { GetStorageAuthUrlResponse } from "@/app/api/storage/dropbox/auth-url/route";
import type { GetStorageConnectionsResponse } from "@/app/api/user/storage/connections/route";

const providers = ["dropbox", "box"] as const;
type Provider = (typeof providers)[number];

export function ConnectStorage({ onChanged }: { onChanged: () => void }) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [connecting, setConnecting] = useState<Provider>();
  const { data, mutate } = useSWR<GetStorageConnectionsResponse>(
    "/api/user/storage/connections",
  );
  const { execute: disconnect, isExecuting } = useAction(
    disconnectStorageAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Disconnected` });
        mutate();
        onChanged();
      },
      onError: ({ error }) =>
        toastError({
          title: t`Could not disconnect`,
          description: getActionErrorMessage(error),
        }),
    },
  );

  const names: Record<Provider, string> = { dropbox: "Dropbox", box: "Box" };

  const connect = async (provider: Provider) => {
    setConnecting(provider);
    try {
      const response = await fetchWithAccount({
        url: `/api/storage/${provider}/auth-url`,
        emailAccountId,
        init: { headers: { "Content-Type": "application/json" } },
      });
      if (!response.ok) throw new Error("Failed to start the connection");
      const body: GetStorageAuthUrlResponse = await response.json();
      if (!body?.url) throw new Error("Invalid auth URL");
      redirectToSafeUrl(body.url, { allowExternal: true });
    } catch (error) {
      captureException(error, { extra: { context: "Storage OAuth start" } });
      toastError({
        title: t`Could not start the connection`,
        description: t`Please try again or contact support`,
      });
      setConnecting(undefined);
    }
  };

  const available = providers.filter(
    (p) =>
      data?.available[p] || data?.connections.some((c) => c.provider === p),
  );
  if (!available.length && !data?.connections.length) return null;

  return (
    <div className="mt-4 flex flex-wrap items-center gap-2">
      {available.map((provider) => {
        const connection = data?.connections.find(
          (c) => c.provider === provider,
        );
        return connection ? (
          <Button
            key={provider}
            variant="outline"
            loading={isExecuting}
            onClick={() => disconnect({ provider })}
          >
            <Trans>
              Disconnect {names[provider]} ({connection.email})
            </Trans>
          </Button>
        ) : (
          <Button
            key={provider}
            variant="outline"
            loading={connecting === provider}
            onClick={() => connect(provider)}
          >
            <Trans>Connect {names[provider]}</Trans>
          </Button>
        );
      })}
    </div>
  );
}

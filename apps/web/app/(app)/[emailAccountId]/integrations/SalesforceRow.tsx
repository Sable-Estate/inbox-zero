"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { MoreVertical } from "lucide-react";
import { useState } from "react";
import type { GetSalesforceAuthUrlResponse } from "@/app/api/salesforce/auth-url/route";
import type { GetIntegrationsResponse } from "@/app/api/mcp/integrations/route";
import { DomainIcon } from "@/components/charts/DomainIcon";
import { toastError, toastSuccess } from "@/components/Toast";
import { MutedText } from "@/components/Typography";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TableCell, TableRow } from "@/components/ui/table";
import { useAccount } from "@/providers/EmailAccountProvider";
import { disconnectSalesforceAction } from "@/utils/actions/salesforce";
import { fetchWithAccount } from "@/utils/fetch";
import { redirectToSafeUrl } from "@/utils/redirect";

type Integration = GetIntegrationsResponse["integrations"][number];

export function SalesforceRow({
  integration,
  onConnectionChange,
}: {
  integration: Integration;
  onConnectionChange: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [busy, setBusy] = useState(false);
  const state = integration.direct?.state ?? "not_set_up";

  const connect = async (sandbox: boolean) => {
    setBusy(true);
    try {
      const response = await fetchWithAccount({
        url: `/api/salesforce/auth-url${sandbox ? "?sandbox=1" : ""}`,
        emailAccountId,
      });
      if (!response.ok) throw new Error("No sign-in address");
      const data: GetSalesforceAuthUrlResponse = await response.json();
      redirectToSafeUrl(data.url, { allowExternal: true });
    } catch {
      toastError({
        title: t`Error connecting to ${integration.displayName}`,
        description: t`Please try again or contact support if the issue persists.`,
      });
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!confirm(t`Are you sure you want to disconnect Salesforce?`)) return;
    setBusy(true);
    const result = await disconnectSalesforceAction();
    setBusy(false);
    if (result?.serverError) {
      toastError({
        title: t`Error disconnecting`,
        description: result.serverError,
      });
      return;
    }
    toastSuccess({ description: t`Disconnected successfully` });
    onConnectionChange();
  };

  return (
    <TableRow>
      <TableCell className="w-full">
        <div className="flex items-center gap-3">
          <DomainIcon domain={integration.url} size={32} />
          <span>{integration.displayName}</span>
        </div>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {state === "not_set_up" && (
          <MutedText>
            <Trans>Not set up yet</Trans>
          </MutedText>
        )}
        {state === "not_linked" && (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => connect(false)}
            >
              {busy ? t`Connecting...` : t`Connect`}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => connect(true)}
            >
              <Trans>Sandbox org</Trans>
            </Button>
          </div>
        )}
        {state === "linked" && (
          <span className="text-green-600 text-sm">
            <Trans>✓ Connected</Trans>
          </span>
        )}
        {state === "reconnect" && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => connect(integration.direct?.isSandbox ?? false)}
          >
            <Trans>Reconnect</Trans>
          </Button>
        )}
      </TableCell>
      <TableCell>
        {(state === "linked" || state === "reconnect") && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="iconSm"
                aria-label={t`Integration actions`}
              >
                <MoreVertical className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={disconnect}
                disabled={busy}
                className="text-red-600"
              >
                <Trans>Disconnect</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </TableCell>
    </TableRow>
  );
}

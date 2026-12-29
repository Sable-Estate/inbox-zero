"use client";

import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useState, type ComponentProps } from "react";
import { useAction } from "next-safe-action/hooks";
import { CopyInput } from "@/components/CopyInput";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item";
import { Switch } from "@/components/ui/switch";
import { env } from "@/env";
import { useApiKeys } from "@/hooks/useApiKeys";
import type { ApiKeyResponse } from "@/app/api/user/api-keys/route";
import {
  reduceMcpConnectionScopesAction,
  revokeMcpConnectionAction,
  updateMcpServerAccessAction,
} from "@/utils/actions/api-key";
import { getActionErrorMessage } from "@/utils/error";
import { MCP_GUIDE_URL, type MCP_SCOPES } from "@/utils/mcp/config";
import {
  getMcpPermissionLabel,
  type McpToolSwitches,
} from "@/utils/mcp/permission-label";

export function McpSection() {
  const { t } = useLingui();
  const { data, isLoading, error, mutate } = useApiKeys();
  const mcpEnabled = data?.mcpServerEnabled ?? false;
  const mcpAvailable = data?.mcpServerAvailable ?? false;
  const mcpConnections = data?.mcpConnections ?? [];

  const { execute: executeUpdateMcpServerAccess, isExecuting } = useAction(
    updateMcpServerAccessAction,
    {
      onSuccess: ({ data }) => {
        if (!data) return;

        toastSuccess({
          description: data.enabled
            ? t`MCP access enabled!`
            : t`MCP access disabled!`,
        });
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(error.error, {
            prefix: t`Failed to update MCP access`,
          }),
        });
      },
      onSettled: () => {
        mutate();
      },
    },
  );

  const handleToggleMcp = useCallback(
    (checked: boolean) => {
      if (!data) return;

      mutate(
        {
          ...data,
          mcpServerEnabled: checked,
          mcpConnections: checked ? data.mcpConnections : [],
        },
        false,
      );
      executeUpdateMcpServerAccess({ enabled: checked });
    },
    [data, executeUpdateMcpServerAccess, mutate],
  );

  if (!(data && (mcpAvailable || mcpEnabled))) return null;

  return (
    <>
      <McpAccessItem
        enabled={mcpEnabled}
        connections={mcpConnections}
        toolSwitches={data.mcpToolSwitches}
        isLoading={isLoading}
        isExecuting={isExecuting}
        error={error}
        mutate={mutate}
        onToggle={handleToggleMcp}
      />
      <ItemSeparator />
    </>
  );
}

function McpAccessItem({
  enabled,
  connections,
  toolSwitches,
  isLoading,
  isExecuting,
  error,
  mutate,
  onToggle,
}: {
  enabled: boolean;
  connections: ApiKeyResponse["mcpConnections"];
  toolSwitches: McpToolSwitches;
  isLoading: boolean;
  isExecuting: boolean;
  error: ComponentProps<typeof LoadingContent>["error"];
  mutate: () => void;
  onToggle: (checked: boolean) => void;
}) {
  const [connectOpen, setConnectOpen] = useState(false);
  const mcpUrl = `${env.NEXT_PUBLIC_BASE_URL}/mcp`;

  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle>MCP</ItemTitle>
      </ItemContent>
      <ItemActions>
        {connections.length > 0 && (
          <McpConnectionsDialog
            connections={connections}
            toolSwitches={toolSwitches}
            isLoading={isLoading}
            error={error}
            mutate={mutate}
          />
        )}
        {enabled && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setConnectOpen(true)}
          >
            <Trans>Connect</Trans>
          </Button>
        )}
        <Switch
          aria-label="MCP"
          checked={enabled}
          onCheckedChange={(checked) => {
            onToggle(checked);
            setConnectOpen(checked);
          }}
          disabled={isLoading || isExecuting}
        />
      </ItemActions>
      <Dialog open={connectOpen} onOpenChange={setConnectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <Trans>Connect MCP</Trans>
            </DialogTitle>
            <DialogDescription>
              <Trans>
                Add this URL in ChatGPT, Claude, or Cursor. You'll be asked to
                allow access.
              </Trans>
            </DialogDescription>
          </DialogHeader>
          <CopyInput value={mcpUrl} />
          <a
            href={MCP_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-muted-foreground underline underline-offset-4"
          >
            <Trans>Full setup guide</Trans>
          </a>
        </DialogContent>
      </Dialog>
    </Item>
  );
}

function McpConnectionsDialog({
  connections,
  toolSwitches,
  isLoading,
  error,
  mutate,
}: {
  connections: ApiKeyResponse["mcpConnections"];
  toolSwitches: McpToolSwitches;
  isLoading: boolean;
  error: ComponentProps<typeof LoadingContent>["error"];
  mutate: () => void;
}) {
  const { t } = useLingui();
  const { execute: executeReduce, isExecuting: isReducing } = useAction(
    reduceMcpConnectionScopesAction,
    {
      onSuccess: () => toastSuccess({ description: t`Permissions updated` }),
      onError: (error) =>
        toastError({ description: getActionErrorMessage(error.error) }),
      onSettled: () => mutate(),
    },
  );
  const { execute: executeRevoke, isExecuting: isRevoking } = useAction(
    revokeMcpConnectionAction,
    {
      onSuccess: () => {
        toastSuccess({ description: t`Disconnected` });
      },
      onError: (error) => {
        toastError({
          description: getActionErrorMessage(error.error, {
            prefix: t`Failed to disconnect`,
          }),
        });
      },
      onSettled: () => {
        mutate();
      },
    },
  );
  const isExecuting = isReducing || isRevoking;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Trans>MCP apps ({connections.length})</Trans>
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>MCP apps</Trans>
          </DialogTitle>
        </DialogHeader>
        <DialogDescription>
          <Trans>
            Remove optional access below, or disconnect to remove all access. To
            add permissions, reconnect from the application and approve the new
            access.
          </Trans>
        </DialogDescription>
        <LoadingContent loading={isLoading} error={error}>
          <ul className="space-y-3">
            {connections.map((connection) => (
              <li
                key={connection.clientId}
                className="space-y-3 rounded-lg border p-3"
              >
                <div className="flex items-center justify-between gap-3">
                  <span className="truncate text-sm font-medium">
                    {connection.name}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isExecuting}
                    aria-label={t`Disconnect ${connection.name}`}
                    onClick={() =>
                      executeRevoke({ clientId: connection.clientId })
                    }
                  >
                    <Trans>Disconnect</Trans>
                  </Button>
                </div>
                <McpPermissionControls
                  connection={connection}
                  toolSwitches={toolSwitches}
                  disabled={isExecuting}
                  onReduce={(scopes) =>
                    executeReduce({ clientId: connection.clientId, scopes })
                  }
                />
              </li>
            ))}
          </ul>
        </LoadingContent>
      </DialogContent>
    </Dialog>
  );
}

function McpPermissionControls({
  connection,
  toolSwitches,
  disabled,
  onReduce,
}: {
  connection: ApiKeyResponse["mcpConnections"][number];
  toolSwitches: McpToolSwitches;
  disabled: boolean;
  onReduce: (scopes: (typeof MCP_SCOPES)[number][]) => void;
}) {
  const { i18n, t } = useLingui();
  const permissions = [
    {
      scope: "mcp:read",
      label: getMcpPermissionLabel("mcp:read", toolSwitches),
    },
    {
      scope: "mcp:write",
      label: getMcpPermissionLabel("mcp:write", toolSwitches),
    },
    { scope: "mcp:send", label: msg`Send email` },
    { scope: "offline_access", label: msg`Offline access` },
  ] as const;
  const granted = permissions
    .map(({ scope }) => scope)
    .filter((scope) => connection.scopes.includes(scope));
  return (
    <div className="space-y-2">
      {permissions.map(({ scope, label }) => {
        const labelText = i18n._(label);
        return (
          <div
            key={scope}
            className="flex items-center justify-between gap-3 text-sm"
          >
            <span>{labelText}</span>
            <Switch
              aria-label={t`${labelText} for ${connection.name}`}
              checked={granted.includes(scope)}
              disabled={
                disabled ||
                scope === "mcp:read" ||
                !granted.includes(scope) ||
                granted.length === 1
              }
              onCheckedChange={() =>
                onReduce(granted.filter((current) => current !== scope))
              }
            />
          </div>
        );
      })}
    </div>
  );
}

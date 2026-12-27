import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { MCP_INTEGRATIONS } from "@/utils/mcp/integrations";
import { fromDbAuthType } from "@/utils/mcp/resolve-integration";
import { getIntegrationProvider } from "@/utils/mcp/providers/registry";
import { isSalesforceConfigured } from "@/utils/crm/salesforce/api";
import { getLinkStatus } from "@/utils/crm/salesforce/link";
import prisma from "@/utils/prisma";

const SALESFORCE_ROW = "salesforce-direct";

export type GetIntegrationsResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount("mcp/integrations", async (request) => {
  const { emailAccountId, userId } = request.auth;
  return NextResponse.json(await getData(emailAccountId, userId));
});

async function getData(emailAccountId: string, userId: string) {
  const [connections, customIntegrations] = await Promise.all([
    prisma.mcpConnection.findMany({
      where: { emailAccountId },
      select: {
        id: true,
        name: true,
        isActive: true,
        integration: { select: { id: true, name: true } },
        tools: {
          where: { isWrite: false },
          select: { id: true, name: true, description: true, isEnabled: true },
        },
      },
    }),
    prisma.mcpIntegration.findMany({
      where: { emailAccountId },
      select: {
        name: true,
        displayName: true,
        serverUrl: true,
        authType: true,
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const findConnection = (name: string) =>
    connections.find((connection) => connection.integration.name === name);

  const builtIn = Object.values(MCP_INTEGRATIONS)
    .filter(
      (integration) =>
        (!integration.legacy || findConnection(integration.name)) &&
        (!integration.provider ||
          getIntegrationProvider(integration.provider.id).isConfigured()),
    )
    .map((integration) => ({
      name: integration.name,
      displayName: integration.displayName,
      shortName: integration.shortName,
      description: integration.description,
      url: integration.url,
      comingSoon: integration.comingSoon,
      authType: integration.authType,
      isCustom: false,
      direct: undefined,
      connection: findConnection(integration.name),
    }));

  const salesforce = {
    name: SALESFORCE_ROW,
    displayName: "Salesforce",
    shortName: undefined,
    description: undefined,
    url: "salesforce.com",
    comingSoon: undefined,
    authType: "oauth" as const,
    isCustom: false,
    direct: {
      app: "salesforce" as const,
      ...(isSalesforceConfigured()
        ? await getLinkStatus(userId)
        : { state: "not_set_up" as const, isSandbox: false }),
    },
    connection: undefined,
  };

  const custom = customIntegrations.map((integration) => {
    const host = getHostname(integration.serverUrl);

    return {
      name: integration.name,
      displayName: integration.displayName || integration.name,
      shortName: undefined,
      description: host,
      url: host,
      comingSoon: undefined,
      authType: integration.authType
        ? fromDbAuthType(integration.authType)
        : ("oauth" as const),
      isCustom: true,
      direct: undefined,
      connection: findConnection(integration.name),
    };
  });

  return { integrations: [salesforce, ...builtIn, ...custom] };
}

function getHostname(serverUrl: string | null) {
  if (!serverUrl) return "";
  try {
    return new URL(serverUrl).hostname;
  } catch {
    return serverUrl;
  }
}

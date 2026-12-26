import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import prisma from "@/utils/prisma";
import {
  getMcpResourceUrl,
  getMcpScopes,
  isMcpServerAvailable,
} from "@/utils/mcp/config";
import { applyNativeMcpClientRegistration } from "@/utils/mcp/oauth-registration";
import { BRAND_NAME } from "@/utils/branding";

export function mcpOAuthPlugins() {
  if (!isMcpServerAvailable()) return [];
  const scopes = getMcpScopes();

  return [
    jwt({ disableSettingJwtHeader: true }),
    mcpNativeClientInteropPlugin(),
    oauthProvider({
      loginPage: "/mcp/login",
      consentPage: "/mcp/consent",
      scopes,
      resources: [
        {
          identifier: getMcpResourceUrl(),
          name: `${BRAND_NAME} MCP`,
          allowedScopes: scopes,
        },
      ],
      clientRegistrationDefaultResources: [getMcpResourceUrl()],
      clientRegistrationAllowedResources: [getMcpResourceUrl()],
      grantTypes: ["authorization_code", "refresh_token"],
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: ["mcp:read", "offline_access"],
      clientRegistrationAllowedScopes: scopes,
      customAccessTokenClaims: async ({ user, resources }) => {
        if (
          !user ||
          resources?.length !== 1 ||
          resources[0] !== getMcpResourceUrl()
        ) {
          throw new APIError("BAD_REQUEST", { error: "invalid_target" });
        }
        const access = await prisma.user.findUnique({
          where: { id: user.id },
          select: { mcpServerEnabled: true, mcpTokenVersion: true },
        });
        if (!access?.mcpServerEnabled) {
          throw new APIError("FORBIDDEN", { error: "access_denied" });
        }
        return { mcp_token_version: access.mcpTokenVersion };
      },
    }),
  ];
}

function mcpNativeClientInteropPlugin() {
  return {
    id: "mcp-native-client-interop",
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => ctx.path === "/oauth2/register",
          handler: createAuthMiddleware(async (ctx) => {
            applyNativeMcpClientRegistration(ctx.body);
          }),
        },
        {
          // Better Auth issues an opaque token when no resource is requested,
          // and /mcp only accepts JWTs, so clients that skip RFC 8707's
          // `resource` parameter would be authorized but then rejected.
          matcher: (ctx: { path?: string }) => ctx.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            applyDefaultMcpResource(ctx.body);
          }),
        },
      ],
    },
  };
}

function applyDefaultMcpResource(
  body: { resource?: unknown } | null | undefined,
) {
  if (!body || body.resource) return;
  body.resource = getMcpResourceUrl();
}

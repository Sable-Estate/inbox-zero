import { env } from "@/env";

/** Null until MICROSOFT_ADDIN_CLIENT_ID is set; the add-in addresses answer 404 then. */
export function getOutlookAddInConfig() {
  const clientId = env.MICROSOFT_ADDIN_CLIENT_ID;
  if (!clientId) return null;
  return { clientId, origin: new URL(env.NEXT_PUBLIC_BASE_URL).origin };
}

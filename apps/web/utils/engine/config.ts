import { env } from "@/env";

export type EngineConfig = {
  url: string;
  serviceKey: string;
  claimKey: string;
};

export class EngineOffError extends Error {
  constructor() {
    super("engine off");
    this.name = "EngineOffError";
  }
}

// The link is on only when all three settings are present.
export function getEngineConfig(): EngineConfig | null {
  const { ENGINE_URL, ENGINE_SERVICE_KEY, ENGINE_CLAIM_KEY } = env;
  if (!ENGINE_URL || !ENGINE_SERVICE_KEY || !ENGINE_CLAIM_KEY) return null;
  return {
    url: ENGINE_URL.replace(/\/+$/, ""),
    serviceKey: ENGINE_SERVICE_KEY,
    claimKey: ENGINE_CLAIM_KEY,
  };
}

export function requireEngineConfig(): EngineConfig {
  const config = getEngineConfig();
  if (!config) throw new EngineOffError();
  return config;
}

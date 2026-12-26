import type { Logger } from "@/utils/logger";

export async function runWorkflowPass(_input: {
  now?: Date;
  logger: Logger;
  budgetMs?: number;
}): Promise<{
  people: number;
  started: number;
  advanced: number;
  failed: number;
}> {
  return { people: 0, started: 0, advanced: 0, failed: 0 };
}

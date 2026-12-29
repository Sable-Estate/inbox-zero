import type { Server } from "node:http";

export function startDemo(
  port?: number,
): Promise<{ server: Server; origin: string }>;

export const VIEWER_CSP: string;
export const FRAME_SANDBOX: string;

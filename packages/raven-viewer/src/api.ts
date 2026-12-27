import { type Host, HostError, type ToolResult } from "./host";

export class ToolError extends Error {}

/** The server answered and said no; nothing else counts as a clear refusal. */
export class ToolRefused extends ToolError {}

/** Reads the data a tool answered with; the text part is the fallback. */
export function readToolData<T>(result: ToolResult): T {
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (result.isError) throw new ToolRefused(text || "The request was refused");
  if (result.structuredContent) return result.structuredContent as T;
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ToolError("The answer could not be read");
    }
  }
  throw new ToolError("The answer was empty");
}

export async function callData<T>(
  host: Host,
  name: string,
  args: Record<string, unknown>,
  options?: { timeoutMs?: number },
) {
  return readToolData<T>(await host.callTool(name, args, options));
}

export function describeError(error: unknown) {
  if (error instanceof HostError && error.kind === "closed") return "closed";
  return error instanceof Error ? error.message : "failed";
}

export function isUncertain(error: unknown) {
  return error instanceof HostError && error.kind !== "rpc";
}

export function newMutationId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto)
    return crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) =>
    c === "x" ? hex() : ((Math.random() * 4) | 8).toString(16),
  );
}

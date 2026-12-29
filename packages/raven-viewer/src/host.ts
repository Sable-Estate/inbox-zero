import { webAddress } from "./links";

// The viewer talks to its host (an AI app) with the MCP Apps wire format:
// JSON-RPC 2.0 over postMessage to the parent window. Every host function
// beyond tool calls is optional; a missing one never breaks the viewer.

export type DisplayMode = "inline" | "fullscreen" | "pip";

export type HostContext = {
  theme?: "light" | "dark";
  displayMode?: DisplayMode;
  availableDisplayModes?: DisplayMode[];
  locale?: string;
  timeZone?: string;
  platform?: "web" | "desktop" | "mobile";
  safeAreaInsets?: { top: number; right: number; bottom: number; left: number };
  styles?: { variables?: Record<string, string | undefined> };
  toolInfo?: { tool?: { name?: string } };
  [key: string]: unknown;
};

export type ToolResult = {
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type ToolInput = { arguments?: Record<string, unknown> };

type Failure = "timeout" | "rpc" | "closed";

export class HostError extends Error {
  readonly kind: Failure;
  constructor(kind: Failure, message: string) {
    super(message);
    this.kind = kind;
  }
}

export type Host = {
  /** False when the page runs outside an AI app: no tools can be called. */
  readonly connected: boolean;
  context(): HostContext;
  onContext(listener: (context: HostContext) => void): () => void;
  /** Called with the result that started this view, and again with later ones. */
  onToolResult(
    listener: (result: ToolResult, input: ToolInput | undefined) => void,
  ): () => void;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ): Promise<ToolResult>;
  openLink(url: string): Promise<boolean>;
  requestDisplayMode(mode: DisplayMode): Promise<DisplayMode | null>;
  updateModelContext(text: string): Promise<void>;
  sendSize(width: number, height: number): void;
};

export const PROTOCOL_VERSION = "2026-01-26";
const CALL_TIMEOUT_MS = 30_000;
const INIT_TIMEOUT_MS = 4000;
// Optional host functions may not exist; the viewer never waits long for them.
const OPTIONAL_TIMEOUT_MS = 5000;

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function standaloneHost(): Host {
  return {
    connected: false,
    context: () => ({}),
    onContext: () => () => undefined,
    onToolResult: () => () => undefined,
    callTool: () =>
      Promise.reject(new HostError("closed", "Not shown inside an AI app")),
    openLink: async (url) => {
      const address = webAddress(url);
      if (!address) return false;
      try {
        window.open(address, "_blank", "noopener,noreferrer");
        return true;
      } catch {
        return false;
      }
    },
    requestDisplayMode: async () => null,
    updateModelContext: async () => undefined,
    sendSize: () => undefined,
  };
}

export async function connectHost(
  win: Window = window,
  options: { initTimeoutMs?: number; optionalTimeoutMs?: number } = {},
): Promise<Host> {
  const parent = win.parent;
  if (!parent || parent === win) return standaloneHost();

  let nextId = 1;
  const pending = new Map<number, Pending>();
  const contextListeners = new Set<(context: HostContext) => void>();
  const resultListeners = new Set<
    (result: ToolResult, input: ToolInput | undefined) => void
  >();
  const optionalMs = options.optionalTimeoutMs ?? OPTIONAL_TIMEOUT_MS;
  let context: HostContext = {};
  let lastInput: ToolInput | undefined;
  let lastResult: ToolResult | undefined;

  const post = (message: Record<string, unknown>) =>
    parent.postMessage({ jsonrpc: "2.0", ...message }, "*");

  const request = <T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = CALL_TIMEOUT_MS,
  ) =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new HostError("timeout", `${method} did not answer in time`));
      }, timeoutMs);
      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      post({ id, method, params });
    });

  const notify = (method: string, params: Record<string, unknown> = {}) =>
    post({ method, params });

  const setContext = (patch: HostContext) => {
    context = { ...context, ...patch };
    for (const listener of contextListeners) listener(context);
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== parent) return;
    const message = event.data as
      | {
          jsonrpc?: string;
          id?: number | string;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        }
      | undefined;
    if (message?.jsonrpc !== "2.0") return;

    if (message.method === undefined && message.id !== undefined) {
      const entry = pending.get(Number(message.id));
      if (!entry) return;
      pending.delete(Number(message.id));
      clearTimeout(entry.timer);
      if (message.error)
        entry.reject(new HostError("rpc", message.error.message ?? "Failed"));
      else entry.resolve(message.result);
      return;
    }

    switch (message.method) {
      case "ui/notifications/tool-input":
        lastInput = message.params as ToolInput;
        return;
      case "ui/notifications/tool-result":
        lastResult = message.params as ToolResult;
        for (const listener of resultListeners) listener(lastResult, lastInput);
        return;
      case "ui/notifications/host-context-changed":
        setContext((message.params ?? {}) as HostContext);
        return;
    }
    if (message.id !== undefined) {
      // A request from the host: teardown and ping are answered, others refused.
      if (
        message.method === "ui/resource-teardown" ||
        message.method === "ping"
      )
        post({ id: message.id, result: {} });
      else
        post({
          id: message.id,
          error: { code: -32_601, message: "Method not found" },
        });
    }
  };
  win.addEventListener("message", onMessage);

  let init: { hostContext?: HostContext };
  try {
    init = await request<{ hostContext?: HostContext }>(
      "ui/initialize",
      {
        appInfo: { name: "raven-viewer", version: "0.1.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
        protocolVersion: PROTOCOL_VERSION,
      },
      options.initTimeoutMs ?? INIT_TIMEOUT_MS,
    );
  } catch {
    win.removeEventListener("message", onMessage);
    return standaloneHost();
  }
  context = init.hostContext ?? {};
  notify("ui/notifications/initialized");

  return {
    connected: true,
    context: () => context,
    onContext(listener) {
      contextListeners.add(listener);
      return () => contextListeners.delete(listener);
    },
    onToolResult(listener) {
      resultListeners.add(listener);
      if (lastResult) listener(lastResult, lastInput);
      return () => resultListeners.delete(listener);
    },
    callTool: (name, args, callOptions) =>
      request<ToolResult>(
        "tools/call",
        { name, arguments: args },
        callOptions?.timeoutMs,
      ),
    async openLink(url) {
      try {
        const answer = await request<{ isError?: boolean }>(
          "ui/open-link",
          { url },
          optionalMs,
        );
        return !answer?.isError;
      } catch {
        return false;
      }
    },
    async requestDisplayMode(mode) {
      try {
        const answer = await request<{ mode?: DisplayMode }>(
          "ui/request-display-mode",
          { mode },
          optionalMs,
        );
        if (answer?.mode) setContext({ displayMode: answer.mode });
        return answer?.mode ?? null;
      } catch {
        return null;
      }
    },
    async updateModelContext(text) {
      try {
        await request(
          "ui/update-model-context",
          { content: [{ type: "text", text }] },
          optionalMs,
        );
      } catch {
        // The host may not take context; the viewer works without it.
      }
    },
    sendSize: (width, height) =>
      notify("ui/notifications/size-changed", { width, height }),
  };
}

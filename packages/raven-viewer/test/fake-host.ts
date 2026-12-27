import {
  HostError,
  type DisplayMode,
  type Host,
  type HostContext,
  type ToolResult,
} from "../src/host";

export type Handler = (args: Record<string, unknown>, call: number) => unknown;

export type FakeHost = Host & {
  calls: { name: string; args: Record<string, unknown> }[];
  links: string[];
  contexts: string[];
  sizes: { width: number; height: number }[];
  modes: DisplayMode[];
  setContext: (patch: HostContext) => void;
  emitResult: (result: ToolResult) => void;
  count: (name: string) => number;
};

export function ok(data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/** A host that answers tool calls from a table; a handler may throw to fail a call. */
export function fakeHost(
  tools: Record<string, Handler>,
  initial: HostContext = {},
): FakeHost {
  let context: HostContext = {
    theme: "light",
    displayMode: "inline",
    availableDisplayModes: ["inline", "fullscreen"],
    locale: "en",
    ...initial,
  };
  const contextListeners = new Set<(context: HostContext) => void>();
  const resultListeners = new Set<
    (result: ToolResult, input: undefined) => void
  >();
  const counts = new Map<string, number>();
  const host: FakeHost = {
    connected: true,
    calls: [],
    links: [],
    contexts: [],
    sizes: [],
    modes: [],
    context: () => context,
    onContext(listener) {
      contextListeners.add(listener);
      return () => contextListeners.delete(listener);
    },
    onToolResult(listener) {
      resultListeners.add(listener);
      return () => resultListeners.delete(listener);
    },
    async callTool(name, args) {
      host.calls.push({ name, args });
      const call = (counts.get(name) ?? 0) + 1;
      counts.set(name, call);
      const handler = tools[name];
      if (!handler) throw new HostError("rpc", `No tool ${name}`);
      const answer = handler(args, call);
      // As a real server: a refusal is an isError result, a lost channel is a HostError.
      if (answer instanceof HostError) throw answer;
      if (answer instanceof Error)
        return {
          isError: true,
          content: [{ type: "text", text: answer.message }],
        };
      return answer as ToolResult;
    },
    async openLink(url) {
      host.links.push(url);
      return true;
    },
    async requestDisplayMode(mode) {
      host.modes.push(mode);
      if (!context.availableDisplayModes?.includes(mode)) return null;
      host.setContext({ displayMode: mode });
      return mode;
    },
    async updateModelContext(text) {
      host.contexts.push(text);
    },
    sendSize: (width, height) => host.sizes.push({ width, height }),
    setContext(patch) {
      context = { ...context, ...patch };
      for (const listener of contextListeners) listener(context);
    },
    emitResult(result) {
      for (const listener of resultListeners) listener(result, undefined);
    },
    count: (name) => counts.get(name) ?? 0,
  };
  return host;
}

export const permissions = {
  read: true,
  write: true,
  send: true,
  settingsUrl: "https://raven.test/settings",
};

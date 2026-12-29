import { describe, expect, it, vi } from "vitest";
import { connectHost, HostError } from "./host";

type Listener = (event: { source: unknown; data: unknown }) => void;

/** A window whose parent is a scripted host that speaks the MCP Apps wire format. */
function windows(
  options: {
    answerInit?: boolean;
    onRequest?: (
      message: Record<string, unknown>,
      reply: (result: unknown) => void,
    ) => void;
  } = {},
) {
  const listeners = new Set<Listener>();
  const sent: Record<string, unknown>[] = [];
  const parent = {
    postMessage(message: Record<string, unknown>) {
      sent.push(message);
      if (message.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => {
          for (const listener of listeners)
            listener({
              source: parent,
              data: { jsonrpc: "2.0", id: message.id, result },
            });
        });
      if (message.method === "ui/initialize") {
        if (options.answerInit !== false)
          reply({
            protocolVersion: "2026-01-26",
            hostInfo: { name: "test", version: "1" },
            hostCapabilities: {},
            hostContext: {
              theme: "dark",
              displayMode: "inline",
              availableDisplayModes: ["inline", "fullscreen"],
            },
          });
        return;
      }
      options.onRequest?.(message, reply);
    },
  };
  const win = {
    parent,
    addEventListener: (_: string, listener: Listener) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) =>
      listeners.delete(listener),
  };
  const fromHost = (data: unknown) => {
    for (const listener of listeners) listener({ source: parent, data });
  };
  return { win: win as unknown as Window, sent, fromHost };
}

describe("host bridge", () => {
  it("opens with ui/initialize and then tells the host it is ready", async () => {
    const { win, sent } = windows();
    const host = await connectHost(win);
    expect(host.connected).toBe(true);
    expect(host.context().theme).toBe("dark");
    expect(sent[0]).toMatchObject({
      method: "ui/initialize",
      params: { protocolVersion: "2026-01-26" },
    });
    expect(sent.some((m) => m.method === "ui/notifications/initialized")).toBe(
      true,
    );
  });

  it("hands over the tool result, also to a listener that comes late", async () => {
    const { win, fromHost } = windows();
    const host = await connectHost(win);
    fromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: { query: "x" } },
    });
    fromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { place: "files" } },
    });
    const seen = vi.fn();
    host.onToolResult(seen);
    expect(seen).toHaveBeenCalledWith(
      { structuredContent: { place: "files" } },
      { arguments: { query: "x" } },
    );
  });

  it("calls tools and answers", async () => {
    const { win } = windows({
      onRequest: (message, reply) => {
        if (message.method === "tools/call")
          reply({ structuredContent: { ok: true } });
      },
    });
    const host = await connectHost(win);
    expect(await host.callTool("viewer_today", {})).toEqual({
      structuredContent: { ok: true },
    });
  });

  it("fails a call that gets no answer, with a timeout error", async () => {
    const { win } = windows();
    const host = await connectHost(win);
    await expect(
      host.callTool("viewer_today", {}, { timeoutMs: 20 }),
    ).rejects.toMatchObject({
      kind: "timeout",
    });
  });

  it("does not break when optional host functions are missing", async () => {
    const { win } = windows({
      // The host answers nothing to optional requests.
      onRequest: () => undefined,
    });
    const host = await connectHost(win, { optionalTimeoutMs: 20 });
    await expect(host.updateModelContext("x")).resolves.toBeUndefined();
    await expect(host.openLink("https://a.test")).resolves.toBe(false);
    await expect(host.requestDisplayMode("fullscreen")).resolves.toBeNull();
    expect(() => host.sendSize(1, 1)).not.toThrow();
  });

  it("becomes a plain page when no host answers", async () => {
    const { win } = windows({ answerInit: false });
    const host = await connectHost(win, { initTimeoutMs: 20 });
    expect(host.connected).toBe(false);
    await expect(host.callTool("x", {})).rejects.toBeInstanceOf(HostError);
  });

  it("reports the display mode the host really set", async () => {
    const { win } = windows({
      onRequest: (message, reply) => {
        if (message.method === "ui/request-display-mode")
          reply({ mode: "inline" });
      },
    });
    const host = await connectHost(win);
    expect(await host.requestDisplayMode("fullscreen")).toBe("inline");
  });
});

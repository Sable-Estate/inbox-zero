// A host that plays an AI app: it speaks the MCP Apps wire format to the
// viewer in an iframe and answers tool calls from made-up data.
import { createMock } from "./mock.js";

export function startHost(iframe, options) {
  const {
    mode = "inline",
    theme = "light",
    place = "today",
    launch = {},
    canFullscreen = true,
    dropConfirmedSends = 0,
    canSend = true,
    safeArea = { top: 0, right: 0, bottom: 0, left: 0 },
  } = options;
  const mock = createMock({ dropConfirmedSends, canSend });
  const log = {
    links: [],
    contexts: [],
    sizes: [],
    modes: [],
    messages: [],
    mock,
  };
  let context = {
    theme,
    displayMode: mode,
    availableDisplayModes: canFullscreen
      ? ["inline", "fullscreen"]
      : ["inline"],
    locale: options.locale ?? "en-US",
    timeZone: "UTC",
    platform: "mobile",
    safeAreaInsets: safeArea,
    styles: { variables: {} },
  };
  const send = (message) =>
    iframe.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
  const reply = (id, result) => send({ id, result });
  const apply = () => {
    iframe.dataset.mode = context.displayMode;
    if (context.displayMode === "fullscreen") iframe.style.height = "100%";
  };
  apply();

  window.addEventListener("message", (event) => {
    if (event.source !== iframe.contentWindow) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    log.messages.push(message.method ?? "reply");
    switch (message.method) {
      case "ui/initialize":
        reply(message.id, {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "demo-host", version: "1" },
          hostCapabilities: {
            openLinks: {},
            serverTools: {},
            updateModelContext: { text: {} },
          },
          hostContext: context,
        });
        return;
      case "ui/notifications/initialized":
        setTimeout(() => {
          send({
            method: "ui/notifications/tool-input",
            params: { arguments: {} },
          });
          send({
            method: "ui/notifications/tool-result",
            params: mock.launch(place, launch),
          });
        }, 30);
        return;
      case "tools/call": {
        const answer = mock.call(message.params.name, message.params.arguments);
        if (answer === "__lost__") return; // this answer never arrives
        setTimeout(() => reply(message.id, answer), 15);
        return;
      }
      case "ui/request-display-mode": {
        const wanted = message.params.mode;
        const mode = context.availableDisplayModes.includes(wanted)
          ? wanted
          : context.displayMode;
        log.modes.push(mode);
        context = { ...context, displayMode: mode };
        apply();
        reply(message.id, { mode });
        send({
          method: "ui/notifications/host-context-changed",
          params: { displayMode: mode },
        });
        return;
      }
      case "ui/open-link":
        log.links.push(message.params.url);
        reply(message.id, {});
        return;
      case "ui/update-model-context":
        log.contexts.push(message.params.content?.[0]?.text ?? "");
        reply(message.id, {});
        return;
      case "ui/notifications/size-changed":
        log.sizes.push(message.params);
        if (context.displayMode === "inline")
          iframe.style.height = `${message.params.height}px`;
        return;
      default:
    }
  });

  return {
    log,
    setTheme(next) {
      context = { ...context, theme: next };
      send({
        method: "ui/notifications/host-context-changed",
        params: { theme: next },
      });
    },
  };
}

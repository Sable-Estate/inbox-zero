import { type ReactNode, useState } from "react";
import { translator } from "../src/i18n";
import { emptyNav, type Viewer, ViewerProvider } from "../src/state";
import { createUndo } from "../src/undo";
import type { FakeHost } from "./fake-host";
import { permissions } from "./fake-host";

/** A wrapper that gives a component the viewer it runs in, on a fake host. */
function buildViewer(host: FakeHost, overrides: Partial<Viewer>): Viewer {
  return {
    host,
    t: translator("en"),
    locale: "en",
    timeZone: undefined,
    mode: "fullscreen",
    canFullscreen: true,
    permissions,
    appUrl: "https://raven.test",
    nav: emptyNav("emails"),
    go: () => undefined,
    openFull: async () => undefined,
    ravenUrl: (accountId, path) =>
      `https://raven.test${accountId ? `/${accountId}` : ""}${path}`,
    openLink: (url) => {
      host.links.push(url);
    },
    learn: () => undefined,
    tellModel: (line) => {
      host.contexts.push(line);
    },
    undo: createUndo(),
    ...overrides,
  };
}

export function viewerFor(host: FakeHost, overrides: Partial<Viewer> = {}) {
  const viewer = buildViewer(host, overrides);
  return function Wrapper({ children }: { children: ReactNode }) {
    return <ViewerProvider value={viewer}>{children}</ViewerProvider>;
  };
}

/** Like viewerFor, but a move inside the viewer (go) changes what the views see. */
export function viewerWithNav(
  host: FakeHost,
  place: Parameters<typeof emptyNav>[0],
  overrides: Partial<Viewer> = {},
) {
  return function Wrapper({ children }: { children: ReactNode }) {
    const [nav, setNav] = useState(overrides.nav ?? emptyNav(place));
    const viewer = buildViewer(host, {
      ...overrides,
      nav,
      go: (patch) => setNav((current) => ({ ...current, ...patch })),
    });
    return <ViewerProvider value={viewer}>{children}</ViewerProvider>;
  };
}

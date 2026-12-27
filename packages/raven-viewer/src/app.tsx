import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewerLaunch } from "./contract";
import type { DisplayMode, Host, HostContext } from "./host";
import { translator } from "./i18n";
import { launchFrom } from "./launch";
import { webAddress } from "./links";
import { SearchResults } from "./search";
import {
  emptyNav,
  type Nav,
  type Permissions,
  useUndoState,
  useViewer,
  type Viewer,
  ViewerProvider,
} from "./state";
import { createUndo } from "./undo";
import { Button, Icon, Notice, Skeleton } from "./ui";
import { viewOf, views } from "./views/registry";

const NO_RIGHTS: Permissions = {
  read: true,
  write: false,
  send: false,
  settingsUrl: "",
};
const LAUNCH_WAIT_MS = 1200;

export function App({ host }: { host: Host }) {
  const [context, setContext] = useState<HostContext>(host.context());
  const [nav, setNav] = useState<Nav | null>(null);
  const [permissions, setPermissions] = useState<Permissions>(NO_RIGHTS);
  const [appUrl, setAppUrl] = useState<string>("");
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  // A host that cannot open a link gets the address as text to copy.
  const [noLink, setNoLink] = useState<string | null>(null);
  const undo = useMemo(() => createUndo(), []);
  const told = useRef("");

  // What the view may do and where Raven Elite lives come from the first
  // answer that names them; later answers cannot change either.
  const learned = useRef({ permissions: false, appUrl: false });
  const learn = useCallback(
    (page: { permissions?: Permissions; appUrl?: string }) => {
      if (page.permissions && !learned.current.permissions) {
        learned.current.permissions = true;
        setPermissions(page.permissions);
      }
      const address = webAddress(page.appUrl);
      if (address && !learned.current.appUrl) {
        learned.current.appUrl = true;
        setAppUrl(address);
      }
    },
    [],
  );

  useEffect(() => host.onContext(setContext), [host]);

  useEffect(
    () =>
      host.onToolResult((result, input) => {
        const data = result.structuredContent as
          | Partial<ViewerLaunch>
          | undefined;
        learn({
          permissions: data?.permissions as Permissions | undefined,
          appUrl: data?.appUrl,
        });
        setNav(launchFrom(result, input, host.context().toolInfo?.tool?.name));
      }),
    [host, learn],
  );

  useEffect(() => {
    // A host that sends no result still gets a working viewer.
    const timer = setTimeout(
      () => setNav((current) => current ?? emptyNav("today")),
      LAUNCH_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, []);

  useAppearance(context);

  const mode: DisplayMode = context.displayMode ?? "inline";
  const full =
    mode === "fullscreen" || (!host.connected && !context.displayMode);
  const canFullscreen =
    !fullscreenFailed &&
    (context.availableDisplayModes
      ? context.availableDisplayModes.includes("fullscreen")
      : host.connected);

  const go = useCallback(
    (patch: Partial<Nav>) =>
      setNav((current) => {
        const base = current ?? emptyNav("today");
        // A new place starts without the old place's open item, search or folder.
        if (patch.place && patch.place !== base.place)
          return { ...emptyNav(patch.place), ...patch };
        return { ...base, ...patch };
      }),
    [],
  );

  const openFull = useCallback(
    async (patch?: Partial<Nav>) => {
      const got = await host.requestDisplayMode("fullscreen");
      if (got !== "fullscreen") {
        setFullscreenFailed(true);
        return;
      }
      if (patch) go(patch);
    },
    [host, go],
  );

  const t = useMemo(() => translator(context.locale), [context.locale]);
  const base = appUrl.replace(/\/$/, "");
  const viewer: Viewer = {
    host,
    t,
    locale: context.locale ?? "en",
    timeZone: context.timeZone,
    mode,
    canFullscreen,
    permissions,
    appUrl: base,
    nav: nav ?? emptyNav("today"),
    go,
    openFull,
    ravenUrl: (accountId, path) =>
      `${base || permissions.settingsUrl.replace(/\/settings$/, "")}${
        accountId ? `/${accountId}` : ""
      }${path}`,
    openLink: (url) => {
      const address = webAddress(url);
      if (!address) return;
      host.openLink(address).then((opened) => {
        if (!opened) setNoLink(address);
      });
    },
    learn,
    tellModel: (line) => {
      if (told.current === line) return;
      told.current = line;
      host.updateModelContext(line);
    },
    undo,
  };

  useAutoSize(host, !full);

  if (!nav)
    return (
      <div className="shell-loading">
        <Skeleton rows={3} />
      </div>
    );

  const InlineView = viewOf(nav.place).Inline;
  return (
    <ViewerProvider value={viewer}>
      {!host.connected && !context.displayMode ? (
        <Notice>{t("notInApp")}</Notice>
      ) : null}
      {full ? <FullShell /> : <InlineView />}
      {noLink ? (
        <Notice
          action={
            <Button kind="quiet" onClick={() => setNoLink(null)}>
              {t("clear")}
            </Button>
          }
        >
          {t("linkNotOpened")} <span className="selectable">{noLink}</span>
        </Notice>
      ) : null}
      <UndoBar />
    </ViewerProvider>
  );
}

function FullShell() {
  const viewer = useViewer();
  const { t, nav } = viewer;
  const [text, setText] = useState(nav.query);
  const view = viewOf(nav.place);
  const Full = view.Full;

  // The box follows searches that something else started.
  useEffect(() => setText(nav.query), [nav.query]);

  // With nothing open, the model is told which place is on screen; a place
  // that opens an item says that itself.
  useEffect(() => {
    if (!nav.itemId)
      viewer.tellModel(
        `The person is looking at ${nav.place} in the Raven Elite viewer.`,
      );
  }, [nav.place, nav.itemId, viewer]);

  return (
    <div className="shell">
      <header className="shell-top">
        <form
          className="search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            viewer.go({ query: text.trim(), itemId: null });
          }}
        >
          <Icon name="search" />
          <input
            type="search"
            aria-label={t("search")}
            placeholder={t("search")}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {nav.query ? (
            <Button
              kind="quiet"
              aria-label={t("clear")}
              onClick={() => {
                setText("");
                viewer.go({ query: "", itemId: null });
              }}
            >
              {t("clear")}
            </Button>
          ) : null}
        </form>
      </header>
      <nav className="places" aria-label={t("places")}>
        {views.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`place ${item.id === nav.place ? "place-active" : ""}`}
            aria-current={item.id === nav.place ? "page" : undefined}
            onClick={() => viewer.go({ place: item.id })}
          >
            <Icon name={item.icon} />
            <span>{t(item.label)}</span>
          </button>
        ))}
      </nav>
      <main className="shell-main">
        {nav.query && nav.place === "today" ? (
          <SearchResults query={nav.query} />
        ) : (
          <Full />
        )}
      </main>
    </div>
  );
}

function UndoBar() {
  const { undo, t } = useViewer();
  const state = useUndoState(undo);
  if (!state) return null;
  return (
    <div className="undo" role="status">
      <span>{state.failed ? t("loadError") : state.label}</span>
      <Button
        kind="quiet"
        className="undo-button"
        disabled={state.busy}
        onClick={() => undo.undo()}
      >
        {t("undo")}
      </Button>
    </div>
  );
}

function useAppearance(context: HostContext) {
  useEffect(() => {
    const root = document.documentElement;
    const theme =
      context.theme ??
      (window.matchMedia?.("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light");
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    for (const [name, value] of Object.entries(context.styles?.variables ?? {}))
      if (value) root.style.setProperty(name, value);
    const inset = context.safeAreaInsets;
    root.style.setProperty("--host-sa-top", `${inset?.top ?? 0}px`);
    root.style.setProperty("--host-sa-right", `${inset?.right ?? 0}px`);
    root.style.setProperty("--host-sa-bottom", `${inset?.bottom ?? 0}px`);
    root.style.setProperty("--host-sa-left", `${inset?.left ?? 0}px`);
    root.dataset.mode = context.displayMode ?? "inline";
    root.lang = context.locale ?? "en";
  }, [context]);
}

/** Tells the host how tall the card is, so an inline card fits its content. */
function useAutoSize(host: Host, enabled: boolean) {
  useEffect(() => {
    if (!enabled || !host.connected) return;
    const send = () =>
      host.sendSize(
        Math.ceil(document.documentElement.scrollWidth),
        Math.ceil(document.documentElement.scrollHeight),
      );
    const observer = new ResizeObserver(send);
    observer.observe(document.body);
    send();
    return () => observer.disconnect();
  }, [host, enabled]);
}

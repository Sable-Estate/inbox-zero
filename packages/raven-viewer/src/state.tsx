import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import type { ViewerPlace } from "./contract";
import type { DisplayMode, Host } from "./host";
import type { Translate } from "./i18n";
import type { Undo } from "./undo";

export type Permissions = {
  read: boolean;
  write: boolean;
  send: boolean;
  settingsUrl: string;
};

export type Nav = {
  place: ViewerPlace;
  query: string;
  /** The open item of the place: a conversation, file, meeting or row. */
  itemId: string | null;
  accountId: string | null;
  /** Emails: a system view or a label to list instead of the inbox. */
  folder: string | null;
  labelId: string | null;
  /** Files: the space and folder to list. */
  spaceId: string | null;
  folderId: string | null;
};

export function emptyNav(place: ViewerPlace): Nav {
  return {
    place,
    query: "",
    itemId: null,
    accountId: null,
    folder: null,
    labelId: null,
    spaceId: null,
    folderId: null,
  };
}

export type Viewer = {
  host: Host;
  t: Translate;
  locale: string;
  timeZone: string | undefined;
  mode: DisplayMode;
  canFullscreen: boolean;
  permissions: Permissions;
  appUrl: string;
  nav: Nav;
  go: (patch: Partial<Nav>) => void;
  /** Asks the host for full screen, then shows the patch. */
  openFull: (patch?: Partial<Nav>) => Promise<void>;
  /** The address of a page of Raven Elite for a mailbox. */
  ravenUrl: (accountId: string | null, path: string) => string;
  openLink: (url: string) => void;
  learn: (page: { permissions?: Permissions; appUrl?: string }) => void;
  tellModel: (line: string) => void;
  undo: Undo;
};

const ViewerContext = createContext<Viewer | null>(null);
export const ViewerProvider = ViewerContext.Provider;

export function useViewer() {
  const viewer = useContext(ViewerContext);
  if (!viewer) throw new Error("No viewer");
  return viewer;
}

export type Loaded<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  set: (value: T | null | ((value: T | null) => T | null)) => void;
};

/** Loads when the key changes; a newer load always replaces an older one. */
export function useLoad<T>(
  load: () => Promise<T>,
  key: string,
  enabled = true,
): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [tick, setTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names every input of `load`
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setLoading(true);
    setError(null);
    load().then(
      (value) => {
        if (!current) return;
        setData(value);
        setLoading(false);
      },
      (failure: unknown) => {
        if (!current) return;
        setError(failure instanceof Error ? failure.message : "failed");
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [key, tick, enabled]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { data, error, loading, reload, set: setData };
}

export function useUndoState(undo: Undo) {
  const [, force] = useState(0);
  useEffect(() => undo.subscribe(() => force((value) => value + 1)), [undo]);
  return undo.state();
}

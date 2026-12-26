// A made-up Google Drive for tests: My Drive files, Shared Drives, one change
// log per scope ("user" or a drive id) and a way to make single calls fail.
type FakeFile = {
  id: string;
  name: string;
  driveId?: string;
  parent?: string;
  mimeType?: string;
  trashed?: boolean;
  /** Shared with the people in `viewers` one by one, outside any drive. */
  viewers?: Set<string>;
  owner?: string;
};

type LogEntry = {
  changeType?: string;
  driveId?: string;
  fileId: string;
  removed?: boolean;
  file?: Record<string, unknown>;
};

export class FakeGoogleDrive {
  mode: "full" | "limited" = "full";
  /** When set, drives.list answers a first page and then fails with this status. */
  driveListBreaksAt: number | null = null;
  /** The corpora=allDrives listing answers with incompleteSearch. */
  incompleteSearch = false;
  readonly files = new Map<string, FakeFile>();
  readonly driveNames = new Map<string, string>();
  readonly members = new Map<string, Set<string>>();
  readonly gone = new Set<string>();
  readonly calls: URL[] = [];
  private readonly logs = new Map<string, LogEntry[]>();
  private readonly gates: {
    match: (url: URL) => boolean;
    reached: () => void;
    open: Promise<void>;
  }[] = [];
  private readonly failures: {
    match: (url: URL) => boolean;
    respond: () => Response;
    times: number;
  }[] = [];

  addDrive(driveId: string, name: string, ...people: string[]) {
    this.driveNames.set(driveId, name);
    this.members.set(driveId, new Set(people));
  }

  join(driveId: string, person: string) {
    this.members.get(driveId)?.add(person);
    this.push(`user:${person}`, { changeType: "drive", driveId, fileId: "" });
  }

  leave(driveId: string, person: string) {
    this.members.get(driveId)?.delete(person);
    for (const file of this.files.values()) {
      if (file.driveId === driveId && !file.viewers?.has(person))
        this.push(`user:${person}`, { fileId: file.id, removed: true });
    }
  }

  put(file: FakeFile) {
    const before = this.files.get(file.id);
    this.files.set(file.id, file);
    if (before?.driveId && before.driveId !== file.driveId)
      this.push(before.driveId, { fileId: file.id, removed: true });
    if (file.driveId)
      this.push(file.driveId, { fileId: file.id, file: this.view(file) });
    for (const person of this.people())
      if (this.visible(file, person))
        this.push(`user:${person}`, { fileId: file.id, file: this.view(file) });
  }

  remove(fileId: string) {
    const file = this.files.get(fileId);
    if (!file) return;
    this.files.delete(fileId);
    if (file.driveId) this.push(file.driveId, { fileId, removed: true });
    for (const person of this.people())
      this.push(`user:${person}`, { fileId, removed: true });
  }

  failNext(
    match: string | ((url: URL) => boolean),
    respond: () => Response,
    times = 1,
  ) {
    this.failures.push({
      match:
        typeof match === "string" ? (url) => url.href.includes(match) : match,
      respond,
      times,
    });
  }

  /** Holds the next matching call until `release` is called. */
  gate(match: (url: URL) => boolean) {
    let release = () => {};
    let reach = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gates.push({ match, reached: reach, open });
    return { reached, release };
  }

  clearFailures() {
    this.failures.length = 0;
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    this.calls.push(url);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const person = auth.replace("Bearer tok-", "");
    const gateIndex = this.gates.findIndex((g) => g.match(url));
    if (gateIndex >= 0) {
      const [held] = this.gates.splice(gateIndex, 1);
      held.reached();
      await held.open;
    }
    const failure = this.failures.find((f) => f.times > 0 && f.match(url));
    if (failure) {
      failure.times -= 1;
      return failure.respond();
    }
    const path = url.pathname.replace("/drive/v3", "");
    const params = url.searchParams;
    const driveId = params.get("driveId") ?? undefined;
    if (path === "/drives") return this.driveList(person, params);
    if (driveId && !this.canReach(driveId, person)) return json({}, 404);
    if (path === "/changes/startPageToken")
      return json({
        startPageToken: String(this.log(driveId ?? `user:${person}`).length),
      });
    if (path === "/changes") {
      const log = this.log(driveId ?? `user:${person}`);
      const from = Number(params.get("pageToken"));
      return json({
        changes: log.slice(from),
        newStartPageToken: String(log.length),
      });
    }
    if (path === "/files") return this.fileList(person, params);
    const folder = this.files.get(
      decodeURIComponent(path.replace("/files/", "")),
    );
    if (folder) return json(this.view(folder));
    const root = decodeURIComponent(path.replace("/files/", ""));
    if (this.driveNames.has(root))
      return json({ id: root, name: "Drive", driveId: root });
    return json({}, 404);
  };

  private driveList(person: string, params: URLSearchParams) {
    if (this.mode === "limited")
      return json(
        { error: { errors: [{ reason: "insufficientPermissions" }] } },
        403,
      );
    const mine = [...this.members]
      .filter(([, people]) => people.has(person))
      .map(([id]) => ({ id, name: this.driveNames.get(id) }));
    if (this.driveListBreaksAt !== null) {
      if (params.get("pageToken")) return json({}, this.driveListBreaksAt);
      return json({ drives: [], nextPageToken: "page-2" });
    }
    return json({ drives: mine });
  }

  private fileList(person: string, params: URLSearchParams) {
    const driveId = params.get("driveId");
    const corpora = params.get("corpora");
    const files = [...this.files.values()].filter((file) => {
      if (
        file.trashed ||
        file.mimeType === "application/vnd.google-apps.folder"
      )
        return false;
      if (corpora === "drive") return file.driveId === driveId;
      if (corpora === "allDrives") return this.visible(file, person);
      // The default listing holds the person's own files and what was shared
      // with them, not every file of the drives they are in.
      return file.driveId
        ? !!file.viewers?.has(person)
        : this.visible(file, person);
    });
    return json({
      files: files.map((file) => this.view(file)),
      ...(this.incompleteSearch &&
        corpora === "allDrives" && { incompleteSearch: true }),
    });
  }

  private visible(file: FakeFile, person: string) {
    if (!file.driveId)
      return (
        !file.owner || file.owner === person || !!file.viewers?.has(person)
      );
    return (
      !!this.members.get(file.driveId)?.has(person) ||
      !!file.viewers?.has(person)
    );
  }

  private canReach(driveId: string, person: string) {
    return !this.gone.has(driveId) && !!this.members.get(driveId)?.has(person);
  }

  private people() {
    const all = new Set<string>();
    for (const people of this.members.values())
      for (const p of people) all.add(p);
    for (const file of this.files.values()) {
      if (file.owner) all.add(file.owner);
      for (const p of file.viewers ?? []) all.add(p);
    }
    return all;
  }

  private view(file: FakeFile) {
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType ?? "application/pdf",
      size: "10",
      parents: file.parent
        ? [file.parent]
        : file.driveId
          ? [file.driveId]
          : undefined,
      driveId: file.driveId,
      modifiedTime: "2026-12-02T00:00:00Z",
      createdTime: "2026-12-01T00:00:00Z",
      trashed: file.trashed ?? false,
      webViewLink: `https://drive.invalid/${file.id}`,
    };
  }

  private log(scope: string) {
    let log = this.logs.get(scope);
    if (!log) {
      log = [];
      this.logs.set(scope, log);
    }
    return log;
  }

  private push(scope: string, entry: LogEntry) {
    this.log(scope).push(entry);
  }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status });
}

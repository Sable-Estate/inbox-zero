/**
 * A double of the Upstash client, which stores values as Redis strings (an
 * object is JSON on the way in) and JSON-parses reads on the way out. Keeping
 * both halves here means a test sees the same shapes production sees.
 */
export function createMemoryRedis() {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    get: async (key: string) => parseStored(store.get(key)),
    set: async (
      key: string,
      value: unknown,
      options?: { ex?: number; nx?: boolean },
    ) => {
      if (options?.nx && store.has(key)) return null;
      store.set(key, serialize(value));
      if (options?.ex) ttls.set(key, options.ex);
      return "OK";
    },
    del: async (key: string) => (store.delete(key) ? 1 : 0),
    getdel: async (key: string) => {
      const value = parseStored(store.get(key));
      store.delete(key);
      return value;
    },
    /**
     * Runs the scripts that name themselves with a leading `-- op:` line the
     * way Redis runs them: as one step, so a test can rely on the compare and
     * the write being indivisible. The reply is JSON-parsed like the client
     * parses an eval reply. Any other script is a missing double.
     */
    eval: async (script: string, keys: string[], args: string[]) => {
      const key = keys[0]!;
      const op = /^-- op: (\S+)/.exec(script)?.[1];
      switch (op) {
        case "claim-sent-marker": {
          const [value, seconds] = args;
          const previous = store.get(key);
          const left = ttls.get(key) ?? 0;
          store.set(key, value!);
          ttls.set(key, Number(seconds));
          return previous === undefined
            ? ["", 0]
            : [parseStored(previous), left];
        }
        case "revert-sent-marker": {
          const [mine, previous, seconds] = args;
          if (store.get(key) !== mine) return 0;
          if (previous === "" || Number(seconds) <= 0) {
            store.delete(key);
            ttls.delete(key);
          } else {
            store.set(key, previous!);
            ttls.set(key, Number(seconds));
          }
          return 1;
        }
        case "upload-save": {
          const current = parseStored(store.get(key));
          const next = JSON.parse(args[0]!);
          if (current) {
            if (current.status === "creating") {
              if (!args[2] || current.token !== args[2]) return 0;
            } else if (current.uploadId === next.uploadId) {
              next.completedParts = Array.isArray(current.completedParts)
                ? current.completedParts
                : [];
              if (current.status === "uploaded") next.status = "uploaded";
            } else if (
              current.status !== "uploaded" ||
              !args[3] ||
              current.uploadId !== args[3]
            )
              return 0;
          }
          store.set(key, JSON.stringify(next));
          ttls.set(key, Number(args[1]));
          return 1;
        }
        case "upload-part": {
          const current = parseStored(store.get(key));
          if (
            !current ||
            current.status === "creating" ||
            current.uploadId !== args[2]
          )
            return null;
          const part = Number(args[0]);
          current.completedParts = Array.isArray(current.completedParts)
            ? current.completedParts
            : [];
          if (!current.completedParts.includes(part))
            current.completedParts.push(part);
          current.completedParts.sort((a: number, b: number) => a - b);
          store.set(key, JSON.stringify(current));
          ttls.set(key, Number(args[1]));
          return current;
        }
        case "upload-finish": {
          const current = parseStored(store.get(key));
          if (
            !current ||
            current.status === "creating" ||
            current.uploadId !== args[1]
          )
            return null;
          current.status = "uploaded";
          store.set(key, JSON.stringify(current));
          ttls.set(key, Number(args[0]));
          return current;
        }
        case "upload-reserve": {
          const current = parseStored(store.get(key));
          if (current) {
            return current.status === "creating" && current.token === args[1]
              ? 1
              : 0;
          }
          store.set(key, args[0]!);
          ttls.set(key, Number(args[2]));
          return 1;
        }
        case "upload-reset": {
          const current = parseStored(store.get(key));
          if (current?.status === "creating")
            return current.token === args[3] ? 1 : 0;
          if (current?.status !== "uploaded" || current.uploadId !== args[2])
            return 0;
          store.set(key, args[0]!);
          ttls.set(key, Number(args[1]));
          return 1;
        }
        case "upload-delete": {
          const current = parseStored(store.get(key));
          if (!current) return 0;
          if (args[1]) {
            if (current.status === "uploaded" || current.uploadId !== args[1])
              return 0;
          } else if (
            current.status !== "creating" ||
            !args[0] ||
            current.token !== args[0]
          )
            return 0;
          store.delete(key);
          ttls.delete(key);
          return 1;
        }
        case "wopi-lock-refresh":
        case "wopi-lock-release":
        case "wopi-lock-swap": {
          const current = store.get(key) ?? "";
          if (current !== args[0] || !store.has(key)) return [0, current];
          if (op === "wopi-lock-release") store.delete(key);
          else {
            const next = op === "wopi-lock-swap" ? args[1]! : args[0]!;
            store.set(key, next);
            ttls.set(key, Number(args.at(-1)));
          }
          return [1, ""];
        }
        default:
          throw new Error(`memory-redis has no double for this script: ${op}`);
      }
    },
  };
}

function serialize(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function parseStored(stored: string | undefined) {
  if (stored === undefined) return null;
  try {
    const parsed = JSON.parse(stored);
    return typeof parsed === "number" && parsed.toString() !== stored
      ? stored
      : parsed;
  } catch {
    return stored;
  }
}

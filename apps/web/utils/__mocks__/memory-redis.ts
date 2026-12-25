export function createMemoryRedis() {
  const store = new Map<string, unknown>();
  const ttls = new Map<string, number>();
  return {
    store,
    ttls,
    get: async (key: string) => store.get(key) ?? null,
    set: async (
      key: string,
      value: unknown,
      options?: { ex?: number; nx?: boolean },
    ) => {
      if (options?.nx && store.has(key)) return null;
      store.set(key, value);
      if (options?.ex) ttls.set(key, options.ex);
      return "OK";
    },
    del: async (key: string) => (store.delete(key) ? 1 : 0),
    getdel: async (key: string) => {
      const value = store.get(key) ?? null;
      store.delete(key);
      return value;
    },
    /**
     * Runs the scripts that name themselves with a leading `-- op:` line the
     * way Redis runs them: as one step, so a test can rely on the compare and
     * the write being indivisible. Any other script is a missing double.
     */
    eval: async (script: string, keys: string[], args: string[]) => {
      const key = keys[0]!;
      const op = /^-- op: (\S+)/.exec(script)?.[1];
      switch (op) {
        case "claim-sent-marker": {
          const [value, seconds] = args;
          const previous = store.get(key);
          const left = ttls.get(key) ?? 0;
          store.set(key, value);
          ttls.set(key, Number(seconds));
          return typeof previous === "string"
            ? [previous, String(left)]
            : ["", "0"];
        }
        case "revert-sent-marker": {
          const [mine, previous, seconds] = args;
          if (store.get(key) !== mine) return 0;
          if (previous === "" || Number(seconds) <= 0) {
            store.delete(key);
            ttls.delete(key);
          } else {
            store.set(key, previous);
            ttls.set(key, Number(seconds));
          }
          return 1;
        }
        default:
          throw new Error(`memory-redis has no double for this script: ${op}`);
      }
    },
  };
}

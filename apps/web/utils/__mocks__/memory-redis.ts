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
  };
}

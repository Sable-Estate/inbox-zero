const CACHE_MS = 4 * 60 * 1000;
const MAX_ENTRIES = 500;

type Entry = { expiresAt: number; value: unknown };

// In memory only, and every key starts with the person, so one person's
// answers can never be handed to another.
const entries = new Map<string, Entry>();

export async function cachedForPerson<T>(
  userId: string,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const fullKey = `${userId}\u0000${key}`;
  const hit = entries.get(fullKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value as T;
  const value = await load();
  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.set(fullKey, { expiresAt: Date.now() + CACHE_MS, value });
  return value;
}

export function clearCrmCache(userId?: string) {
  if (!userId) return entries.clear();
  const prefix = `${userId}\u0000`;
  for (const key of entries.keys())
    if (key.startsWith(prefix)) entries.delete(key);
}

/**
 * Bounded UI session/detail caches and safe turn-handle teardown for external-cli views (OPT-07 / F-20).
 */

export const MAX_UI_SESSION_CACHE_ENTRIES = 16;

export interface DisposableTurnHandle {
  dispose: () => void;
}

/**
 * Invokes `dispose()` on every active turn handle (clearing thinking intervals and
 * revoking self-created object URLs) before emptying the map.
 */
export function disposeTurnNodeMap<K, V extends DisposableTurnHandle>(nodes: Map<K, V>): void {
  for (const handle of nodes.values()) {
    try {
      handle.dispose();
    } catch {
      // Best-effort UI cleanup.
    }
  }
  nodes.clear();
}

/**
 * Inserts/promotes a key in a Map-backed LRU cache, evicting oldest entries beyond `maxEntries`.
 */
export function setBoundedLru<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number = MAX_UI_SESSION_CACHE_ENTRIES
): void {
  cache.delete(key);
  if (maxEntries <= 0) {
    cache.clear();
    return;
  }
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value as K | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

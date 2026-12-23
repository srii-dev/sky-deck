import { prune, type CacheEntry } from "./request-control";

/*
 * A short memory of aircraft lookups, so a repeated one does not spend upstream requests (one search can cost up to
 * three). In module memory of adsb-sources.ts: shared by everyone inside the FeedHub object, per instance without it.
 */

/** Answers to typed searches (callsign, registration, hex). */
export const SEARCH_TTL_MS = 45_000;
/** Answers about a followed aircraft: a little under the time between two lookups, so each one gets a new answer. */
export const FOLLOW_TTL_MS = 25_000;
const MAX_ENTRIES = 500;

export function createSearchCache<
  T extends { aircraft?: readonly unknown[]; busy?: boolean; error?: string },
>(ttlMs: number) {
  const cache = new Map<string, CacheEntry<T>>();
  return {
    /** The answer and when it came, so its positions can be aged. */
    get(q: string, now: number): CacheEntry<T> | null {
      const hit = cache.get(q);
      return hit && now - hit.at < ttlMs ? hit : null;
    },
    /** Stores real answers (empty ones too). A failed one, or an empty one while a source was busy, says nothing. */
    set(q: string, value: T, now: number) {
      if (value.error || (value.busy && !value.aircraft?.length)) return;
      prune(cache, ttlMs, MAX_ENTRIES - 1, now);
      cache.set(q, { at: now, value });
    },
    clear: () => cache.clear(),
    size: () => cache.size,
  };
}

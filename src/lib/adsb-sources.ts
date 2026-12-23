import { DATA_BUSY_MESSAGE, type Aircraft, type FeedResponse } from "./aircraft";
import { isMilitaryFlag, parseYear } from "./aircraft-details";
import { classifyAircraft } from "./aircraft-kind";
import { ADSBLOL_FREE_LIMITS, QuotaGuard, shareOfLimits, type QuotaState } from "./quota-guard";
import { budgetFromEnv, RefreshBudget, STALE_HARD_MS } from "./refresh-budget";
import { createSearchCache, FOLLOW_TTL_MS, SEARCH_TTL_MS } from "./search-cache";
import { adsbLolHeaders } from "./server-config.server";
import { upstreamUrl } from "./upstream-override";
import {
  coalesce,
  defaultSleep,
  pacingWait,
  prune,
  reserveSlot,
  resetInflight,
  resetPacing,
  type CacheEntry,
  type Sleep,
} from "./request-control";

/*
 * Plain fetch + back-off for the free ADS-B proxies.
 * Server functions in adsb.functions.ts are the only callers besides tests.
 * The browser must not import this module.
 *
 * Request flow for the map feed (loadFeedCached):
 *   fresh cache hit -> return;  same key already in flight -> share that request;
 *   otherwise loadFeedCircle: per provider, skip if cooling down, wait for a pacing slot
 *   (PROVIDER_MIN_GAP_MS), re-check the cool-down, then fetch with the time that is left.
 * Coalescing, pacing and the in-flight map live in module memory, so they apply only inside
 * one server instance (one Workers isolate), not across instances.
 */

const UA = "SkyDeck/0.1 (community flight tracker)";
export const READSB_TIMEOUT_MS = 4000;
export const FEED_DEADLINE_MS = 9000;
const MIN_ATTEMPT_MS = 250;

const BACKOFF_BASE_MS = 10_000;
const BACKOFF_MAX_MS = 120_000;
const sourceBackoff = new Map<string, { until: number; strikes: number }>();

/**
 * Minimum gap between the STARTS of two upstream requests to the same provider (ms).
 * Applies to every real upstream request in this server instance (map feed and search).
 * Cache hits, coalesced waiters and providers skipped for cool-down use no slot.
 * These are starting guesses, not published limits (data-terms review is a separate task):
 *  - adsb.lol: limit unpublished ("dynamic"); 500 ms keeps a 6-circle poll near 3-4 s.
 *  - airplanes.live: documents about 1 request per second.
 *
 * OpenSky Network is deliberately NOT a source. Its terms of use (opensky-network.org/about/terms-of-use)
 * say the REST API is for non-profit research and education only, and that operational use in any live
 * product, service or automated system needs a written license. Add it back only with that license.
 */
export const PROVIDER_MIN_GAP_MS: Record<string, number> = {
  "adsb.lol": 500,
  "airplanes.live": 1000,
};

const FEED_TTL_MS = 5000;
/** A cached tile older than this is never served, even when the providers are failing. */
export const STALE_MAX_MS = 30_000;
/**
 * When the first usable provider's pacing queue is longer than this, a cached tile (at most
 * STALE_MAX_MS old) is served instead of queueing a request that would probably time out.
 */
export const SHED_WAIT_MS = 1500;
/** Provider order used by loadFeedCircle. Keep in sync with it. */
const FEED_PROVIDER_ORDER = ["adsb.lol", "airplanes.live"] as const;

export interface FeedStats {
  /** Answered from a fresh cache entry. */
  hits: number;
  /** No fresh entry: went on to fetch or to share a running fetch. */
  misses: number;
  /** Misses that waited for another caller's running fetch. */
  shared: number;
  /** Answered from an older cache entry to avoid waiting on a busy provider. */
  shed: number;
  /** Real upstream fetches started. */
  upstream: number;
  /** A failed fetch answered from an older cache entry (at most STALE_MAX_MS old). */
  staleOnError: number;
  /** Answered from an older cache entry to stay inside the refresh budget (Phase 19i). */
  budgetShed: number;
  /** Answered from an older cache entry to spread the adsb.lol key's allowance (only with a key). */
  quotaPaced: number;
}
const freshStats = (): FeedStats => ({
  hits: 0,
  misses: 0,
  shared: 0,
  shed: 0,
  upstream: 0,
  staleOnError: 0,
  budgetShed: 0,
  quotaPaced: 0,
});
let feedStats = freshStats();
/** Counters for this server instance only (for load tests and logs). */
export function getFeedStats(): FeedStats {
  return { ...feedStats };
}
/** A waiter gives up this long after the feed deadline if the shared request never settles. */
const WAITER_MARGIN_MS = 500;
const feedCache = new Map<string, CacheEntry<FeedResponse>>();

/*
 * Refresh budget (Phase 19i): upstream requests per minute for this server instance, from the FEED_BUDGET_PER_MIN
 * variable (default 90, 0 for no limit). See refresh-budget.ts for what happens as it fills up.
 */
let budget: RefreshBudget | null = null;
function getBudget(): RefreshBudget {
  budget ??= new RefreshBudget({ perWindow: budgetFromEnv(process.env["FEED_BUDGET_PER_MIN"]) });
  return budget;
}
/** Test hook: replace the budget (0 turns it off). */
export function setFeedBudgetPerMinute(perMinute: number) {
  budget = new RefreshBudget({ perWindow: perMinute });
}

/*
 * adsb.lol key quota. With a key configured, every request to api.adsb.lol is counted against the key's published
 * limits (quota-guard.ts); a request that would go over is not sent (it fails like a 429 without reaching the
 * provider, and does not put adsb.lol on a cool-down). The allowance is also spread out: a tile that has a copy
 * up to QUOTA_STALE_MAX_MS old is refreshed only when QuotaGuard.takeRefresh allows it, busiest tiles first, and is
 * answered from that copy (with its real age) in between, however old it gets inside that limit; only a tile with
 * no such copy is always tried. Without a key there is nothing to count or pace (adsb.lol answers 429 on its own
 * from Cloudflare's shared addresses).
 */
let quota: QuotaGuard | null = null;
const getQuota = () => (quota ??= new QuotaGuard(ADSBLOL_FREE_LIMITS));
const ADSBLOL_API = "https://api.adsb.lol/";

/** Why one aircraft is looked up: somebody typed a search, or a selected aircraft is outside the map's data. */
export type LookupKind = "search" | "follow";
/**
 * The most of the key's allowance each kind of lookup may use, over all visitors, so the map always keeps at least half.
 * Of the free key: following 51 requests an hour and 170 a day, searches 76 an hour and 255 a day. Past it a lookup
 * skips adsb.lol and asks the second provider only.
 */
const LOOKUP_SHARE: Record<LookupKind, number> = { follow: 0.2, search: 0.3 };
const newLookupQuota = (kind: LookupKind, state?: QuotaState) =>
  new QuotaGuard(shareOfLimits(ADSBLOL_FREE_LIMITS, LOOKUP_SHARE[kind]), state);
const freshLookupQuotas = (): Record<LookupKind, QuotaGuard> => ({
  search: newLookupQuota("search"),
  follow: newLookupQuota("follow"),
});
let lookupQuotas = freshLookupQuotas();
const keyedAdsbLol = (url: string) => Object.keys(adsbLolHeaders(url)).length > 0;
/**
 * How old a copy may be and still be served instead of a refresh the key's allowance cannot spare. Older ones count
 * as no copy (a view coming back after an hour is fetched like a new one). Kept above QUOTA_TURN_MAX_MS, so a tile
 * watched all along gets a paced slot before its copy runs out.
 * shortcut: a view with more tiles than paced slots in this time (about 27 at 132 s) has its last tiles fetched
 * unpaced once an hour; a fair oldest-first queue across tiles would be the upgrade if that shows in the counts.
 */
export const QUOTA_STALE_MAX_MS = 60 * 60_000;
const quotaError = () =>
  Object.assign(new Error("adsb.lol key quota used up"), { status: 429, quota: true });
const isQuotaError = (err: unknown) => (err as { quota?: boolean }).quota === true;

/** The request counts, to be kept by the FeedHub object across restarts. */
export function quotaSnapshot(): QuotaState {
  return getQuota().snapshot();
}
export function restoreQuota(state: QuotaState) {
  quota = new QuotaGuard(ADSBLOL_FREE_LIMITS, state);
}

export type LookupQuotaState = Record<LookupKind, QuotaState>;
export function lookupQuotaSnapshot(): LookupQuotaState {
  return { search: lookupQuotas.search.snapshot(), follow: lookupQuotas.follow.snapshot() };
}
export function restoreLookupQuota(state: LookupQuotaState) {
  lookupQuotas = {
    search: newLookupQuota("search", state.search),
    follow: newLookupQuota("follow", state.follow),
  };
}

export function resetAdsbSourceState() {
  quota = null;
  lookupQuotas = freshLookupQuotas();
  lookupCaches.search.clear();
  lookupCaches.follow.clear();
  budget = null;
  sourceBackoff.clear();
  feedCache.clear();
  feedStats = freshStats();
  resetInflight();
  resetPacing();
}

function coolingDown(name: string, now: number): boolean {
  const b = sourceBackoff.get(name);
  return !!b && now < b.until;
}

function strike(name: string, rateLimited: boolean, now: number) {
  const prev = sourceBackoff.get(name);
  const strikes = (prev?.strikes ?? 0) + 1;
  // Plain errors back off gently; 429s back off hard.
  const base = rateLimited ? BACKOFF_BASE_MS : BACKOFF_BASE_MS / 4;
  const wait = Math.min(BACKOFF_MAX_MS, base * 2 ** (strikes - 1));
  sourceBackoff.set(name, { until: now + wait, strikes });
}

export interface SourceDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  readsbTimeoutMs?: number;
  deadlineMs?: number;
  /** Test hook: replaces every provider's pacing gap (0 turns pacing off). */
  paceGapMs?: number;
  /** Test hook: replaces the real timer used to wait for a pacing slot. */
  sleep?: Sleep;
}

/**
 * Wait for this provider's next start slot. The wait counts toward the caller's deadline.
 * Returns false (and reserves nothing) when the wait would leave less than MIN_ATTEMPT_MS,
 * so the caller skips this provider. Reserving is synchronous; only the sleep is async.
 */
async function takeSlot(
  name: string,
  remainingMs: number,
  clock: () => number,
  deps?: SourceDeps,
): Promise<boolean> {
  const gap = deps?.paceGapMs ?? PROVIDER_MIN_GAP_MS[name] ?? 0;
  if (gap <= 0) return true;
  if (pacingWait(name, clock()) + MIN_ATTEMPT_MS > remainingMs) return false;
  const wait = reserveSlot(name, gap, clock());
  if (wait > 0) await (deps?.sleep ?? defaultSleep)(wait);
  return true;
}

export async function getJson(
  url: string,
  timeoutMs = 6000,
  deps?: SourceDeps,
  /** Set for a lookup of one aircraft: it also counts against that kind's share. */
  lookup?: LookupKind,
): Promise<unknown> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  if (url.startsWith(ADSBLOL_API) && keyedAdsbLol(url)) {
    const now = (deps?.now ?? Date.now)();
    const share = lookup && lookupQuotas[lookup];
    if (share && !share.canSend(now)) throw quotaError();
    if (!getQuota().take(now)) throw quotaError();
    share?.take(now);
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Every provider and route request passes here; the e2e tests point them at a local stub (upstream-override.ts).
    const res = await fetchImpl(upstreamUrl(url, process.env["ADSB_UPSTREAM_OVERRIDE"]), {
      headers: { "User-Agent": UA, Accept: "application/json", ...adsbLolHeaders(url) },
      signal: ctrl.signal,
    });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length ? s : null;
};

type RawKeys =
  | "alt_baro"
  | "alt_geom"
  | "baro_rate"
  | "category"
  | "desc"
  | "flight"
  | "geom_rate"
  | "gs"
  | "hex"
  | "lat"
  | "lon"
  | "mag_heading"
  | "r"
  | "seen"
  | "seen_pos"
  | "squawk"
  | "t"
  | "track"
  | "true_heading"
  | "ownOp"
  | "year"
  | "dbFlags";
type Raw = Partial<Record<RawKeys, unknown>>;

function fromReadsb(ac: Raw): Aircraft | null {
  const lat = num(ac.lat);
  const lon = num(ac.lon);
  if (lat == null || lon == null) return null;
  const onGround = ac.alt_baro === "ground";
  const altFt = onGround ? 0 : (num(ac.alt_baro) ?? num(ac.alt_geom));
  const category = str(ac.category);
  const type = str(ac.t);
  const k = classifyAircraft(category, type);
  return {
    hex: String(ac.hex ?? "")
      .replace("~", "")
      .toLowerCase(),
    callsign: str(ac.flight),
    registration: str(ac.r),
    type,
    description: str(ac.desc),
    operator: str(ac.ownOp),
    ...(parseYear(ac.year) != null ? { year: parseYear(ac.year) } : {}),
    ...(isMilitaryFlag(ac.dbFlags) ? { military: true } : {}),
    lat,
    lon,
    altFt,
    onGround,
    gs: num(ac.gs),
    track: num(ac.track) ?? num(ac.true_heading) ?? num(ac.mag_heading),
    vRate: num(ac.baro_rate) ?? num(ac.geom_rate),
    squawk: str(ac.squawk),
    category,
    kind: k.kind,
    kindLabel: k.label,
    seenPos: num(ac.seen_pos) ?? num(ac.seen) ?? 0,
  };
}

function parseReadsb(json: unknown): Aircraft[] {
  const list =
    (json as { ac?: unknown[]; aircraft?: unknown[] })?.ac ??
    (json as { aircraft?: unknown[] })?.aircraft ??
    [];
  const out: Aircraft[] = [];
  for (const raw of list) {
    // One bad entry must not discard the whole answer.
    if (!raw || typeof raw !== "object") continue;
    const a = fromReadsb(raw as Raw);
    if (a && a.hex) out.push(a);
  }
  return out;
}

export async function loadFeedCircle(
  lat: number,
  lon: number,
  radiusNm: number,
  deps?: SourceDeps,
): Promise<FeedResponse> {
  const clock = deps?.now ?? Date.now;
  const started = clock();
  const deadline = deps?.deadlineMs ?? FEED_DEADLINE_MS;
  const readsbTimeout = deps?.readsbTimeoutMs ?? READSB_TIMEOUT_MS;
  const r = radiusNm;

  const sources: [string, number, (timeoutMs: number) => Promise<Aircraft[]>][] = [
    [
      "adsb.lol",
      readsbTimeout,
      (timeoutMs) =>
        getJson(`https://api.adsb.lol/v2/point/${lat}/${lon}/${r}`, timeoutMs, deps).then(
          parseReadsb,
        ),
    ],
    [
      "airplanes.live",
      readsbTimeout,
      (timeoutMs) =>
        getJson(`https://api.airplanes.live/v2/point/${lat}/${lon}/${r}`, timeoutMs, deps).then(
          parseReadsb,
        ),
    ],
  ];

  let busy = false;
  for (const [name, sourceTimeout, run] of sources) {
    const remaining = deadline - (clock() - started);
    if (remaining < MIN_ATTEMPT_MS) {
      busy = true;
      break;
    }
    if (coolingDown(name, clock())) {
      busy = true;
      continue;
    }
    if (!(await takeSlot(name, remaining, clock, deps))) {
      busy = true;
      continue;
    }
    // Another request may have struck this provider while we waited for our slot.
    if (coolingDown(name, clock())) {
      busy = true;
      continue;
    }
    const left = deadline - (clock() - started);
    if (left < MIN_ATTEMPT_MS) {
      busy = true;
      break;
    }
    try {
      const aircraft = await run(Math.min(sourceTimeout, left));
      sourceBackoff.delete(name);
      const value: FeedResponse = {
        aircraft,
        source: name,
        fetchedAt: clock(),
        ...(busy ? { busy } : {}),
      };
      return value;
    } catch (err) {
      const status = (err as { status?: number }).status;
      busy = true;
      // Our own quota stop is not the provider refusing: a cool-down would outlast it and block new tiles.
      if (!isQuotaError(err)) strike(name, status === 429, clock());
      console.warn(`[adsb] ${name} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return busyFeed(clock());
}

function busyFeed(at: number): FeedResponse {
  return {
    aircraft: [],
    source: "none",
    fetchedAt: at,
    busy: true,
    error: DATA_BUSY_MESSAGE,
  };
}

/**
 * The request a tile becomes on the server: centre snapped to 0.05 degrees (about 3 nm) and radius
 * rounded UP to a multiple of 5 nm, within 5 to 250 nm. Used by the server function and the load test.
 */
export function snapFeedCircle(lat: number, lon: number, radiusNm: number) {
  return {
    lat: Math.round(lat * 20) / 20,
    lon: Math.round(lon * 20) / 20,
    radiusNm: Math.max(5, Math.min(250, Math.ceil(radiusNm / 5) * 5)),
  };
}

/** A cached response aged by `ageMs`: `seenPos` grows by the age so dead reckoning stays correct. */
function withAge(value: FeedResponse, ageMs: number): FeedResponse {
  if (ageMs < 500) return { ...value };
  const s = ageMs / 1000;
  return {
    ...value,
    ageMs,
    aircraft: value.aircraft.map((a) => ({ ...a, seenPos: a.seenPos + s })),
  };
}

/** True when the first usable provider would make a new request wait longer than SHED_WAIT_MS. */
function providerQueueTooLong(now: number, deps?: SourceDeps): boolean {
  for (const name of FEED_PROVIDER_ORDER) {
    if (coolingDown(name, now)) continue;
    const gap = deps?.paceGapMs ?? PROVIDER_MIN_GAP_MS[name] ?? 0;
    if (gap <= 0) return false;
    return pacingWait(name, now) > SHED_WAIT_MS;
  }
  return false;
}

/**
 * Cached + coalesced feed lookup. `lat`, `lon` and `radiusNm` are already snapped by the caller;
 * the cache key is exactly `${lat},${lon},${radiusNm}` as before.
 * - Fresh cache hit: returned without any upstream request, aged by its cache age.
 * - Busy provider (long pacing queue) and a cached tile at most STALE_MAX_MS old: that tile is
 *   returned instead of waiting.
 * - Same key already in flight in this instance: wait for that request instead of starting another.
 * - Failed results are never cached. On failure a cached result at most STALE_MAX_MS old (if any)
 *   is returned with `busy: true` and the busy message, for every caller.
 * Each caller gets its own response object built from the shared plain data.
 */
export async function loadFeedCached(
  lat: number,
  lon: number,
  radiusNm: number,
  deps?: SourceDeps,
): Promise<FeedResponse> {
  const clock = deps?.now ?? Date.now;
  const key = `${lat},${lon},${radiusNm}`;
  const hit = feedCache.get(key);
  const age = hit ? clock() - hit.at : Infinity;
  getBudget().noteRequest(key, clock());
  if (hit && age < FEED_TTL_MS) {
    feedStats.hits++;
    return withAge(hit.value, age);
  }
  // Inside the refresh budget: quiet tiles are answered from their copy so the busy ones can keep refreshing.
  if (hit && getBudget().decide(key, age, clock()) === "stale") {
    feedStats.budgetShed++;
    return withAge(hit.value, age);
  }
  if (hit && age <= STALE_MAX_MS && providerQueueTooLong(clock(), deps)) {
    feedStats.shed++;
    return withAge(hit.value, age);
  }
  // With a key, refreshes are spread over the key's allowance (and stop at its reserve); the copy fills the gaps.
  if (
    hit &&
    age <= QUOTA_STALE_MAX_MS &&
    keyedAdsbLol(ADSBLOL_API) &&
    !getQuota().takeRefresh(
      clock(),
      age,
      getBudget().demandRank(key, clock()),
      getBudget().activeTiles(clock()),
    )
  ) {
    feedStats.quotaPaced++;
    return withAge(hit.value, age);
  }

  feedStats.misses++;
  let started = false;
  const value = await coalesce(
    key,
    async () => {
      started = true;
      feedStats.upstream++;
      getBudget().noteUpstream(clock(), !hit || getBudget().mustRefresh(age));
      const v = await loadFeedCircle(lat, lon, radiusNm, deps);
      if (!v.error) {
        // Re-added at the end, so a full cache drops the tile refreshed longest ago, not a busy early one.
        feedCache.delete(key);
        // Copies are kept as long as they may be served, or a full cache would drop them all.
        prune(
          feedCache,
          keyedAdsbLol(ADSBLOL_API) ? QUOTA_STALE_MAX_MS : STALE_HARD_MS,
          200,
          clock(),
        );
        feedCache.set(key, { at: clock(), value: v });
      }
      return v;
    },
    {
      maxMs: (deps?.deadlineMs ?? FEED_DEADLINE_MS) + WAITER_MARGIN_MS,
      onTimeout: () => busyFeed(clock()),
    },
  );
  if (!started) feedStats.shared++;
  if (!value.error) return { ...value };
  if (hit) {
    const ageNow = clock() - hit.at;
    if (ageNow <= STALE_MAX_MS) {
      feedStats.staleOnError++;
      return { ...withAge(hit.value, ageNow), busy: true, error: DATA_BUSY_MESSAGE };
    }
  }
  return { ...value };
}

export interface SearchResult {
  aircraft: Aircraft[];
  error?: string;
  source?: string;
  busy?: boolean;
}

const READSB_HOSTS = [
  ["adsb.lol", "https://api.adsb.lol/v2"],
  ["airplanes.live", "https://api.airplanes.live/v2"],
] as const;

const lookupCaches = {
  search: createSearchCache<SearchResult>(SEARCH_TTL_MS),
  follow: createSearchCache<SearchResult>(FOLLOW_TTL_MS),
};

/** Cached and shared lookup, as `loadFeedCached` is for tiles. Positions from the cache are aged. */
export async function searchAircraftCached(
  q: string,
  kind: LookupKind,
  deps?: SourceDeps,
): Promise<SearchResult> {
  const clock = deps?.now ?? Date.now;
  const cache = lookupCaches[kind];
  const hit = cache.get(q, clock());
  if (hit) {
    const ageS = Math.max(0, clock() - hit.at) / 1000;
    return {
      ...hit.value,
      aircraft: hit.value.aircraft.map((a) => ({ ...a, seenPos: a.seenPos + ageS })),
    };
  }
  return coalesce(
    `${kind}:${q}`,
    async () => {
      const value = await searchAircraftSources(q, deps, kind);
      cache.set(q, value, clock());
      return value;
    },
    {
      maxMs: (deps?.deadlineMs ?? FEED_DEADLINE_MS) + WAITER_MARGIN_MS,
      onTimeout: searchUnavailable,
    },
  );
}

/** The answer when nobody could be asked. */
export const searchUnavailable = (): SearchResult => ({
  aircraft: [],
  error: "Search unavailable right now",
  busy: true,
});

export async function searchAircraftSources(
  q: string,
  deps?: SourceDeps,
  kind: LookupKind = "search",
): Promise<SearchResult> {
  // Callers clean the text first; a query that is too short after cleaning asks nobody.
  if (q.length < 2) return { aircraft: [] };
  const attempts: string[] = [];
  if (/^[0-9A-F]{6}$/.test(q)) attempts.push(`hex/${q.toLowerCase()}`);
  // A followed aircraft is known by its hex: when that finds nothing, the other two would only cost requests.
  if (kind === "search") attempts.push(`callsign/${q}`, `reg/${q}`);
  const clock = deps?.now ?? Date.now;
  const started = clock();
  const deadline = deps?.deadlineMs ?? FEED_DEADLINE_MS;
  const timeout = deps?.readsbTimeoutMs ?? READSB_TIMEOUT_MS;
  let busy = false;

  for (const [name, base] of READSB_HOSTS) {
    const remaining = deadline - (clock() - started);
    if (remaining < MIN_ATTEMPT_MS) {
      busy = true;
      break;
    }
    if (coolingDown(name, clock())) {
      busy = true;
      continue;
    }
    let sourceFailed = false;
    for (const path of attempts) {
      const left = deadline - (clock() - started);
      if (left < MIN_ATTEMPT_MS) {
        busy = true;
        sourceFailed = true;
        break;
      }
      // Each path is its own upstream request, so each takes a slot.
      if (!(await takeSlot(name, left, clock, deps)) || coolingDown(name, clock())) {
        busy = true;
        sourceFailed = true;
        break;
      }
      const afterWait = deadline - (clock() - started);
      if (afterWait < MIN_ATTEMPT_MS) {
        busy = true;
        sourceFailed = true;
        break;
      }
      try {
        const list = parseReadsb(
          await getJson(`${base}/${path}`, Math.min(timeout, afterWait), deps, kind),
        );
        if (list.length) {
          sourceBackoff.delete(name);
          return { aircraft: list.slice(0, 10), source: name, ...(busy ? { busy } : {}) };
        }
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404) continue;
        if (!isQuotaError(err)) strike(name, status === 429, clock());
        busy = true;
        sourceFailed = true;
        console.warn("[adsb] search failed:", err instanceof Error ? err.message : err);
        break;
      }
    }
    if (!sourceFailed) return { aircraft: [], ...(busy ? { busy } : {}) };
  }
  return searchUnavailable();
}

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getAircraftFeed } from "@/lib/adsb.functions";
import {
  isEmergency,
  nextEmergencyMemory,
  presentEmergency,
  pickFresherAircraft,
  lastGoodUsable,
  resolveFeedNotices,
  type Aircraft,
  type EmergencyMemory,
  type FeedResponse,
} from "@/lib/aircraft";
import { useFlag } from "@/hooks/use-flag";
import {
  streamSupported,
  useFeedStream,
  type StreamTileCopy,
  type StreamTileWish,
} from "@/hooks/use-feed-stream";
import { planBuffer, planCoverage, wideCircleDue, type Circle } from "@/lib/coverage";
import { heldAircraft } from "@/lib/feed-delta";
import { POLL_NORMAL_MS } from "@/lib/local-settings";
import { FOLLOW_KEEP_MS, FOLLOW_POLL_MS, selectedLookup } from "@/lib/selected-lookup";
import type { TrailPoint, Viewport } from "@/components/skydeck/map-config";

export const POLL_MS = POLL_NORMAL_MS;
/** Floor between a slow refresh finishing and the next start, so a long fetch cannot spin. */
const MIN_GAP_MS = 1000;
const MAX_TRAIL_POINTS = 600;
/** Aircraft that are not selected keep a point only this often (plus their newest one), so a busy view stays small. */
const TRAIL_THIN_MS = 12_000;
/** About as much time as MAX_TRAIL_POINTS covers at full detail, so a click shows a trail as long as before. */
const MAX_THIN_TRAIL_POINTS = 240;
const FORGET_AFTER_MS = 15 * 60 * 1000;

/** Coverage fetch tuning: each circle is its own server call. */
const CONCURRENCY = 3;
const STAGGER_MS = 150;
const CIRCLE_TTL_MS = 5000;
/** A failed circle may reuse its last good result up to this age. */
const CIRCLE_STALE_OK_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/** Prefetch tiles around the view (20i) are fetched on every third poll; a copy this old is still shown. */
const BUFFER_EVERY = 3;
/** A pushed tile with no message for this long is treated like a failed poll: its aircraft are dropped. */
const STREAM_STALE_MS = 45_000;
/** Pushed tiles arrive a second or so apart; one rebuild per wave keeps the update gaps regular for the delay estimate. */
const STREAM_COMMIT_MS = 1000;

interface FeedState {
  aircraft: Aircraft[];
  source: string | null;
  fetchedAt: number | null;
  /** How old the freshest tile's data was at `fetchedAt` (the server may answer from an older copy). */
  dataAgeMs: number;
  error: string | null;
  backup: boolean;
  areasMissing: boolean;
  partial: boolean;
}

type CacheEntry = { at: number; res: FeedResponse };
/** Age of a cached result's data: time in this cache plus how old the server's copy already was. */
const dataAge = (entry: CacheEntry, now: number) => now - entry.at + (entry.res.ageMs ?? 0);

/** Results reused from cache are aged so dead-reckoning stays correct. */
function aged(entry: CacheEntry, now: number): Aircraft[] {
  const ageS = Math.max(0, (now - entry.at) / 1000);
  return ageS < 0.5
    ? entry.res.aircraft
    : entry.res.aircraft.map((a) => ({ ...a, seenPos: a.seenPos + ageS }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Incoming {
  aircraft: Aircraft[];
  source: string;
  fresh: boolean;
}

export interface MergedAircraft {
  aircraft: Aircraft;
  fresh: boolean;
}

async function refreshCoverage(
  vp: Viewport,
  cache: Map<string, CacheEntry>,
  gapMs: number | null,
  pollIndex: number,
  prefetch = false,
): Promise<RefreshResult> {
  const started = performance.now();
  const plan = planCoverage(vp);
  const buffer = prefetch ? planBuffer(vp, plan) : [];
  const now = Date.now();
  const lists: Incoming[] = [];
  const sources = new Set<string>();
  let failed = 0;
  let cached = 0;
  let fallbackBusy = false;
  let freshest = Infinity;

  const todo: Circle[] = [];
  const bufferTodo: Circle[] = [];
  const bufferKeys = new Set(buffer.map((c) => c.key));
  // Prefetch tiles (20i): refreshed rarely, served from their copy in between, and their failures are not shown.
  for (const c of buffer) {
    const hit = cache.get(c.key);
    if (hit && (now - hit.at < CIRCLE_TTL_MS || pollIndex % BUFFER_EVERY !== 0)) {
      if (now - hit.at < CIRCLE_STALE_OK_MS) {
        lists.push({ aircraft: aged(hit, now), source: hit.res.source, fresh: false });
        sources.add(hit.res.source);
      }
      continue;
    }
    bufferTodo.push(c);
  }
  plan.circles.forEach((c, index) => {
    const hit = cache.get(c.key);
    const serveCache = () => {
      if (!hit) return;
      if (hit.res.busy) fallbackBusy = true;
      freshest = Math.min(freshest, dataAge(hit, now));
      lists.push({ aircraft: aged(hit, now), source: hit.res.source, fresh: false });
      sources.add(hit.res.source);
      cached++;
    };
    if (hit && now - hit.at < CIRCLE_TTL_MS) {
      serveCache();
      return;
    }
    // Wide views only: far circles alternate. A skip is not a failure and still merges aged
    // positions. Zoomed-in tiles are few and small, so every one is fetched each poll.
    if (plan.tier === "wide" && !wideCircleDue(index, !!hit, pollIndex)) {
      serveCache();
      return;
    }
    todo.push(c);
  });
  todo.push(...bufferTodo);

  let next = 0;
  const worker = async (slot: number) => {
    await sleep(slot * STAGGER_MS);
    while (next < todo.length) {
      const c = todo[next++]!;
      const isBuffer = bufferKeys.has(c.key);
      let res: FeedResponse | null = null;
      let failure = "";
      try {
        res = await getAircraftFeed({ data: { lat: c.lat, lon: c.lon, radiusNm: c.radiusNm } });
      } catch (err) {
        res = null;
        failure = err instanceof Error ? err.message : "request failed";
      }
      if (res && !res.error) {
        if (res.busy && !isBuffer) fallbackBusy = true;
        if (!isBuffer) freshest = Math.min(freshest, res.ageMs ?? 0);
        cache.set(c.key, { at: Date.now(), res });
        lists.push({ aircraft: res.aircraft, source: res.source, fresh: true });
        sources.add(res.source);
      } else {
        if (!isBuffer) failed++;
        const message = res?.error || failure || "request failed";
        if (import.meta.env.DEV) {
          console.info(`[feed] circle ${c.key} failed: ${message}`);
        }
        const old = cache.get(c.key);
        if (old && Date.now() - old.at < CIRCLE_STALE_OK_MS) {
          if (!isBuffer) freshest = Math.min(freshest, dataAge(old, Date.now()));
          lists.push({ aircraft: aged(old, Date.now()), source: old.res.source, fresh: false });
        } else if (res?.aircraft.length) {
          lists.push({ aircraft: res.aircraft, source: res.source, fresh: false });
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, todo.length) }, (_, i) => worker(i)),
  );

  for (const [k, v] of cache) if (Date.now() - v.at > 2 * CIRCLE_STALE_OK_MS) cache.delete(k);

  const result = finishResult({
    lists,
    sources,
    circles: plan.circles.length,
    failed,
    fallbackBusy,
    freshest,
    partial: plan.partial,
    now: Date.now(),
  });
  const ms = Math.round(performance.now() - started);
  const gap = gapMs == null ? "n/a" : `${Math.round(gapMs)} ms`;
  if (import.meta.env.DEV) {
    console.info(
      `[feed] refresh: ${todo.length} request(s), ${cached} cached, ${failed} failed, ` +
        `${plan.circles.length}/${plan.totalNeeded} circle(s), ${ms} ms, gap: ${gap}, source: ${result.source ?? "none"}, ${result.aircraft.length} aircraft`,
    );
  }
  return result;
}

/** What a refresh (a poll, a pushed update, or a cache-only look) hands to `commit`. */
export type RefreshResult = FeedState & { ok: boolean; merged: MergedAircraft[] };

interface FinishInput {
  lists: Incoming[];
  sources: Set<string>;
  circles: number;
  failed: number;
  fallbackBusy: boolean;
  freshest: number;
  partial: boolean;
  now: number;
}

/** Merges the tiles' aircraft by ICAO hex (the freshest whole record wins) and works out the notices. */
function finishResult(i: FinishInput): RefreshResult {
  const byHex = new Map<string, MergedAircraft>();
  for (const list of i.lists) {
    for (const a of list.aircraft) {
      const stamped = { ...a, source: list.source };
      const prev = byHex.get(a.hex);
      if (!prev || pickFresherAircraft(prev.aircraft, stamped) !== prev.aircraft) {
        byHex.set(a.hex, { aircraft: stamped, fresh: list.fresh });
      }
    }
  }
  const merged = [...byHex.values()];
  const notices = resolveFeedNotices({
    circles: i.circles,
    failed: i.failed,
    fallbackBusy: i.fallbackBusy,
  });
  return {
    aircraft: merged.map((m) => m.aircraft),
    merged,
    source: [...i.sources].join(", ") || null,
    fetchedAt: i.failed === i.circles ? null : i.now,
    dataAgeMs: Number.isFinite(i.freshest) ? i.freshest : 0,
    error: notices.error,
    backup: notices.backup,
    areasMissing: notices.areasMissing,
    partial: i.partial,
    ok: i.failed === 0,
  };
}

/**
 * The aircraft the cache already holds for this view (and its prefetch tiles), with no request. Null when it holds
 * none. Shown at once when the view moves, so a pan lands on tiles that are already loaded (20i); the poll that
 * follows replaces it.
 */
function fromCache(
  vp: Viewport,
  cache: Map<string, CacheEntry>,
  prefetch: boolean,
  now: number,
): RefreshResult | null {
  const plan = planCoverage(vp);
  const lists: Incoming[] = [];
  const sources = new Set<string>();
  let freshest = Infinity;
  const circles = prefetch ? [...plan.circles, ...planBuffer(vp, plan)] : plan.circles;
  circles.forEach((c) => {
    const hit = cache.get(c.key);
    if (!hit || now - hit.at >= CIRCLE_STALE_OK_MS) return;
    freshest = Math.min(freshest, dataAge(hit, now));
    lists.push({ aircraft: aged(hit, now), source: hit.res.source, fresh: false });
    sources.add(hit.res.source);
  });
  if (!lists.length) return null;
  return finishResult({
    lists,
    sources,
    circles: plan.circles.length,
    failed: 0,
    fallbackBusy: false,
    freshest,
    partial: plan.partial,
    now,
  });
}

/**
 * The live aircraft for a map view. `pollMs` is the refresh interval: the battery saver passes a
 * longer one (see pollIntervalMs in local-settings.ts). A change applies from the next refresh.
 */
export function useAircraftFeed(
  viewport: Viewport | null,
  selectedHex: string | null,
  pollMs: number = POLL_MS,
) {
  const [state, setState] = useState<FeedState>({
    aircraft: [],
    source: null,
    fetchedAt: null,
    dataAgeMs: 0,
    error: null,
    backup: false,
    areasMissing: false,
    partial: false,
  });
  const [isFetching, setIsFetching] = useState(false);

  const vpRef = useRef(viewport);
  vpRef.current = viewport;
  const pollRef = useRef(pollMs);
  pollRef.current = pollMs;
  const cacheRef = useRef(new Map<string, CacheEntry>());
  const wakeRef = useRef<(() => void) | null>(null);
  const dirtyRef = useRef(false);
  const failuresRef = useRef(0);
  const emergencyRef = useRef<EmergencyMemory>({});
  const loggedEmergencyRef = useRef(new Set<string>());

  // Saved-data mode (a longer poll interval) turns off both prefetch and the pushed stream: they spend data and battery.
  const frugal = pollMs > POLL_NORMAL_MS;
  const livePush = useFlag("livepush");
  const prefetchRef = useRef(false);
  prefetchRef.current = !frugal;

  /** Turns a refresh into the hook's state. Used by polls, cache-only looks and pushed updates alike. */
  const commit = useCallback((r: RefreshResult, early = false) => {
    let aircraft = r.aircraft;
    if (r.fetchedAt != null) {
      const observedAt = Date.now();
      // A look at the cache has no new observations; keep what the emergency memory holds.
      if (!early) {
        emergencyRef.current = nextEmergencyMemory(
          emergencyRef.current,
          r.merged.map((m) => ({
            hex: m.aircraft.hex,
            squawk: m.aircraft.squawk,
            seenPos: m.aircraft.seenPos,
            freshlyFetched: m.fresh,
            observedAt,
          })),
        );
      }
      for (const m of r.merged) {
        const a = m.aircraft;
        if (!a.squawk || !isEmergency(a.squawk)) continue;
        const key = `${a.hex}:${a.squawk}`;
        if (loggedEmergencyRef.current.has(key)) continue;
        loggedEmergencyRef.current.add(key);
        if (import.meta.env.DEV) {
          console.info(
            `[emergency] hex=${a.hex} callsign=${a.callsign ?? ""} squawk=${a.squawk} source=${a.source ?? ""} seenPos=${a.seenPos} at=${new Date(observedAt).toISOString()}`,
          );
        }
      }
      aircraft = r.merged.map((m) => presentEmergency(m.aircraft, emergencyRef.current));
    }
    setState((prev) => ({
      // Every provider failed: keep the last good aircraft for a while, then clear them.
      aircraft:
        r.fetchedAt == null && prev.aircraft.length
          ? lastGoodUsable(prev.fetchedAt == null ? null : Date.now() - prev.fetchedAt)
            ? prev.aircraft
            : []
          : aircraft,
      source: r.source ?? prev.source,
      fetchedAt: r.fetchedAt ?? prev.fetchedAt,
      dataAgeMs: r.fetchedAt == null ? prev.dataAgeMs : r.dataAgeMs,
      error: r.error,
      backup: r.backup,
      areasMissing: r.areasMissing,
      partial: r.partial,
    }));
  }, []);

  // The tiles to watch on the pushed stream: those in view, then the prefetch tiles around them.
  const plan = viewport ? planCoverage(viewport) : null;
  const vpKey = plan ? plan.circles.map((c) => c.key).join("|") : "";
  const wishKey =
    viewport && plan
      ? `${vpKey}#${
          frugal
            ? ""
            : planBuffer(viewport, plan)
                .map((c) => c.key)
                .join("|")
        }`
      : "";
  const wishes = useMemo<StreamTileWish[]>(() => {
    if (!viewport || !plan) return [];
    return [
      ...plan.circles.map((c) => ({ ...c, buffer: false })),
      ...(frugal ? [] : planBuffer(viewport, plan)).map((c) => ({ ...c, buffer: true })),
    ];
    // The key says whether the tiles changed; the viewport object changes on every move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wishKey]);

  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const streamTilesRef = useRef<Map<string, StreamTileCopy> | null>(null);
  /** Builds the aircraft from the pushed tile copies and commits them, at most once per STREAM_COMMIT_MS. */
  const commitStream = useCallback(() => {
    commitTimerRef.current = undefined;
    const vp = vpRef.current;
    const tiles = streamTilesRef.current;
    if (!vp || !tiles || !tiles.size) return;
    const now = Date.now();
    const p = planCoverage(vp);
    const lists: Incoming[] = [];
    const sources = new Set<string>();
    let failed = 0;
    let fallbackBusy = false;
    let freshest = Infinity;
    const take = (c: Circle, inView: boolean) => {
      const t = tiles.get(c.key);
      const usable = !!t && t.loaded && now - t.dataAt < STREAM_STALE_MS;
      if (!usable || !t) {
        if (inView) failed++;
        return;
      }
      if (inView) {
        if (t.failed) failed++;
        if (t.busy) fallbackBusy = true;
        freshest = Math.min(freshest, now - t.dataAt + t.ageMs);
      }
      lists.push({
        aircraft: heldAircraft(t.held, now),
        source: t.source,
        fresh: t.dirty && !t.failed,
      });
      sources.add(t.source);
    };
    for (const c of p.circles) take(c, true);
    if (prefetchRef.current) for (const c of planBuffer(vp, p)) take(c, false);
    for (const t of tiles.values()) t.dirty = false;
    // Nothing to show. When every tile in view has failed this counts like a poll whose requests all failed, so the last
    // good aircraft are cleared on time. Tiles that have not answered yet (a new view) are not a failure.
    if (
      !lists.length &&
      !(streamServingRef.current() && p.circles.every((c) => tiles.get(c.key)?.failed))
    )
      return;
    commit(
      finishResult({
        lists,
        sources,
        circles: p.circles.length,
        failed,
        fallbackBusy,
        freshest,
        partial: p.partial,
        now,
      }),
    );
  }, [commit]);
  const scheduleStreamCommit = useCallback(() => {
    if (commitTimerRef.current === undefined) {
      commitTimerRef.current = setTimeout(commitStream, STREAM_COMMIT_MS);
    }
  }, [commitStream]);
  useEffect(() => () => clearTimeout(commitTimerRef.current), []);

  const stream = useFeedStream(
    wishes,
    livePush && !frugal && streamSupported() && !!viewport,
    scheduleStreamCommit,
  );
  streamTilesRef.current = stream.tilesRef.current;
  // True once the stream has delivered: from then on a reconnect (a pan changes the tiles) does not start polling.
  const everLiveRef = useRef(false);
  const streamStatusRef = stream.statusRef;
  /** The poll loop stays idle while the stream is serving the page. */
  const streamServingRef = useRef<() => boolean>(() => false);
  streamServingRef.current = () =>
    streamStatusRef.current === "live" ||
    (streamStatusRef.current === "connecting" && everLiveRef.current);
  useEffect(() => {
    if (stream.status === "live") everLiveRef.current = true;
    else if (stream.status === "failed" || stream.status === "off") {
      everLiveRef.current = false;
      // The stream stopped serving: poll right away instead of waiting out the interval.
      wakeRef.current?.();
    }
  }, [stream.status]);

  // One refresh at a time. A successful next start is aimed at POLL_MS after the previous start.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastStart = 0;
    let pollIndex = 0;
    /** When the next refresh is due. A hidden tab passes it without a refresh. */
    let dueAt = 0;
    (async () => {
      while (!cancelled) {
        const vp = vpRef.current;
        let didRefresh = false;
        let elapsed = 0;
        if (vp && !document.hidden && !streamServingRef.current()) {
          const startedAt = performance.now();
          const gapMs = lastStart ? startedAt - lastStart : null;
          lastStart = startedAt;
          const wasDirty = dirtyRef.current;
          dirtyRef.current = false;
          didRefresh = true;
          setIsFetching(true);
          // A view that moved shows what the cache already holds before the requests come back (20i).
          if (wasDirty && prefetchRef.current) {
            const early = fromCache(vp, cacheRef.current, true, Date.now());
            if (early) commit(early, true);
          }
          const r = await refreshCoverage(
            vp,
            cacheRef.current,
            gapMs,
            pollIndex,
            prefetchRef.current,
          );
          pollIndex += 1;
          elapsed = performance.now() - startedAt;
          if (cancelled) break;
          setIsFetching(false);
          failuresRef.current = r.ok ? 0 : failuresRef.current + 1;
          commit(r);
          if (dirtyRef.current && failuresRef.current === 0) continue;
        }
        const f = failuresRef.current;
        const poll = pollRef.current;
        const delay = f
          ? Math.min(MAX_BACKOFF_MS, poll * 2 ** f)
          : didRefresh
            ? Math.max(MIN_GAP_MS, poll - elapsed)
            : poll;
        if (didRefresh) dueAt = performance.now() + delay;
        await new Promise<void>((res) => {
          timer = setTimeout(res, delay);
          wakeRef.current = () => {
            clearTimeout(timer);
            res();
          };
        });
        wakeRef.current = null;
      }
    })();
    // Browsers slow the timers of a hidden tab down, so a returning visitor would look at old data for a while.
    // Only when a refresh is overdue: flipping tabs quickly keeps the normal pace, and a backoff still holds.
    const onVisibility = () => {
      if (!document.hidden && performance.now() >= dueAt) wakeRef.current?.();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      clearTimeout(timer);
      wakeRef.current?.();
    };
  }, [commit]);

  // The check above only runs when a poll finishes, and during an outage polls back off to a minute, so the last
  // good aircraft would stay up to a minute past their limit. A once-a-second check clears them on time.
  // Only while polls fail: a healthy feed that was paused (hidden tab) must keep its aircraft until the next poll.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden || failuresRef.current === 0) return;
      setState((prev) =>
        prev.aircraft.length &&
        prev.fetchedAt != null &&
        !lastGoodUsable(Date.now() - prev.fetchedAt)
          ? { ...prev, aircraft: [] }
          : prev,
      );
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  // A new viewport refreshes right away (unless we're backing off a busy provider).
  useEffect(() => {
    if (!vpKey) return;
    dirtyRef.current = true;
    // Pushed tiles already held (the prefetch ring) cover the new view at once; the stream adds the rest.
    if (streamServingRef.current()) commitStream();
    if (failuresRef.current === 0) wakeRef.current?.();
  }, [vpKey, commitStream]);

  const hasFeed = state.fetchedAt != null;
  const inFeed = !!selectedHex && state.aircraft.some((a) => a.hex === selectedHex);
  const selectedQuery = useQuery({
    ...selectedLookup(selectedHex),
    enabled: !!selectedHex && hasFeed && !inFeed,
    refetchInterval: Math.max(pollMs, FOLLOW_POLL_MS),
    // An aircraft that leaves and enters the view is not looked up again each time.
    staleTime: FOLLOW_POLL_MS,
    refetchOnWindowFocus: false,
  });

  const aircraft = useMemo<Aircraft[]>(() => {
    const list = state.aircraft;
    if (!selectedHex || inFeed) return list;
    const extra = selectedQuery.data?.aircraft.find((a) => a.hex === selectedHex);
    const ageMs = Math.max(0, Date.now() - selectedQuery.dataUpdatedAt);
    if (!extra || ageMs > FOLLOW_KEEP_MS) return list;
    // Aged like a copied tile, so the map does not take an old position for a new one.
    const aged = { ...extra, seenPos: extra.seenPos + ageMs / 1000 };
    return [...list, presentEmergency(aged, emergencyRef.current)];
  }, [state.aircraft, selectedHex, inFeed, selectedQuery.data, selectedQuery.dataUpdatedAt]);

  // Position history for trails, accumulated from every poll: every point for the selected aircraft, a thinned one for
  // the others, so that a click shows where the aircraft came from straight away.
  const historyRef = useRef(new Map<string, TrailPoint[]>());
  const [historyVersion, setHistoryVersion] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const h = historyRef.current;
    for (const a of aircraft) {
      const pts = h.get(a.hex) ?? [];
      const last = pts[pts.length - 1];
      if (!last || Math.abs(last.lat - a.lat) > 1e-5 || Math.abs(last.lon - a.lon) > 1e-5) {
        const point: TrailPoint = {
          lat: a.lat,
          lon: a.lon,
          altFt: a.altFt,
          onGround: a.onGround,
          t: now,
          st: now - a.seenPos * 1000,
          gs: a.gs,
          vRate: a.vRate,
        };
        const selected = a.hex === selectedHex;
        const before = pts[pts.length - 2];
        if (!selected && last && before && last.t - before.t < TRAIL_THIN_MS) {
          pts[pts.length - 1] = point;
        } else {
          // One in, one out at the limit, so a trail that was selected before is not cut back.
          pts.push(point);
          if (pts.length > (selected ? MAX_TRAIL_POINTS : MAX_THIN_TRAIL_POINTS)) pts.shift();
        }
        h.set(a.hex, pts);
      }
    }
    for (const [hex, pts] of h) {
      const lastPt = pts[pts.length - 1];
      if (!lastPt || now - lastPt.t > FORGET_AFTER_MS) h.delete(hex);
    }
    setHistoryVersion((v) => v + 1);
  }, [aircraft, selectedHex]);

  const trail = useMemo(
    () => (selectedHex ? [...(historyRef.current.get(selectedHex) ?? [])] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedHex, historyVersion],
  );

  return {
    aircraft,
    trail,
    fetchedAt: state.fetchedAt,
    dataAgeMs: state.dataAgeMs,
    source: state.source,
    error: state.error,
    backup: state.backup,
    areasMissing: state.areasMissing,
    partial: state.partial,
    isFetching,
  };
}

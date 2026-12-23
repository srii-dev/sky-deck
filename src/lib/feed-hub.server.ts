import type { FeedResponse } from "./aircraft";
import {
  loadFeedCached,
  searchAircraftCached,
  searchUnavailable,
  type LookupKind,
  type SearchResult,
} from "./adsb-sources";
import {
  createTimerStreamHub,
  parseStreamTiles,
  type FeedStreamHub,
  type StreamTile,
} from "./feed-stream";

/*
 * Route feed loads through the shared FeedHub Durable Object (src/server/feed-hub.ts) when the Worker has the
 * FEED_HUB binding. Without it (dev server, tests, the CI worker build) or when the call fails, the feed is
 * loaded in this instance as before, so a Durable Object problem never takes the map down.
 */

interface FeedHubStub {
  load(lat: number, lon: number, radiusNm: number): Promise<FeedResponse>;
  search(q: string, kind: LookupKind): Promise<SearchResult>;
  fetch?(request: Request): Promise<Response>;
}
interface FeedHubNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): FeedHubStub;
}

/** One object for the whole site: every visitor shares its cache and request budget. */
const HUB_NAME = "global";

function feedHub(): FeedHubStub | null {
  // Nitro's Cloudflare entry puts the Worker env (bindings included) here on every request.
  const ns = (globalThis as { __env__?: { FEED_HUB?: FeedHubNamespace } }).__env__?.FEED_HUB;
  if (!ns || typeof ns.idFromName !== "function") return null;
  return ns.get(ns.idFromName(HUB_NAME));
}

export async function loadFeedShared(
  lat: number,
  lon: number,
  radiusNm: number,
  local: typeof loadFeedCached = loadFeedCached,
): Promise<FeedResponse> {
  const hub = feedHub();
  if (hub) {
    try {
      return await hub.load(lat, lon, radiusNm);
    } catch {
      // Fall back to this instance; the next request tries the shared object again.
    }
  }
  return local(lat, lon, radiusNm);
}

/**
 * Aircraft lookups go through the same object, so they count against the same adsb.lol key allowance as the map. When
 * the object fails there is no local lookup: this instance has its own empty counter and could overspend the key.
 */
export async function searchShared(
  q: string,
  kind: LookupKind,
  local: typeof searchAircraftCached = searchAircraftCached,
): Promise<SearchResult> {
  const hub = feedHub();
  if (!hub) return local(q, kind);
  try {
    return await hub.search(q, kind);
  } catch {
    return searchUnavailable();
  }
}

let localStream: FeedStreamHub | null = null;

/** FEED_PUSH=off (a Worker variable) switches the stream off; browsers then poll as before. */
export function feedPushOff(env: Record<string, string | undefined> = process.env): boolean {
  return (env["FEED_PUSH"] ?? "").trim().toLowerCase() === "off";
}

/** The query the object gets: the checked tiles and the visitor key, nothing else from the browser's query. */
function internalQuery(tiles: readonly StreamTile[], owner: string | undefined): string {
  const q = new URLSearchParams();
  for (const t of tiles) q.append(t.buffer ? "p" : "c", t.key);
  if (owner) q.set("o", owner);
  return q.toString();
}

const noStore = { "Cache-Control": "no-store" };

/**
 * The pushed feed (20e): a server-sent event stream for the tiles in the query (`c` in view, `p` prefetch). It comes
 * from the FeedHub object when the Worker has it, so every visitor shares one refresh per tile. Without the binding
 * or when the object fails, this instance answers from its own hub, as `loadFeedShared` does for single loads.
 * Answers 400 for a malformed query and 503 when the hub is full; the browser then keeps polling.
 */
export async function openFeedStream(request: Request, owner?: string): Promise<Response> {
  const url = new URL(request.url);
  const tiles = parseStreamTiles(url.searchParams);
  if (!tiles) return new Response(null, { status: 400, headers: noStore });
  const hub = feedHub();
  if (hub?.fetch) {
    try {
      const res = await hub.fetch(
        new Request(`https://feed-hub.internal/stream?${internalQuery(tiles, owner)}`, {
          signal: request.signal,
        }),
      );
      if (res.ok || res.status === 503) return res;
    } catch {
      // Fall back to this instance.
    }
  }
  localStream ??= createTimerStreamHub((lat, lon, r) => loadFeedCached(lat, lon, r));
  return (
    localStream.open(tiles, request.signal, owner) ??
    new Response(null, { status: 503, headers: { "Retry-After": "30", ...noStore } })
  );
}

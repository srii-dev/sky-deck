// Server-side push of the live feed (dev-plan 20e, 20f). Server only: it is used by the FeedHub Durable Object
// (src/server/feed-hub.ts) and, without that binding (dev server, tests), by one in-process copy.
//
// One hub keeps one state per tile that at least one visitor watches. A tick refreshes each watched tile through the
// same loader the polling path uses (loadFeedCached, so the cache, provider pacing, refresh budget and key quota all
// still apply), compares the answer with the tile's previous one (feed-delta.ts), and writes only the changes to every
// open stream that watches the tile. The work is per tile, not per visitor: a thousand visitors on the same tile cost
// one refresh and one comparison per tick.
//
// The hub does not own a timer. It asks its driver (`schedule`) for the next `tick()`: in the FeedHub Durable Object
// that is an alarm, so every tick is a fresh invocation with its own subrequest and CPU allowance (the Workers Free
// plan allows 50 outside requests per invocation, and a tick loop inside the stream's own request would run out);
// without the binding it is a plain timer.
import type { FeedResponse } from "./aircraft";
import { diffTile, snapshotRows, type TileMessage, type TileState } from "./feed-delta";
import { snapFeedCircle } from "./adsb-sources";

/** A tile is refreshed this often while someone watches it. A little over the 5 s server cache, so a tick is not a hit. */
export const TICK_MS = 5500;
/** Prefetch tiles around the view (20i) are refreshed this many times less often. */
export const BUFFER_EVERY = 3;
/** A tick may start this early and still count as the tile's turn. */
const TICK_SLACK_MS = 300;
/** Fewest ms between two ticks. */
const MIN_NEXT_MS = 250;
/** A silent stream gets a comment line so proxies keep it open. */
const PING_MS = 20_000;
/** A stream is closed after this long; the browser reconnects and gets a fresh full copy (also picks up new deploys). */
export const MAX_STREAM_MS = 15 * 60 * 1000;
/** A tile nobody watches is forgotten after this long (checked once per tick). */
const IDLE_TILE_MS = 30_000;
/**
 * A copy older than this is not handed to a new stream; the browser drops it at the same age. No tick runs while nobody
 * watches, so a tile left over from the last visitor can be any age, and during an outage a watched one can be too.
 */
const SNAPSHOT_MAX_MS = 45_000;
export const MAX_TILES_PER_STREAM = 9;
export const MAX_STREAMS = 2000;
/** Streams one visitor (one address) may hold open at once: a few tabs, not a script. */
export const MAX_STREAMS_PER_VISITOR = 4;
/**
 * Distinct tiles the hub refreshes at once. A crowd of 1,000 visitors needed about 125 (`feed-load.test.ts`); a client
 * that names arbitrary tiles can not make the hub spend the provider budget on more than this many.
 */
export const MAX_ACTIVE_TILES = 400;
/** A stream whose queue stays over this many bytes for a few messages in a row is closed (slow client). */
const QUEUE_BYTES = 256 * 1024;
const SLOW_STRIKES = 3;
const CONCURRENT_LOADS = 3;

export interface StreamTile {
  /** The tile key exactly as the browser sent it; messages carry it back. */
  key: string;
  lat: number;
  lon: number;
  radiusNm: number;
  /** A prefetch tile around the view: refreshed less often. */
  buffer: boolean;
}

/** `lat,lon,radius` as the browser's planner writes it (src/lib/coverage.ts). */
const KEY_RE = /^(-?\d{1,3}(?:\.\d{1,6})?),(-?\d{1,3}(?:\.\d{1,6})?),(\d{1,3})$/;

export function parseTileKey(key: string, buffer: boolean): StreamTile | null {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  const radiusNm = Number(m[3]);
  if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180 && radiusNm >= 1 && radiusNm <= 250))
    return null;
  return { key, lat, lon, radiusNm, buffer };
}

/** Reads `c` (tiles in view) and `p` (prefetch tiles) from the query. Null when anything is malformed or over the limit. */
export function parseStreamTiles(params: URLSearchParams): StreamTile[] | null {
  const tiles: StreamTile[] = [];
  const seen = new Set<string>();
  for (const [name, buffer] of [
    ["c", false],
    ["p", true],
  ] as const) {
    for (const key of params.getAll(name)) {
      const tile = parseTileKey(key, buffer);
      if (!tile) return null;
      if (seen.has(key)) continue;
      seen.add(key);
      tiles.push(tile);
    }
  }
  if (tiles.length === 0 || tiles.length > MAX_TILES_PER_STREAM) return null;
  return tiles;
}

interface Subscriber {
  id: number;
  owner: string | undefined;
  /** Snapped tile key to the key this browser uses for it. */
  names: Map<string, string>;
  /** Snapped tile keys whose full copy this browser already has. */
  have: Set<string>;
  /** Snapped tile keys this browser watches in its view (the others are prefetch tiles). */
  view: Set<string>;
  send: (chunk: string) => boolean;
  close: () => void;
  openedAt: number;
  lastSentAt: number;
}

interface Tile {
  /** The snapped key, which is the cache key of the loader. */
  key: string;
  lat: number;
  lon: number;
  radiusNm: number;
  subs: Set<Subscriber>;
  state: TileState;
  /** A full answer has been compared at least once. */
  loaded: boolean;
  loading: boolean;
  lastStartAt: number;
  /** When the last good answer came. */
  goodAt: number;
  /** Ticks since a prefetch-only tile was last refreshed. */
  skips: number;
  /** The last message's provider details, for snapshots. */
  source: string;
  ageMs: number;
  busy: boolean;
  /** The last answer was an error. */
  failed: boolean;
  emptyAt: number;
}

export interface FeedStreamDeps {
  load: (lat: number, lon: number, radiusNm: number) => Promise<FeedResponse>;
  now?: () => number;
  /** Arranges for `tick()` to be called in `ms` ms, replacing any call already arranged. */
  schedule?: (ms: number) => void;
  /** Cancels the arranged call. */
  unschedule?: () => void;
  maxStreams?: number;
  maxPerVisitor?: number;
  maxTiles?: number;
}

const encoder = new TextEncoder();

export class FeedStreamHub {
  private readonly load: FeedStreamDeps["load"];
  private readonly now: () => number;
  private readonly schedule: (ms: number) => void;
  private readonly unschedule: () => void;
  private readonly maxStreams: number;
  private readonly maxPerVisitor: number;
  private readonly maxTiles: number;
  /** Open streams per visitor key, in memory only. */
  private readonly perOwner = new Map<string, number>();
  private readonly tiles = new Map<string, Tile>();
  private readonly subs = new Set<Subscriber>();
  private ticking = false;
  private again = false;
  /** A tick is arranged with the driver. */
  private armed = false;
  /** A stream opened on a tile nobody has loaded yet since the running pass began. */
  private loadWanted = false;
  private nextId = 1;
  private active = 0;
  private waiting: Array<() => void> = [];

  constructor(deps: FeedStreamDeps) {
    this.load = deps.load;
    this.now = deps.now ?? Date.now;
    this.schedule = deps.schedule ?? (() => undefined);
    this.unschedule = deps.unschedule ?? (() => undefined);
    this.maxStreams = deps.maxStreams ?? MAX_STREAMS;
    this.maxPerVisitor = deps.maxPerVisitor ?? MAX_STREAMS_PER_VISITOR;
    this.maxTiles = deps.maxTiles ?? MAX_ACTIVE_TILES;
  }

  get streamCount(): number {
    return this.subs.size;
  }

  get tileCount(): number {
    return this.tiles.size;
  }

  /**
   * Opens a stream of server-sent events for these tiles. Null when the hub is full, the visitor (`owner`, the key the
   * route made from the request) already holds its share of streams, or the tiles would take it past its tile limit.
   */
  open(tiles: readonly StreamTile[], signal?: AbortSignal, owner?: string): Response | null {
    if (this.subs.size >= this.maxStreams) return null;
    if (owner && (this.perOwner.get(owner) ?? 0) >= this.maxPerVisitor) return null;
    let fresh = 0;
    for (const t of tiles) {
      const snapped = snapFeedCircle(t.lat, t.lon, t.radiusNm);
      const live = this.tiles.get(`${snapped.lat},${snapped.lon},${snapped.radiusNm}`);
      if (!live || live.subs.size === 0) fresh++;
    }
    if (fresh > 0) {
      let active = 0;
      for (const tile of this.tiles.values()) if (tile.subs.size > 0) active++;
      if (active + fresh > this.maxTiles) return null;
    }
    if (owner) this.perOwner.set(owner, (this.perOwner.get(owner) ?? 0) + 1);
    const now = this.now();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let slow = 0;
    const sub: Subscriber = {
      id: this.nextId++,
      owner,
      names: new Map(),
      have: new Set(),
      view: new Set(),
      openedAt: now,
      lastSentAt: now,
      send: (chunk) => {
        try {
          const room = controller.desiredSize;
          if (room !== null && room < 0) {
            if (++slow >= SLOW_STRIKES) return false;
          } else {
            slow = 0;
          }
          controller.enqueue(encoder.encode(chunk));
          sub.lastSentAt = this.now();
          return true;
        } catch {
          return false;
        }
      },
      close: () => {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      },
    };
    const stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          controller = c;
        },
        cancel: () => this.drop(sub),
      },
      new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_BYTES }),
    );
    let needsLoad = false;
    for (const t of tiles) {
      const snapped = snapFeedCircle(t.lat, t.lon, t.radiusNm);
      const key = `${snapped.lat},${snapped.lon},${snapped.radiusNm}`;
      if (sub.names.has(key)) continue;
      sub.names.set(key, t.key);
      let tile = this.tiles.get(key);
      if (!tile) {
        tile = {
          key,
          ...snapped,
          subs: new Set(),
          state: new Map(),
          loaded: false,
          loading: false,
          lastStartAt: -Infinity,
          goodAt: 0,
          skips: 0,
          source: "",
          ageMs: 0,
          busy: false,
          failed: false,
          emptyAt: 0,
        };
        this.tiles.set(key, tile);
      }
      tile.subs.add(sub);
      // Counted as never loaded: it is refreshed now and every watcher then gets a full copy.
      if (now - tile.goodAt > SNAPSHOT_MAX_MS) tile.loaded = false;
      if (!tile.loaded) needsLoad = true;
      if (!t.buffer) sub.view.add(key);
    }
    this.subs.add(sub);
    // The browser reconnects by itself after 3 s if the stream ends; "retry" sets that wait.
    sub.send(`retry: 3000\nevent: hello\ndata: {"tick":${TICK_MS}}\n\n`);
    for (const tile of this.tiles.values())
      if (tile.subs.has(sub) && tile.loaded) this.snapshot(tile, sub);
    if (signal) {
      if (signal.aborted) this.drop(sub);
      else signal.addEventListener("abort", () => this.drop(sub), { once: true });
    }
    // A tile nobody has loaded yet is loaded now rather than at the next tick.
    if (needsLoad) this.loadWanted = true;
    if (needsLoad || !this.armed) this.arm(0);
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  private drop(sub: Subscriber): void {
    if (!this.subs.delete(sub)) return;
    if (sub.owner) {
      const left = (this.perOwner.get(sub.owner) ?? 1) - 1;
      if (left > 0) this.perOwner.set(sub.owner, left);
      else this.perOwner.delete(sub.owner);
    }
    sub.close();
    const now = this.now();
    for (const key of sub.names.keys()) {
      const tile = this.tiles.get(key);
      if (!tile) continue;
      tile.subs.delete(sub);
      if (tile.subs.size === 0) tile.emptyAt = now;
    }
    if (this.subs.size === 0) {
      this.armed = false;
      this.unschedule();
    }
  }

  private arm(ms: number): void {
    this.armed = true;
    this.schedule(ms);
  }

  /**
   * One pass, called by the driver: closes old streams, sends pings, refreshes every tile that is due (once for all
   * the streams that watch it) and forgets idle tiles. Arranges the next pass while any stream is open.
   */
  async tick(): Promise<void> {
    if (this.ticking) {
      // An extra call while a pass is running (a stream opened): run again as soon as this one ends.
      this.again = true;
      return;
    }
    this.ticking = true;
    this.armed = false;
    this.loadWanted = false;
    const started = this.now();
    try {
      for (const sub of [...this.subs]) {
        if (started - sub.openedAt > MAX_STREAM_MS) this.drop(sub);
        else if (started - sub.lastSentAt > PING_MS && !sub.send(": ping\n\n")) this.drop(sub);
      }
      const due: Tile[] = [];
      for (const [key, tile] of this.tiles) {
        if (tile.subs.size === 0) {
          if (started - tile.emptyAt > IDLE_TILE_MS) this.tiles.delete(key);
          continue;
        }
        if (tile.loading || started - tile.lastStartAt < TICK_MS - TICK_SLACK_MS) continue;
        // A prefetch tile waits a few ticks, unless somebody also watches it in their view.
        if (tile.loaded) {
          let inView = false;
          for (const sub of tile.subs) if (sub.view.has(key)) inView = true;
          if (!inView && ++tile.skips < BUFFER_EVERY) continue;
        }
        tile.skips = 0;
        due.push(tile);
      }
      await Promise.all(due.map((tile) => this.refresh(tile)));
    } catch {
      // A failed pass must not stop the next one.
    } finally {
      this.ticking = false;
    }
    if (this.subs.size === 0) {
      this.again = false;
      return;
    }
    const wait =
      this.again || this.loadWanted ? 0 : Math.max(MIN_NEXT_MS, TICK_MS - (this.now() - started));
    this.again = false;
    this.loadWanted = false;
    this.arm(wait);
  }

  private async slot(): Promise<void> {
    if (this.active >= CONCURRENT_LOADS) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }

  private async refresh(tile: Tile): Promise<void> {
    tile.loading = true;
    tile.lastStartAt = this.now();
    let res: FeedResponse | null = null;
    await this.slot();
    try {
      res = await this.load(tile.lat, tile.lon, tile.radiusNm);
    } catch {
      res = null;
    } finally {
      this.release();
      tile.loading = false;
    }
    if (tile.subs.size === 0) return;
    const now = this.now();
    if (!res || res.error) {
      tile.failed = true;
      this.broadcast(tile, {
        t: now,
        e: res?.error ?? "request failed",
        ...(res?.busy ? { b: 1 } : {}),
      });
      return;
    }
    tile.failed = false;
    const diff = diffTile(tile.state, res.aircraft, now);
    const hadBase = tile.loaded;
    tile.state = diff.next;
    tile.loaded = true;
    tile.goodAt = now;
    tile.source = res.source;
    tile.ageMs = Math.round(res.ageMs ?? 0);
    tile.busy = !!res.busy;
    const meta: Omit<TileMessage, "k"> = {
      t: now,
      s: res.source,
      ...(tile.ageMs ? { a: tile.ageMs } : {}),
      ...(res.busy ? { b: 1 as const } : {}),
    };
    // Watchers that already have the tile get the changes; the others get everything.
    const delta: Omit<TileMessage, "k"> = {
      ...meta,
      ...(diff.n.length ? { n: diff.n } : {}),
      ...(diff.u.length ? { u: diff.u } : {}),
      ...(diff.d.length ? { d: diff.d } : {}),
    };
    if (!hadBase) {
      for (const sub of tile.subs) this.snapshot(tile, sub);
    } else {
      this.broadcast(tile, delta, true);
    }
  }

  /** Sends one tile message to every watcher; a watcher without the full copy yet gets the full copy instead. */
  private broadcast(tile: Tile, body: Omit<TileMessage, "k">, wantsBase = false): void {
    const json = JSON.stringify(body);
    // The key goes in front per watcher, so the body is written once for all of them.
    const tail = json.slice(1);
    for (const sub of [...tile.subs]) {
      if (wantsBase && !sub.have.has(tile.key)) {
        this.snapshot(tile, sub);
        continue;
      }
      const name = sub.names.get(tile.key);
      if (name === undefined) continue;
      const frame = `event: tile\ndata: {"k":${JSON.stringify(name)}${tail === "}" ? "}" : "," + tail}\n\n`;
      if (!sub.send(frame)) this.drop(sub);
    }
  }

  private snapshot(tile: Tile, sub: Subscriber): void {
    const name = sub.names.get(tile.key);
    if (name === undefined) return;
    const now = this.now();
    const msg: TileMessage = {
      k: name,
      t: now,
      s: tile.source,
      f: 1,
      n: snapshotRows(tile.state, now),
      ...(tile.ageMs ? { a: tile.ageMs } : {}),
      ...(tile.busy ? { b: 1 as const } : {}),
    };
    if (!sub.send(`event: tile\ndata: ${JSON.stringify(msg)}\n\n`)) this.drop(sub);
    else sub.have.add(tile.key);
  }
}

/**
 * A hub driven by a plain timer, for a server without the Durable Object (dev server, tests, CI). The Durable Object
 * drives its hub with alarms instead (src/server/feed-hub.ts).
 */
export function createTimerStreamHub(load: FeedStreamDeps["load"]): FeedStreamHub {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hub: FeedStreamHub = new FeedStreamHub({
    load,
    schedule: (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => void hub.tick(), ms);
    },
    unschedule: () => clearTimeout(timer),
  });
  return hub;
}

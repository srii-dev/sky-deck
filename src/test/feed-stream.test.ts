import { describe, expect, it, vi } from "vitest";

import type { Aircraft, FeedResponse } from "@/lib/aircraft";
import {
  BUFFER_EVERY,
  FeedStreamHub,
  MAX_STREAM_MS,
  MAX_TILES_PER_STREAM,
  parseStreamTiles,
  parseTileKey,
  TICK_MS,
} from "@/lib/feed-stream";

function plane(hex: string, over: Partial<Aircraft> = {}): Aircraft {
  return {
    hex,
    callsign: null,
    registration: null,
    type: null,
    description: null,
    operator: null,
    lat: 40,
    lon: -74,
    altFt: 10000,
    onGround: false,
    gs: 300,
    track: 90,
    vRate: 0,
    squawk: null,
    category: null,
    kind: "narrowbody",
    kindLabel: "Large jet",
    seenPos: 1,
    ...over,
  };
}

const answer = (aircraft: Aircraft[], over: Partial<FeedResponse> = {}): FeedResponse => ({
  aircraft,
  source: "adsb.lol",
  fetchedAt: 0,
  ...over,
});

interface Event {
  event: string;
  data: Record<string, unknown>;
}

/** Reads a stream into a list of events as they arrive. */
function collect(res: Response) {
  const events: Event[] = [];
  const raw: string[] = [];
  const decoder = new TextDecoder();
  const reader = res.body!.getReader();
  let done = false;
  void (async () => {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      const text = decoder.decode(r.value);
      raw.push(text);
      for (const block of text.split("\n\n")) {
        const ev = /^event: (.+)$/m.exec(block);
        const data = /^data: (.+)$/m.exec(block);
        if (ev && data) events.push({ event: ev[1]!, data: JSON.parse(data[1]!) });
      }
    }
    done = true;
  })();
  return {
    events,
    raw,
    tiles: () => events.filter((e) => e.event === "tile").map((e) => e.data),
    get done() {
      return done;
    },
    cancel: () => reader.cancel(),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(load: (lat: number, lon: number, r: number) => Promise<FeedResponse>) {
  let now = 1_800_000_000_000;
  const scheduled: number[] = [];
  const hub = new FeedStreamHub({
    load,
    now: () => now,
    schedule: (ms) => scheduled.push(ms),
    unschedule: () => scheduled.push(-1),
  });
  return {
    hub,
    scheduled,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

const tile = (key: string, buffer = false) => parseTileKey(key, buffer)!;

describe("parseStreamTiles", () => {
  it("reads in-view and prefetch tiles and rejects anything malformed", () => {
    const ok = parseStreamTiles(
      new URLSearchParams("c=40.7,-74,100&c=41.5,-74,100&p=39.9,-74,100"),
    );
    expect(ok?.map((t) => [t.key, t.buffer])).toEqual([
      ["40.7,-74,100", false],
      ["41.5,-74,100", false],
      ["39.9,-74,100", true],
    ]);
    expect(parseStreamTiles(new URLSearchParams(""))).toBeNull();
    expect(parseStreamTiles(new URLSearchParams("c=40.7,-74"))).toBeNull();
    expect(parseStreamTiles(new URLSearchParams("c=40.7,-74,300"))).toBeNull();
    expect(parseStreamTiles(new URLSearchParams("c=95,-74,100"))).toBeNull();
    expect(parseStreamTiles(new URLSearchParams("c=1,2,3;DROP"))).toBeNull();
    const many = Array.from({ length: MAX_TILES_PER_STREAM + 1 }, (_, i) => `c=${i},0,100`).join(
      "&",
    );
    expect(parseStreamTiles(new URLSearchParams(many))).toBeNull();
  });

  it("counts a repeated tile once", () => {
    expect(parseStreamTiles(new URLSearchParams("c=40,-74,100&c=40,-74,100"))).toHaveLength(1);
  });
});

describe("FeedStreamHub", () => {
  it("sends the full tile first, then only what changed", async () => {
    const load = vi
      .fn<(a: number, b: number, c: number) => Promise<FeedResponse>>()
      .mockResolvedValueOnce(answer([plane("aaa111"), plane("bbb222")]))
      .mockResolvedValueOnce(
        answer([plane("aaa111", { seenPos: 6.5 }), plane("bbb222", { lat: 41, seenPos: 0.5 })]),
      )
      .mockResolvedValueOnce(answer([plane("bbb222", { lat: 41, seenPos: 6 })]));
    const t = setup(load);
    const c = collect(t.hub.open([tile("40.7,-74,100")])!);
    await t.hub.tick();
    await flush();
    expect(c.events[0]!.event).toBe("hello");
    const first = c.tiles()[0]!;
    expect(first).toMatchObject({ k: "40.7,-74,100", f: 1, s: "adsb.lol" });
    expect(first["n"]).toHaveLength(2);

    t.advance(TICK_MS);
    await t.hub.tick();
    await flush();
    const second = c.tiles()[1]!;
    expect(second["f"]).toBeUndefined();
    expect(second["n"]).toBeUndefined();
    expect(second["u"]).toHaveLength(1);
    expect((second["u"] as unknown[][])[0]![0]).toBe("bbb222");

    t.advance(TICK_MS);
    await t.hub.tick();
    await flush();
    expect(c.tiles()[2]!["d"]).toEqual(["aaa111"]);
    await c.cancel();
  });

  it("refreshes a tile once for any number of streams and gives a late stream a full copy", async () => {
    const load = vi.fn(async () => answer([plane("aaa111")]));
    const t = setup(load);
    const a = collect(t.hub.open([tile("40.7,-74,100")])!);
    const b = collect(t.hub.open([tile("40.7,-74,100")])!);
    await t.hub.tick();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(a.tiles()).toHaveLength(1);
    expect(b.tiles()).toHaveLength(1);

    t.advance(TICK_MS);
    const late = collect(t.hub.open([tile("40.7,-74,100")])!);
    await flush();
    // The new stream is served from the tile's saved copy, without a request.
    expect(load).toHaveBeenCalledTimes(1);
    expect(late.tiles()[0]).toMatchObject({ f: 1 });
    expect((late.tiles()[0]!["n"] as unknown[]).length).toBe(1);
    // The old copy of aircraft is aged to the time of the snapshot.
    expect((late.tiles()[0]!["n"] as unknown[][])[0]![19]).toBeCloseTo(1 + TICK_MS / 1000, 1);

    await t.hub.tick();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(a.tiles()).toHaveLength(2);
    expect(late.tiles()).toHaveLength(2);
    expect(late.tiles()[1]!["f"]).toBeUndefined();
    await Promise.all([a.cancel(), b.cancel(), late.cancel()]);
  });

  it("uses the browser's own key in the message even when the server snaps the tile", async () => {
    const load = vi.fn(async () => answer([plane("aaa111")]));
    const t = setup(load);
    const c = collect(t.hub.open([tile("40.711,-74.012,98")])!);
    await t.hub.tick();
    await flush();
    expect(load).toHaveBeenCalledWith(40.7, -74.0, 100);
    expect(c.tiles()[0]!["k"]).toBe("40.711,-74.012,98");
    await c.cancel();
  });

  it("refreshes tiles around the view less often", async () => {
    const load = vi.fn(async () => answer([plane("aaa111")]));
    const t = setup(load);
    const c = collect(t.hub.open([tile("40,-74,100"), tile("41,-74,100", true)])!);
    await t.hub.tick();
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    for (let i = 1; i < BUFFER_EVERY; i++) {
      t.advance(TICK_MS);
      await t.hub.tick();
      await flush();
    }
    // Two more ticks: the tile in view was refreshed each time, the prefetch tile not yet.
    expect(load).toHaveBeenCalledTimes(2 + (BUFFER_EVERY - 1));
    t.advance(TICK_MS);
    await t.hub.tick();
    await flush();
    expect(load).toHaveBeenCalledTimes(2 + BUFFER_EVERY + 1);
    await c.cancel();
  });

  it("reports a failed refresh without losing the tile and retries on the next tick", async () => {
    const load = vi
      .fn<(a: number, b: number, c: number) => Promise<FeedResponse>>()
      .mockResolvedValueOnce(answer([plane("aaa111")]))
      .mockResolvedValueOnce(answer([], { error: "busy", busy: true }))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(answer([plane("aaa111", { seenPos: 17 })]));
    const t = setup(load);
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    for (let i = 0; i < 4; i++) {
      await t.hub.tick();
      await flush();
      t.advance(TICK_MS);
    }
    const tiles = c.tiles();
    expect(tiles[1]).toMatchObject({ e: "busy", b: 1 });
    expect(tiles[2]).toMatchObject({ e: "request failed" });
    expect(tiles[3]!["e"]).toBeUndefined();
    expect(tiles[3]!["n"]).toBeUndefined();
    await c.cancel();
  });

  it("stops its loop and forgets a tile when the last stream closes", async () => {
    const load = vi.fn(async () => answer([plane("aaa111")]));
    const t = setup(load);
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    await t.hub.tick();
    await flush();
    expect(t.hub.streamCount).toBe(1);
    await c.cancel();
    await flush();
    expect(t.hub.streamCount).toBe(0);
    t.advance(60_000);
    await t.hub.tick();
    expect(t.hub.tileCount).toBe(0);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not hand a visitor the copy left over from long before, and loads all its tiles at once", async () => {
    const load = vi.fn(async () => answer([plane("old111")]));
    const t = setup(load);
    const tiles = [tile("40,-74,100"), tile("41,-74,100", true)];
    const first = collect(t.hub.open(tiles)!);
    await t.hub.tick();
    await flush();
    await first.cancel();
    await flush();

    // Nobody watches, so no tick runs to forget the tiles.
    t.advance(60 * 60_000);
    load.mockResolvedValue(answer([plane("new222")]));
    const next = collect(t.hub.open(tiles)!);
    await flush();
    expect(next.tiles()).toEqual([]);
    expect(t.scheduled[t.scheduled.length - 1]).toBe(0);
    await t.hub.tick();
    await flush();
    // The prefetch tile does not wait for its third tick either.
    expect(load).toHaveBeenCalledTimes(4);
    expect(next.tiles()).toHaveLength(2);
    for (const msg of next.tiles()) {
      expect(msg["f"]).toBe(1);
      expect((msg["n"] as unknown[][]).map((r) => r[0])).toEqual(["new222"]);
    }
    await next.cancel();
  });

  it("gives a stream opened in a long outage no old copy, and everyone a full one after it", async () => {
    const load = vi.fn(async () => answer([plane("aaa111")]));
    const t = setup(load);
    const a = collect(t.hub.open([tile("40,-74,100")])!);
    await t.hub.tick();
    load.mockResolvedValue(answer([], { error: "down" }));
    for (let i = 0; i < 10; i++) {
      t.advance(TICK_MS);
      await t.hub.tick();
    }
    const b = collect(t.hub.open([tile("40,-74,100")])!);
    await flush();
    expect(b.tiles()).toEqual([]);
    load.mockResolvedValue(answer([plane("bbb222")]));
    t.advance(TICK_MS);
    await t.hub.tick();
    await flush();
    for (const c of [a, b]) {
      const last = c.tiles()[c.tiles().length - 1]!;
      expect(last["f"]).toBe(1);
      expect((last["n"] as unknown[][]).map((r) => r[0])).toEqual(["bbb222"]);
    }
    await Promise.all([a.cancel(), b.cancel()]);
  });

  it("closes a stream that outlives its time limit so the browser reconnects with a fresh copy", async () => {
    const t = setup(async () => answer([plane("aaa111")]));
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    await t.hub.tick();
    await flush();
    t.advance(MAX_STREAM_MS + 1);
    await t.hub.tick();
    await flush();
    expect(c.done).toBe(true);
    expect(t.hub.streamCount).toBe(0);
  });

  it("closes a stream when its request is aborted", async () => {
    const t = setup(async () => answer([]));
    const ctl = new AbortController();
    const c = collect(t.hub.open([tile("40,-74,100")], ctl.signal)!);
    await flush();
    ctl.abort();
    await flush();
    expect(c.done).toBe(true);
    expect(t.hub.streamCount).toBe(0);
  });

  it("answers null when it already holds its limit of streams", () => {
    const hub = new FeedStreamHub({
      load: async () => answer([]),
      maxStreams: 1,
    });
    expect(hub.open([tile("40,-74,100")])).not.toBeNull();
    expect(hub.open([tile("40,-74,100")])).toBeNull();
  });

  it("sends a comment now and then on a quiet stream", async () => {
    const t = setup(async () => answer([]));
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    await t.hub.tick();
    await flush();
    t.advance(21_000);
    await t.hub.tick();
    await flush();
    expect(c.raw.join("")).toContain(": ping");
    await c.cancel();
  });

  it("asks its driver for a tick at once for a new tile, then one tick period after each pass", async () => {
    const t = setup(async () => answer([plane("aaa111")]));
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    expect(t.scheduled).toEqual([0]);
    await t.hub.tick();
    // The pass took no time on the fake clock, so the next one is a full period away.
    expect(t.scheduled).toEqual([0, TICK_MS]);
    // A second stream on the loaded tile needs no extra tick.
    const d = collect(t.hub.open([tile("40,-74,100")])!);
    expect(t.scheduled).toEqual([0, TICK_MS]);
    // A stream on a tile nobody loaded yet asks for one at once.
    const e = collect(t.hub.open([tile("45,-74,100")])!);
    expect(t.scheduled).toEqual([0, TICK_MS, 0]);
    await Promise.all([c.cancel(), d.cancel(), e.cancel()]);
    await flush();
    expect(t.scheduled[t.scheduled.length - 1]).toBe(-1);
  });

  it("runs once more right away when a tick is asked for during a pass", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const load = vi.fn(async () => {
      await gate;
      return answer([plane("aaa111")]);
    });
    const t = setup(load);
    const c = collect(t.hub.open([tile("40,-74,100")])!);
    const first = t.hub.tick();
    await t.hub.tick();
    release();
    await first;
    expect(t.scheduled[t.scheduled.length - 1]).toBe(0);
    await c.cancel();
  });

  it("holds one visitor to a few streams and frees the place when one closes", async () => {
    const t = setup(async () => answer([]));
    const open = () => t.hub.open([tile("40,-74,100")], undefined, "203.0.113.9");
    const first = [open(), open(), open(), open()];
    expect(first.every((r) => r !== null)).toBe(true);
    expect(open()).toBeNull();
    // Another visitor is not affected.
    const other = t.hub.open([tile("40,-74,100")], undefined, "198.51.100.2");
    expect(other).not.toBeNull();
    await first[0]!.body!.cancel();
    await flush();
    expect(open()).not.toBeNull();
  });

  it("refuses a stream that would take the hub past its tile limit, but not one on tiles already watched", () => {
    const hub = new FeedStreamHub({ load: async () => answer([]), maxTiles: 2 });
    expect(hub.open([tile("10,10,100"), tile("20,20,100")])).not.toBeNull();
    expect(hub.open([tile("30,30,100")])).toBeNull();
    expect(hub.open([tile("10,10,100")])).not.toBeNull();
    // A tile that snaps to a watched one is not new either.
    expect(hub.open([tile("10.01,10.01,98")])).not.toBeNull();
  });

  it("loads a tile opened during a pass right after the pass instead of a full period later", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const t = setup(async () => {
      if (calls++ === 0) await gate;
      return answer([plane("aaa111")]);
    });
    const a = collect(t.hub.open([tile("40,-74,100")])!);
    const pass = t.hub.tick();
    const b = collect(t.hub.open([tile("45,-74,100")])!);
    release();
    await pass;
    expect(t.scheduled[t.scheduled.length - 1]).toBe(0);
    await Promise.all([a.cancel(), b.cancel()]);
  });

  it("serves the event stream headers", () => {
    const t = setup(async () => answer([]));
    const res = t.hub.open([tile("40,-74,100")])!;
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    void res.body!.cancel();
  });
});

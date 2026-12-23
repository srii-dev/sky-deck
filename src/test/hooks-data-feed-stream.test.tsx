import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import type { Viewport } from "@/components/skydeck/map-config";
import {
  RETRY_FIRST_MS,
  streamUrl,
  useFeedStream,
  type StreamTileWish,
} from "@/hooks/use-feed-stream";
import { useAircraftFeed } from "@/hooks/use-aircraft-feed";
import { getAircraftFeed, searchAircraft } from "@/lib/adsb.functions";
import {
  DATA_BUSY_MESSAGE,
  LAST_GOOD_MAX_MS,
  type Aircraft,
  type FeedResponse,
} from "@/lib/aircraft";
import { planBuffer, planCoverage } from "@/lib/coverage";
import { diffTile, type TileMessage } from "@/lib/feed-delta";

vi.mock("@/lib/adsb.functions", () => ({
  getAircraftFeed: vi.fn(),
  searchAircraft: vi.fn(),
}));

const feed = getAircraftFeed as unknown as Mock<
  (a: { data: { lat: number; lon: number; radiusNm: number } }) => Promise<FeedResponse>
>;
const search = searchAircraft as unknown as Mock<() => Promise<{ aircraft: Aircraft[] }>>;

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

/** A stand-in for the browser's EventSource that the test drives by hand. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 0;
  closed = false;
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data });
  }
  hello() {
    this.readyState = 1;
    this.emit("hello", "{}");
  }
  tile(msg: TileMessage | unknown) {
    this.emit("tile", typeof msg === "string" ? msg : JSON.stringify(msg));
  }
}
const sources = () => FakeEventSource.instances;
const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });
async function tick(ms: number) {
  await settle();
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await settle();
}

const NOW = new Date("2026-12-14T12:00:00Z").getTime();

/** A full message for one tile, as the server would write it. */
function full(key: string, aircraft: Aircraft[], over: Partial<TileMessage> = {}): TileMessage {
  const d = diffTile(new Map(), aircraft, Date.now());
  return { k: key, t: Date.now(), s: "adsb.lol", f: 1, n: d.n, ...over };
}

let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  feed.mockReset();
  search.mockReset();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wish = (key: string, buffer = false): StreamTileWish => {
  const [lat, lon, radiusNm] = key.split(",").map(Number) as [number, number, number];
  return { key, lat, lon, radiusNm, buffer };
};

describe("useFeedStream", () => {
  it("opens one stream for the tiles, with the prefetch tiles marked", async () => {
    const wishes = [wish("40,-74,100"), wish("41,-74,100", true)];
    renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    expect(sources()).toHaveLength(1);
    const url = new URL(latest().url, "https://x.test");
    expect(url.pathname).toBe("/api/feed-stream");
    expect(url.searchParams.getAll("c")).toEqual(["40,-74,100"]);
    expect(url.searchParams.getAll("p")).toEqual(["41,-74,100"]);
    expect(streamUrl(wishes)).toBe(latest().url);
  });

  it("is live after the hello and keeps the tile copies the messages build", async () => {
    const changed = vi.fn();
    const wishes = [wish("40,-74,100")];
    const { result } = renderHook(() => useFeedStream(wishes, true, changed));
    await tick(0);
    expect(result.current.status).toBe("connecting");
    act(() => latest().hello());
    expect(result.current.status).toBe("live");
    act(() => latest().tile(full("40,-74,100", [plane("aaa111"), plane("bbb222")])));
    const copy = result.current.tilesRef.current.get("40,-74,100")!;
    expect(copy.held.size).toBe(2);
    expect(copy).toMatchObject({ loaded: true, hasBase: true, failed: false, source: "adsb.lol" });
    expect(changed).toHaveBeenCalled();
    act(() =>
      latest().tile({
        k: "40,-74,100",
        t: Date.now(),
        d: ["bbb222"],
        s: "adsb.lol",
      } satisfies TileMessage),
    );
    expect(copy.held.size).toBe(1);
    act(() => latest().tile({ k: "40,-74,100", t: Date.now(), e: "busy", b: 1 }));
    expect(copy.failed).toBe(true);
    expect(copy.held.size).toBe(1);
  });

  it("does nothing when it is switched off or the browser has no EventSource", async () => {
    const wishes = [wish("40,-74,100")];
    const off = renderHook(() => useFeedStream(wishes, false, () => undefined));
    await tick(0);
    expect(off.result.current.status).toBe("off");
    expect(sources()).toHaveLength(0);
    vi.stubGlobal("EventSource", undefined);
    const none = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    expect(none.result.current.status).toBe("off");
  });

  it("fails for good when the server answers something that is not a stream, then tries again later", async () => {
    const wishes = [wish("40,-74,100")];
    const { result } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => {
      latest().readyState = 2;
      latest().emit("error");
    });
    expect(result.current.status).toBe("failed");
    expect(sources()).toHaveLength(1);
    await tick(RETRY_FIRST_MS + 10);
    await tick(10);
    expect(sources()).toHaveLength(2);
    // A second failure waits twice as long.
    act(() => {
      latest().readyState = 2;
      latest().emit("error");
    });
    await tick(RETRY_FIRST_MS);
    expect(sources()).toHaveLength(2);
    await tick(RETRY_FIRST_MS + 10);
    await tick(10);
    expect(sources()).toHaveLength(3);
  });

  const refuse = () =>
    act(() => {
      latest().readyState = 2;
      latest().emit("error");
    });

  it("waits out the pause after a failure even when the tiles change", async () => {
    let wishes = [wish("40,-74,100")];
    const { result, rerender } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    refuse();
    for (let i = 1; i <= 5; i++) {
      wishes = [wish(`${40 + i},-74,100`)];
      rerender();
      await tick(1000);
    }
    expect(sources()).toHaveLength(1);
    expect(result.current.status).toBe("failed");
    // The retry comes at its time, for the tiles in view by then.
    await tick(RETRY_FIRST_MS - 5000 + 10);
    expect(sources()).toHaveLength(2);
    expect(latest().url).toBe(streamUrl(wishes));
    // The pans did not count as failures either: the next pause is the second one.
    refuse();
    await tick(2 * RETRY_FIRST_MS + 10);
    await tick(10);
    expect(sources()).toHaveLength(3);
    // Once it works again, a pan opens the next stream at once.
    act(() => latest().hello());
    wishes = [wish("50,-74,100")];
    rerender();
    await tick(300);
    expect(sources()).toHaveLength(4);
  });

  it("opens no retry in a hidden page, and none early because the page came back", async () => {
    const setHidden = (h: boolean) => {
      hidden = h;
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
    };
    const wishes = [wish("40,-74,100")];
    renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    refuse();
    setHidden(true);
    await tick(25_000);
    setHidden(false);
    await tick(1000);
    expect(sources()).toHaveLength(1);
    setHidden(true);
    await tick(60_000);
    expect(sources()).toHaveLength(1);
    setHidden(false);
    await tick(0);
    expect(sources()).toHaveLength(2);
  });

  it("fails after three connection errors in a row, but not when messages arrive in between", async () => {
    const wishes = [wish("40,-74,100")];
    const { result } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => {
      latest().emit("error");
      latest().emit("error");
    });
    expect(result.current.status).toBe("connecting");
    act(() => latest().hello());
    act(() => {
      latest().emit("error");
      latest().emit("error");
    });
    expect(result.current.status).toBe("live");
    act(() => latest().emit("error"));
    expect(result.current.status).toBe("failed");
  });

  it("fails on a message that does not have the expected shape", async () => {
    const wishes = [wish("40,-74,100")];
    const { result } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile("not json"));
    expect(result.current.status).toBe("failed");
    expect(latest().closed).toBe(true);
  });

  it("treats a silent connection as dead", async () => {
    const wishes = [wish("40,-74,100")];
    const { result } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => latest().hello());
    await tick(36_000);
    expect(result.current.status).toBe("failed");
  });

  it("opens a new stream for new tiles after a short wait and keeps the copies it still needs", async () => {
    let wishes = [wish("40,-74,100"), wish("41,-74,100", true)];
    const { result, rerender } = renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full("40,-74,100", [plane("aaa111")])));
    act(() => latest().tile(full("41,-74,100", [plane("bbb222")])));
    const first = latest();
    wishes = [wish("41,-74,100"), wish("42,-74,100", true)];
    rerender();
    expect(first.closed).toBe(true);
    await tick(300);
    expect(sources()).toHaveLength(2);
    const tiles = result.current.tilesRef.current;
    expect([...tiles.keys()]).toEqual(["41,-74,100"]);
    // The copy is shown while the new stream connects, but the server will send the full copy again.
    expect(tiles.get("41,-74,100")).toMatchObject({ loaded: true, hasBase: false });
    act(() => latest().hello());
    act(() => latest().tile(full("41,-74,100", [plane("bbb222", { lat: 41 })])));
    expect(tiles.get("41,-74,100")!.held.get("bbb222")!.aircraft.lat).toBe(41);
  });

  it("opens a fresh stream when a change arrives for an aircraft it does not hold", async () => {
    const wishes = [wish("40,-74,100")];
    renderHook(() => useFeedStream(wishes, true, () => undefined));
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full("40,-74,100", [plane("aaa111")])));
    const first = latest();
    const row = diffTile(new Map(), [plane("zzz999")], Date.now()).n[0]!;
    const update = [row[0], 1, 2, 3, 0, 1, 2, 3, null, 0.5];
    act(() => first.tile({ k: "40,-74,100", t: Date.now(), u: [update] }));
    expect(first.closed).toBe(true);
    expect(sources()).toHaveLength(2);
  });
});

describe("useAircraftFeed with the pushed stream", () => {
  const view: Viewport = { lat: 40, lon: -74, radiusNm: 100 };
  const key = planCoverage(view).circles[0]!.key;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {children}
    </QueryClientProvider>
  );

  it("shows pushed aircraft and stops polling while the stream is live", async () => {
    feed.mockImplementation(async () => ({
      aircraft: [plane("polled")],
      source: "adsb.lol",
      fetchedAt: Date.now(),
    }));
    const { result } = renderHook(() => useAircraftFeed(view, null, 7000), { wrapper });
    await tick(0);
    // The first look polls: the stream is not up yet.
    expect(feed).toHaveBeenCalledTimes(1);
    act(() => latest().hello());
    act(() => latest().tile(full(key, [plane("pushed1"), plane("pushed2")])));
    await tick(1100);
    expect(result.current.aircraft.map((a) => a.hex).sort()).toEqual(["pushed1", "pushed2"]);
    expect(result.current.fetchedAt).not.toBeNull();
    feed.mockClear();
    await tick(30_000);
    expect(feed).not.toHaveBeenCalled();
  });

  it("ages a pushed aircraft that no new message touched", async () => {
    feed.mockResolvedValue({ aircraft: [], source: "adsb.lol", fetchedAt: Date.now() });
    const { result } = renderHook(() => useAircraftFeed(view, null, 7000), { wrapper });
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full(key, [plane("aaa111", { seenPos: 1 })])));
    await tick(1100);
    expect(result.current.aircraft[0]!.seenPos).toBeCloseTo(2.1, 0);
    act(() => latest().tile({ k: key, t: Date.now(), s: "adsb.lol" }));
    await tick(1100);
    expect(result.current.aircraft[0]!.seenPos).toBeGreaterThan(3);
  });

  it("goes back to polling at once when the stream fails", async () => {
    feed.mockImplementation(async () => ({
      aircraft: [plane("polled")],
      source: "adsb.lol",
      fetchedAt: Date.now(),
    }));
    const { result } = renderHook(() => useAircraftFeed(view, null, 7000), { wrapper });
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full(key, [plane("pushed")])));
    await tick(10_000);
    feed.mockClear();
    act(() => {
      latest().readyState = 2;
      latest().emit("error");
    });
    await tick(50);
    expect(feed).toHaveBeenCalled();
    await tick(7000);
    expect(result.current.aircraft.map((a) => a.hex)).toEqual(["polled"]);
  });

  it("clears the last good aircraft when a connected stream reports failures for too long", async () => {
    feed.mockResolvedValue({ aircraft: [], source: "adsb.lol", fetchedAt: Date.now() });
    const { result } = renderHook(() => useAircraftFeed(view, null, 7000), { wrapper });
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full(key, [plane("aaa111")])));
    await tick(1100);
    const goodAt = result.current.fetchedAt!;
    const outage = async (untilMs: number) => {
      while (Date.now() - goodAt < untilMs) {
        act(() => latest().tile({ k: key, t: Date.now(), e: "down" }));
        await tick(5500);
      }
    };
    await outage(LAST_GOOD_MAX_MS - 12_000);
    expect(result.current.error).toBe(DATA_BUSY_MESSAGE);
    expect(result.current.aircraft).toHaveLength(1);
    await outage(LAST_GOOD_MAX_MS + 7000);
    expect(result.current.aircraft).toEqual([]);
    expect(result.current.fetchedAt).toBe(goodAt);
    // The stream was connected all along, and the aircraft come back with the next good answer.
    expect(sources()).toHaveLength(1);
    act(() => latest().tile({ k: key, t: Date.now(), s: "adsb.lol" }));
    await tick(1100);
    expect(result.current.error).toBeNull();
    expect(result.current.aircraft).toHaveLength(1);
  });

  it("does not report a failure for a new view whose tiles have not answered yet", async () => {
    feed.mockResolvedValue({ aircraft: [], source: "adsb.lol", fetchedAt: Date.now() });
    const { result, rerender } = renderHook(
      (p: { vp: Viewport }) => useAircraftFeed(p.vp, null, 7000),
      { wrapper, initialProps: { vp: view } },
    );
    await tick(0);
    act(() => latest().hello());
    act(() => latest().tile(full(key, [plane("aaa111")])));
    await tick(1100);
    rerender({ vp: { lat: 10, lon: 10, radiusNm: 100 } });
    await tick(2000);
    expect(result.current.error).toBeNull();
    expect(result.current.aircraft).toHaveLength(1);
  });

  it("polls only, with no stream, in saved-data mode and when the flag is off", async () => {
    feed.mockResolvedValue({ aircraft: [], source: "adsb.lol", fetchedAt: Date.now() });
    renderHook(() => useAircraftFeed(view, null, 15_000), { wrapper });
    await tick(0);
    expect(sources()).toHaveLength(0);
    localStorage.setItem("skydeck.flags", "-livepush");
    renderHook(() => useAircraftFeed(view, null, 7000), { wrapper });
    await tick(0);
    expect(sources()).toHaveLength(0);
  });
});

describe("useAircraftFeed prefetch ring when polling", () => {
  const fineView: Viewport = {
    lat: 40.7,
    lon: -74,
    radiusNm: 25,
    bounds: { north: 41.0, south: 40.4, east: -73.6, west: -74.4 },
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {children}
    </QueryClientProvider>
  );

  beforeEach(() => {
    vi.stubGlobal("EventSource", undefined);
  });

  it("fetches the ring on the first poll, then only on every third one", async () => {
    const plan = planCoverage(fineView);
    const ring = planBuffer(fineView, plan);
    expect(ring.length).toBeGreaterThan(0);
    const ringKeys = new Set(ring.map((c) => `${c.lat},${c.lon},${c.radiusNm}`));
    feed.mockImplementation(async ({ data }) => ({
      aircraft: [plane(`${data.lat},${data.lon}`, { lat: data.lat, lon: data.lon })],
      source: "adsb.lol",
      fetchedAt: Date.now(),
    }));
    renderHook(() => useAircraftFeed(fineView, null, 7000), { wrapper });
    await tick(1000);
    const asked = () =>
      feed.mock.calls.map(([a]) => `${a.data.lat},${a.data.lon},${a.data.radiusNm}`);
    expect(asked().filter((k) => ringKeys.has(k)).length).toBe(ring.length);
    expect(asked()).toHaveLength(plan.circles.length + ring.length);
    feed.mockClear();
    // The page's first poll is followed at once by a second one (the view was marked as moved on mount), so the
    // third poll is the one at 7 s, the fourth at 14 s, and so on.
    await tick(7000);
    // Third poll: the in-view tiles only; the ring waits for its turn.
    expect(feed).toHaveBeenCalledTimes(plan.circles.length);
    feed.mockClear();
    await tick(7000);
    // Fourth poll is the next one that gets the ring.
    expect(feed).toHaveBeenCalledTimes(plan.circles.length + ring.length);
    feed.mockClear();
    await tick(7000);
    expect(feed).toHaveBeenCalledTimes(plan.circles.length);
  });

  it("does not show an error when a ring tile fails", async () => {
    const plan = planCoverage(fineView);
    const inView = new Set(plan.circles.map((c) => `${c.lat},${c.lon}`));
    feed.mockImplementation(async ({ data }) =>
      inView.has(`${data.lat},${data.lon}`)
        ? { aircraft: [plane("aaa111")], source: "adsb.lol", fetchedAt: Date.now() }
        : { aircraft: [], source: "none", fetchedAt: Date.now(), error: "down" },
    );
    const { result } = renderHook(() => useAircraftFeed(fineView, null, 7000), { wrapper });
    await tick(1000);
    expect(result.current.error).toBeNull();
    expect(result.current.aircraft).toHaveLength(1);
  });

  it("shows the tiles the cache already holds as soon as the view moves", async () => {
    const plan = planCoverage(fineView);
    const ring = planBuffer(fineView, plan);
    let slow = false;
    feed.mockImplementation(async ({ data }) => {
      if (slow) await new Promise((r) => setTimeout(r, 4000));
      return {
        aircraft: [plane(`${data.lat},${data.lon}`, { lat: data.lat, lon: data.lon })],
        source: "adsb.lol",
        fetchedAt: Date.now(),
      };
    });
    const { result, rerender } = renderHook(
      (p: { vp: Viewport }) => useAircraftFeed(p.vp, null, 7000),
      {
        wrapper,
        initialProps: { vp: fineView },
      },
    );
    await tick(1000);
    const before = new Set(result.current.aircraft.map((a) => a.hex));
    expect(before.size).toBe(plan.circles.length + ring.length);
    // Pan so that a ring tile is in view; its requests now take four seconds.
    slow = true;
    await tick(3000);
    const target = ring[0]!;
    const panned: Viewport = {
      lat: target.lat,
      lon: target.lon,
      radiusNm: 25,
      bounds: {
        north: target.lat + 0.3,
        south: target.lat - 0.3,
        east: target.lon + 0.4,
        west: target.lon - 0.4,
      },
    };
    rerender({ vp: panned });
    await tick(100);
    // Before any new answer, the cached ring tile's aircraft are already on the map.
    expect(result.current.aircraft.some((a) => a.hex === `${target.lat},${target.lon}`)).toBe(true);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  lookupQuotaSnapshot,
  quotaSnapshot,
  resetAdsbSourceState,
  restoreLookupQuota,
  searchAircraftCached,
} from "@/lib/adsb-sources";
import { ADSBLOL_FREE_LIMITS, shareOfLimits } from "@/lib/quota-guard";

/* Aircraft lookups with an adsb.lol key: they count against the key, each kind only up to its own share. */

const HOUR = 3_600_000;
let t = 0;
let urls: string[] = [];
let found = true;
const fetchImpl = (async (url: string) => {
  urls.push(String(url));
  const ac = found ? [{ hex: "abc123", lat: 1, lon: 2, seen_pos: 1 }] : [];
  return new Response(JSON.stringify({ ac }));
}) as unknown as typeof fetch;
const deps = { fetchImpl, now: () => t, paceGapMs: 0 };
const to = (host: string) => urls.filter((u) => u.includes(host)).length;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.env["ADSBLOL_API_KEY"] = "test-key";
  t = Date.UTC(2026, 11, 23, 0, 0, 0);
  urls = [];
  found = true;
  resetAdsbSourceState();
});
afterEach(() => {
  delete process.env["ADSBLOL_API_KEY"];
  resetAdsbSourceState();
  vi.restoreAllMocks();
});

describe("lookup shares", () => {
  it("leave the map at least half of every window", () => {
    const follow = shareOfLimits(ADSBLOL_FREE_LIMITS, 0.2);
    const search = shareOfLimits(ADSBLOL_FREE_LIMITS, 0.3);
    expect(follow).toEqual({
      sliding: [{ ms: HOUR, max: 51 }],
      perDay: 170,
      perWeek: 850,
      perMonth: 5100,
    });
    expect(search).toMatchObject({ sliding: [{ ms: HOUR, max: 76 }], perDay: 255 });
  });

  it("stops following at its cap for the day and asks the second provider instead", async () => {
    // One aircraft followed around the clock, one lookup every 30 s.
    for (let i = 0; i < 24 * 120; i++) {
      const r = await searchAircraftCached("ABC123", "follow", deps);
      expect(r.aircraft).toHaveLength(1);
      t += 30_000 - (i === 24 * 120 - 1 ? 1 : 0);
    }
    expect(to("api.adsb.lol")).toBe(170);
    expect(to("airplanes.live")).toBe(24 * 120 - 170);
    expect(quotaSnapshot().day.count).toBe(170);
    // A search still has its own share.
    await searchAircraftCached("UAL1", "search", deps);
    expect(to("api.adsb.lol")).toBe(171);
  });

  it("survives a restart", async () => {
    for (let i = 0; i < 51; i++)
      await searchAircraftCached("A" + (10000 + i), "follow", {
        ...deps,
        now: () => t + i * 2000,
      });
    t += 51 * 2000;
    const saved = lookupQuotaSnapshot();
    resetAdsbSourceState();
    restoreLookupQuota(saved);
    urls = [];
    await searchAircraftCached("ABC123", "follow", deps);
    expect(to("api.adsb.lol")).toBe(0);
  });

  it("does not count or cap anything without a key", async () => {
    delete process.env["ADSBLOL_API_KEY"];
    for (let i = 0; i < 60; i++) {
      await searchAircraftCached("ABC123", "follow", deps);
      t += 30_000;
    }
    expect(to("api.adsb.lol")).toBe(60);
    expect(lookupQuotaSnapshot().follow.day.count).toBe(0);
  });
});

describe("searchAircraftCached", () => {
  it("asks by hex only when following: one request, not three, when nothing is found", async () => {
    found = false;
    await searchAircraftCached("ABC123", "follow", deps);
    expect(urls).toEqual(["https://api.adsb.lol/v2/hex/abc123"]);
    urls = [];
    await searchAircraftCached("ABC123", "search", deps);
    expect(urls).toHaveLength(3);
  });

  it("shares one request between callers, and ages positions from the cache", async () => {
    const both = await Promise.all([
      searchAircraftCached("UAL1", "search", deps),
      searchAircraftCached("UAL1", "search", deps),
    ]);
    expect(both[0]).toEqual(both[1]);
    expect(urls).toHaveLength(1);
    t += 20_000;
    const later = await searchAircraftCached("UAL1", "search", deps);
    expect(urls).toHaveLength(1);
    expect(later.aircraft[0]!.seenPos).toBe(21);
  });
});

import { describe, expect, it } from "vitest";

import { createKeyedLimiter } from "@/lib/rate-limit";
import { FOLLOW_POLL_MS } from "@/lib/selected-lookup";
import { createSearchCache, FOLLOW_TTL_MS, SEARCH_TTL_MS } from "@/lib/search-cache";

describe("search cache", () => {
  it("keeps real answers, empty ones too, for the query's lifetime", () => {
    const c = createSearchCache<{ aircraft: number[]; busy?: boolean; error?: string }>(
      SEARCH_TTL_MS,
    );
    c.set("UAL123", { aircraft: [1] }, 0);
    c.set("NOPE", { aircraft: [] }, 0);
    expect(c.get("UAL123", SEARCH_TTL_MS - 1)).toEqual({ at: 0, value: { aircraft: [1] } });
    expect(c.get("NOPE", 1000)).toEqual({ at: 0, value: { aircraft: [] } });
    expect(c.get("UAL123", SEARCH_TTL_MS)).toBeNull();
  });

  it("forgets a followed aircraft before its next lookup, so each lookup gets a new position", () => {
    expect(FOLLOW_TTL_MS).toBeLessThan(FOLLOW_POLL_MS);
  });

  it("keeps an answer from the second provider, but not an empty one while the first was busy", () => {
    const c = createSearchCache<{ aircraft: number[]; busy?: boolean }>(SEARCH_TTL_MS);
    c.set("FOUND", { aircraft: [1], busy: true }, 0);
    c.set("EMPTY", { aircraft: [], busy: true }, 0);
    expect(c.get("FOUND", 1)).not.toBeNull();
    expect(c.get("EMPTY", 1)).toBeNull();
  });

  it("does not keep busy or failed answers, and stays bounded", () => {
    const c = createSearchCache<{ busy?: boolean; error?: string }>(SEARCH_TTL_MS);
    c.set("A", { busy: true }, 0);
    c.set("B", { error: "x" }, 0);
    expect(c.size()).toBe(0);
    for (let i = 0; i < 2000; i++) c.set("Q" + i, {}, i);
    expect(c.size()).toBeLessThanOrEqual(500);
  });
});

describe("feed limit sizing", () => {
  // Mirrors the limiter in adsb.functions.ts: 240 a minute.
  it("lets one visitor poll 6 tiles every 7 s (plus a burst of pans) without being limited", () => {
    const l = createKeyedLimiter({ max: 240, windowMs: 60_000 });
    let refused = 0;
    for (let t = 0; t < 10 * 60_000; t += 7000) {
      for (let tile = 0; tile < 6; tile++) if (!l.allow("v", t + tile * 150).ok) refused++;
    }
    expect(refused).toBe(0);
  });

  it("refuses a client hammering far beyond that", () => {
    const l = createKeyedLimiter({ max: 240, windowMs: 60_000 });
    let refused = 0;
    for (let i = 0; i < 1000; i++) if (!l.allow("v", i * 10).ok) refused++;
    expect(refused).toBe(760);
  });
});

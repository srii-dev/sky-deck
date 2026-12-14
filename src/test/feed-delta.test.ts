import { describe, expect, it } from "vitest";

import type { Aircraft } from "@/lib/aircraft";
import {
  applyTileMessage,
  diffTile,
  heldAircraft,
  isTileMessage,
  snapshotRows,
  type HeldTile,
  type TileMessage,
  type TileState,
} from "@/lib/feed-delta";

function plane(hex: string, over: Partial<Aircraft> = {}): Aircraft {
  return {
    hex,
    callsign: "SKD101",
    registration: "N101SD",
    type: "B738",
    description: "BOEING 737-800",
    operator: null,
    lat: 40.123456789,
    lon: -73.987654321,
    altFt: 12000,
    onGround: false,
    gs: 280,
    track: 113.4,
    vRate: 0,
    squawk: "3401",
    category: "A3",
    kind: "narrowbody",
    kindLabel: "Large jet",
    seenPos: 1.2,
    ...over,
  };
}

const T0 = 1_800_000_000_000;

/** Server step then browser step: the diff of `aircraft` against `state`, applied to `held`. */
function step(state: TileState, held: HeldTile, aircraft: Aircraft[], now: number, full = false) {
  const diff = diffTile(full ? new Map() : state, aircraft, now);
  const msg: TileMessage = {
    k: "t",
    t: now,
    ...(full ? { f: 1 as const } : {}),
    ...(diff.n.length ? { n: diff.n } : {}),
    ...(diff.u.length ? { u: diff.u } : {}),
    ...(diff.d.length ? { d: diff.d } : {}),
  };
  const ok = applyTileMessage(held, msg, now, !full);
  return { diff, msg, ok };
}

describe("diffTile", () => {
  it("sends a full row for a new aircraft and nothing when it is unchanged", () => {
    const first = diffTile(new Map(), [plane("aaa111")], T0);
    expect(first.n).toHaveLength(1);
    expect(first.u).toHaveLength(0);
    // Same report five seconds later: the provider only aged it.
    const second = diffTile(first.next, [plane("aaa111", { seenPos: 6.2 })], T0 + 5000);
    expect(second.n).toHaveLength(0);
    expect(second.u).toHaveLength(0);
    expect(second.d).toHaveLength(0);
  });

  it("sends only the dynamic row when the position changed", () => {
    const first = diffTile(new Map(), [plane("aaa111")], T0);
    const second = diffTile(first.next, [plane("aaa111", { lat: 40.2, seenPos: 0.5 })], T0 + 5000);
    expect(second.n).toHaveLength(0);
    expect(second.u).toEqual([["aaa111", 40.2, -73.98765, 12000, 0, 280, 113.4, 0, "3401", 0.5]]);
  });

  it("sends a newer report that has the same fields (a parked aircraft), but not an aged copy", () => {
    const first = diffTile(new Map(), [plane("aaa111", { onGround: true, gs: 0, seenPos: 1 })], T0);
    // Age 1 s at T0, 6.3 s expected at T0+5.3 s: a smaller age means a new report arrived.
    const newer = diffTile(
      first.next,
      [plane("aaa111", { onGround: true, gs: 0, seenPos: 2 })],
      T0 + 5300,
    );
    expect(newer.u).toHaveLength(1);
    const aged = diffTile(
      first.next,
      [plane("aaa111", { onGround: true, gs: 0, seenPos: 6.4 })],
      T0 + 5300,
    );
    expect(aged.u).toHaveLength(0);
  });

  it("sends a full row again when a static field changes, and lists aircraft that left", () => {
    const first = diffTile(new Map(), [plane("aaa111", { callsign: null }), plane("bbb222")], T0);
    const second = diffTile(first.next, [plane("aaa111", { callsign: "SKD101" })], T0 + 5000);
    expect(second.n.map((r) => r[0])).toEqual(["aaa111"]);
    expect(second.d).toEqual(["bbb222"]);
  });

  it("is much smaller than the full answer for a tile where most aircraft moved", () => {
    const fleet = Array.from({ length: 200 }, (_, i) =>
      plane(`a${i.toString(16).padStart(5, "0")}`, { lat: 40 + i / 100, lon: -74 + i / 150 }),
    );
    const first = diffTile(new Map(), fleet, T0);
    const moved = fleet.map((a, i) =>
      i % 2 ? { ...a, lat: a.lat + 0.01, seenPos: 0.4 } : { ...a, seenPos: a.seenPos + 5.5 },
    );
    const second = diffTile(first.next, moved, T0 + 5500);
    const full = JSON.stringify(moved).length;
    const delta = JSON.stringify({ u: second.u }).length;
    expect(second.u).toHaveLength(100);
    expect(delta).toBeLessThan(full * 0.15);
  });
});

describe("applyTileMessage", () => {
  it("rebuilds the aircraft from a full copy and then from changes", () => {
    const held: HeldTile = new Map();
    let state: TileState = new Map();
    const a = plane("aaa111");
    const b = plane("bbb222");
    const s1 = step(state, held, [a, b], T0, true);
    state = s1.diff.next;
    expect(s1.ok).toBe(true);
    const got = heldAircraft(held, T0).find((x) => x.hex === "aaa111")!;
    expect(got).toMatchObject({
      callsign: "SKD101",
      lat: 40.12346,
      lon: -73.98765,
      onGround: false,
      kind: "narrowbody",
      seenPos: 1.2,
    });
    const s2 = step(state, held, [{ ...a, lat: 41, seenPos: 0.3 }], T0 + 5500);
    expect(s2.ok).toBe(true);
    expect(held.has("bbb222")).toBe(false);
    expect(held.get("aaa111")!.aircraft).toMatchObject({
      lat: 41,
      callsign: "SKD101",
      seenPos: 0.3,
    });
  });

  it("ages held aircraft by the time since they arrived", () => {
    const held: HeldTile = new Map();
    step(new Map(), held, [plane("aaa111", { seenPos: 1 })], T0, true);
    expect(heldAircraft(held, T0 + 4000)[0]!.seenPos).toBeCloseTo(5, 5);
    expect(heldAircraft(held, T0 + 100)[0]!.seenPos).toBe(1);
  });

  it("refuses a change message without a full copy, and a change for an aircraft it does not hold", () => {
    const held: HeldTile = new Map();
    expect(applyTileMessage(held, { k: "t", t: T0, d: [] }, T0, false)).toBe(false);
    const row = diffTile(new Map(), [plane("aaa111")], T0).n[0]!;
    expect(applyTileMessage(held, { k: "t", t: T0, f: 1, n: [row] }, T0, false)).toBe(true);
    const ghost = [...diffTile(new Map(), [plane("zzz999")], T0).n[0]!.slice(0, 1)];
    expect(
      applyTileMessage(
        held,
        { k: "t", t: T0, u: [[...ghost, 1, 2, 3, 0, 1, 2, 3, null, 0.5] as never] },
        T0,
        true,
      ),
    ).toBe(false);
  });

  it("leaves the copy alone for an error message", () => {
    const held: HeldTile = new Map();
    step(new Map(), held, [plane("aaa111")], T0, true);
    expect(applyTileMessage(held, { k: "t", t: T0, e: "down" }, T0, true)).toBe(true);
    expect(held.size).toBe(1);
  });
});

describe("snapshotRows", () => {
  it("ages each row to the time of the snapshot", () => {
    const first = diffTile(new Map(), [plane("aaa111", { seenPos: 1 })], T0);
    const rows = snapshotRows(first.next, T0 + 3000);
    expect(rows[0]![19]).toBeCloseTo(4, 5);
    const held: HeldTile = new Map();
    applyTileMessage(held, { k: "t", t: T0 + 3000, f: 1, n: rows }, T0 + 3000, false);
    expect(held.get("aaa111")!.aircraft.callsign).toBe("SKD101");
  });
});

describe("isTileMessage", () => {
  it("accepts what the server sends and rejects other shapes", () => {
    const first = diffTile(new Map(), [plane("aaa111")], T0);
    expect(isTileMessage({ k: "t", t: 1, f: 1, n: first.n })).toBe(true);
    expect(isTileMessage({ k: "t", t: 1, e: "down" })).toBe(true);
    expect(isTileMessage(null)).toBe(false);
    expect(isTileMessage({ k: 1, t: 1 })).toBe(false);
    expect(isTileMessage({ k: "t", t: 1, n: [["short"]] })).toBe(false);
    expect(isTileMessage({ k: "t", t: 1, u: "x" })).toBe(false);
    expect(isTileMessage({ k: "t", t: 1, d: [1] })).toBe(false);
  });
});

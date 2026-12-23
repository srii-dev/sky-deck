import { describe, expect, it } from "vitest";

import type { Aircraft } from "@/lib/aircraft";
import {
  bandLabel,
  busiestAirports,
  newSession,
  recordTraffic,
  trafficStats,
} from "@/lib/traffic-stats";

let id = 0;
function plane(over: Partial<Aircraft> = {}): Aircraft {
  return {
    hex: (++id).toString(16).padStart(6, "0"),
    callsign: null,
    registration: null,
    type: null,
    description: null,
    operator: null,
    lat: 40,
    lon: -74,
    altFt: 30000,
    onGround: false,
    gs: null,
    track: null,
    vRate: 0,
    squawk: null,
    category: null,
    kind: "narrowbody",
    kindLabel: "Narrowbody",
    seenPos: 0,
    ...over,
  };
}
const airport = (icao: string, lat: number, lon: number) => ({
  icao,
  iata: "",
  name: icao,
  city: "",
  lat,
  lon,
});

describe("trafficStats", () => {
  it("counts phases, kinds, types and known airlines, largest first and ties by name", () => {
    const s = trafficStats([
      plane({ callsign: "UAL1", type: "B738", vRate: 1500 }),
      plane({ callsign: "UAL2", type: "A320", vRate: -1500 }),
      plane({ callsign: "DAL3", type: "B738" }),
      plane({ callsign: "QQQ4", kind: "heli" as never, kindLabel: "Helicopter" }),
      plane({ callsign: "N123AB", onGround: true, altFt: null }),
    ]);
    expect([s.total, s.onGround, s.climbing, s.level, s.descending]).toEqual([5, 1, 1, 2, 1]);
    expect(s.kinds.map((r) => [r.label, r.count])).toEqual([
      ["Narrowbody", 4],
      ["Helicopter", 1],
    ]);
    expect(s.types.map((r) => [r.key, r.count])).toEqual([
      ["B738", 2],
      ["A320", 1],
    ]);
    expect(s.airlines.map((r) => r.key)).toEqual(["UAL", "DAL"]);
  });

  it("puts every airborne altitude in one band and keeps empty bands", () => {
    const s = trafficStats([
      plane({ altFt: -100 }),
      plane({ altFt: 4999 }),
      plane({ altFt: 5000 }),
      plane({ altFt: 45000 }),
      plane({ altFt: null }),
      plane({ altFt: 0, onGround: true }),
    ]);
    expect(s.altitudes).toEqual([2, 1, 0, 0, 0, 1]);
  });

  it("names the bands in the chosen units", () => {
    expect([0, 1, 5].map((i) => bandLabel(i, "aviation"))).toEqual([
      "Below 5,000 ft",
      "5,000 to 10,000 ft",
      "40,000 ft and up",
    ]);
    expect(bandLabel(1, "metric")).toBe("1,524 to 3,048 m");
  });

  it("finds the records and ignores impossible reports", () => {
    const s = trafficStats([
      plane({ hex: "high", altFt: 45000, gs: 400 }),
      plane({ hex: "fast", altFt: 35000, gs: 560, year: 2015 }),
      plane({ hex: "bad", altFt: 126000, gs: 4000 }),
      plane({ hex: "old", altFt: 2000, gs: 90, year: 1946 }),
    ]);
    expect(s.records.map((r) => [r.id, r.aircraft.hex])).toEqual([
      ["highest", "high"],
      ["fastest", "fast"],
      ["oldest", "old"],
    ]);
    expect(trafficStats([]).records).toEqual([]);
  });
});

describe("busiestAirports", () => {
  const airports = [airport("AAAA", 40, -74), airport("BBBB", 40.1, -74), airport("CCCC", 10, 180)];

  it("counts low and parked aircraft once, for the nearest airport", () => {
    const rows = busiestAirports(
      [
        plane({ lat: 40.01, altFt: 2000 }),
        plane({ lat: 40.02, onGround: true, altFt: null }),
        plane({ lat: 40.09, altFt: 1500 }),
        plane({ lat: 40, altFt: 30000 }),
        plane({ lat: 41, altFt: 2000 }),
      ],
      airports,
    );
    expect(rows.map((r) => [r.key, r.count])).toEqual([
      ["AAAA", 2],
      ["BBBB", 1],
    ]);
  });

  it("works across the date line", () => {
    const rows = busiestAirports(
      [plane({ lat: 10, lon: -179.95, altFt: 900 }), plane({ lat: 10, lon: 179.95, altFt: 900 })],
      airports,
    );
    expect(rows).toEqual([{ key: "CCCC", label: "CCCC CCCC", count: 2 }]);
  });
});

describe("recordTraffic", () => {
  it("counts different aircraft and keeps the first moment of the peak", () => {
    const s = newSession();
    const [a, b, c] = [plane(), plane(), plane()];
    recordTraffic(s, [a, b], 1);
    recordTraffic(s, [b, c], 2);
    recordTraffic(s, [c], 3);
    expect([s.seen.size, s.peak, s.peakAt]).toEqual([3, 2, 1]);
  });
});

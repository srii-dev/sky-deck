/*
 * Traffic statistics (Phase 24s): counts over the aircraft the map has loaded right now, plus how many different ones
 * this page has received since it was opened. There is no stored history. Pure functions.
 */
import { type Aircraft, airlineCode, flightStatus } from "./aircraft";
import { airlineName } from "./airlines";
import type { Airport } from "./airports";
import { distanceNm } from "./measure";
import { fmtAltitude, type UnitSystem } from "./units";

export interface CountRow {
  key: string;
  label: string;
  count: number;
}

/** Where each altitude band starts, in feet; it ends where the next one starts. */
export const ALTITUDE_BANDS: readonly number[] = [0, 5000, 10_000, 20_000, 30_000, 40_000];

export function bandLabel(i: number, units: UnitSystem): string {
  const from = fmtAltitude(ALTITUDE_BANDS[i]!, units);
  const next = ALTITUDE_BANDS[i + 1];
  if (next == null) return `${from} and up`;
  const to = fmtAltitude(next, units);
  // "5,000 to 10,000 ft": the unit once.
  return i === 0 ? `Below ${to}` : `${from.replace(/\s\D+$/, "")} to ${to}`;
}

/** An aircraft counts for its nearest airport when it is on the ground or this low, this close. */
export const AIRPORT_NM = 8;
export const AIRPORT_ALT_FT = 6000;

/** Speeds above this are nearly always a wrong report (no civil aircraft flies a ground speed this high). */
const MAX_PLAUSIBLE_KT = 800;
const MAX_PLAUSIBLE_FT = 60_000;

export interface TrafficRecord {
  id: "highest" | "fastest" | "oldest";
  aircraft: Aircraft;
}

export interface TrafficStats {
  total: number;
  onGround: number;
  climbing: number;
  level: number;
  descending: number;
  kinds: CountRow[];
  types: CountRow[];
  airlines: CountRow[];
  /** Every band in order, empty ones included. Airborne aircraft with a known altitude only. */
  altitudes: number[];
  records: TrafficRecord[];
}

/** Largest first; equal counts by name, so rows do not swap places between updates. */
function ranked(counts: Map<string, { label: string; count: number }>, limit: number): CountRow[] {
  return [...counts]
    .map(([key, v]) => ({ key, ...v }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, limit);
}

function add(counts: Map<string, { label: string; count: number }>, key: string, label: string) {
  const row = counts.get(key);
  if (row) row.count++;
  else counts.set(key, { label, count: 1 });
}

const best = (
  aircraft: readonly Aircraft[],
  score: (a: Aircraft) => number | null,
): Aircraft | null => {
  let top: Aircraft | null = null;
  let topScore = -Infinity;
  for (const a of aircraft) {
    const s = score(a);
    if (s != null && s > topScore) [top, topScore] = [a, s];
  }
  return top;
};

export function trafficStats(aircraft: readonly Aircraft[], limit = 8): TrafficStats {
  const kinds = new Map<string, { label: string; count: number }>();
  const types = new Map<string, { label: string; count: number }>();
  const airlines = new Map<string, { label: string; count: number }>();
  const altitudes = ALTITUDE_BANDS.map(() => 0);
  const status = { ground: 0, climbing: 0, descending: 0, cruising: 0 };
  for (const a of aircraft) {
    status[flightStatus(a)]++;
    add(kinds, a.kind, a.kindLabel);
    if (a.type) add(types, a.type, a.type);
    const code = airlineCode(a.callsign);
    // Only known airlines: a three-letter start can also be an air force or a private operator.
    const name = airlineName(code);
    if (code && name) add(airlines, code, name);
    if (!a.onGround && a.altFt != null) {
      const { altFt } = a;
      // A little below sea level (low pressure) belongs to the lowest band.
      altitudes[Math.max(0, ALTITUDE_BANDS.filter((from) => altFt >= from).length - 1)]!++;
    }
  }
  const flying = aircraft.filter((a) => !a.onGround);
  const records: TrafficRecord[] = [];
  const record = (id: TrafficRecord["id"], a: Aircraft | null) => {
    if (a) records.push({ id, aircraft: a });
  };
  record(
    "highest",
    best(flying, (a) => (a.altFt != null && a.altFt <= MAX_PLAUSIBLE_FT ? a.altFt : null)),
  );
  record(
    "fastest",
    best(flying, (a) => (a.gs != null && a.gs <= MAX_PLAUSIBLE_KT ? a.gs : null)),
  );
  record(
    "oldest",
    best(aircraft, (a) => (a.year ? -a.year : null)),
  );
  return {
    total: aircraft.length,
    onGround: status.ground,
    climbing: status.climbing,
    level: status.cruising,
    descending: status.descending,
    kinds: ranked(kinds, limit),
    types: ranked(types, limit),
    airlines: ranked(airlines, limit),
    altitudes,
    records,
  };
}

/** Airports with the most aircraft on the ground or low nearby. Each aircraft counts once, for its nearest airport. */
export function busiestAirports(
  aircraft: readonly Aircraft[],
  airports: readonly Airport[],
  limit = 8,
): CountRow[] {
  // A grid of one-degree cells, so each aircraft is compared with a few airports instead of thousands.
  const cells = new Map<string, Airport[]>();
  const cell = (lat: number, lon: number) => `${lat},${((((lon + 180) % 360) + 360) % 360) - 180}`;
  for (const p of airports) {
    const key = cell(Math.floor(p.lat), Math.floor(p.lon));
    const list = cells.get(key);
    if (list) list.push(p);
    else cells.set(key, [p]);
  }
  const counts = new Map<string, { label: string; count: number }>();
  for (const a of aircraft) {
    if (!a.onGround && (a.altFt == null || a.altFt > AIRPORT_ALT_FT)) continue;
    let nearest: Airport | null = null;
    let nearestNm = AIRPORT_NM;
    // Cells get narrow towards the poles; two each way covers 8 nm up to about 86 degrees.
    const across = Math.abs(a.lat) > 80 ? 2 : 1;
    for (let y = -1; y <= 1; y++) {
      for (let x = -across; x <= across; x++) {
        for (const p of cells.get(cell(Math.floor(a.lat) + y, Math.floor(a.lon) + x)) ?? []) {
          const d = distanceNm([p.lon, p.lat], [a.lon, a.lat]);
          if (d <= nearestNm) [nearest, nearestNm] = [p, d];
        }
      }
    }
    if (nearest)
      add(counts, nearest.icao, `${nearest.iata || nearest.icao} ${nearest.city || nearest.name}`);
  }
  return ranked(counts, limit);
}

/** What this page has received since it was opened. Kept in memory only. */
export interface TrafficSession {
  seen: Set<string>;
  peak: number;
  peakAt: number | null;
}

export const newSession = (): TrafficSession => ({ seen: new Set(), peak: 0, peakAt: null });

/** A page left open for weeks must not grow without end; from here on the dialog says "or more" with a plus. */
export const MAX_SEEN = 50_000;

export function recordTraffic(s: TrafficSession, aircraft: readonly Aircraft[], now: number): void {
  for (const a of aircraft) if (s.seen.size < MAX_SEEN) s.seen.add(a.hex);
  if (aircraft.length > s.peak) {
    s.peak = aircraft.length;
    s.peakAt = now;
  }
}

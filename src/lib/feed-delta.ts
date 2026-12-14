// Browser-safe wire format for the pushed live feed (dev-plan 20e, 20f).
// The server (feed-stream.ts) turns each tile's answer into a small message that carries only what changed since the
// last one; the browser (use-feed-stream.ts) applies it to its copy of the tile. Both sides import this file.
import type { Aircraft } from "./aircraft";
import type { AircraftKind } from "./aircraft-kind";

/**
 * Fields that almost never change for an aircraft in flight. They are sent once, when the aircraft enters a tile
 * (or when one of them changes), as the first part of a "full" row.
 * Order: hex, callsign, registration, type, description, operator, year, military (0/1), category, kind, kindLabel.
 */
export type StaticRow = [
  hex: string,
  callsign: string | null,
  registration: string | null,
  type: string | null,
  description: string | null,
  operator: string | null,
  year: number | null,
  military: 0 | 1,
  category: string | null,
  kind: AircraftKind,
  kindLabel: string,
];

/**
 * Fields that change with every report. Order: hex, lat, lon, altFt, onGround (0/1), gs, track, vRate, squawk,
 * seenPos (seconds since the position report, as of the message time).
 */
export type DynamicRow = [
  hex: string,
  lat: number,
  lon: number,
  altFt: number | null,
  onGround: 0 | 1,
  gs: number | null,
  track: number | null,
  vRate: number | null,
  squawk: string | null,
  seenPos: number,
];

/** A full row is the static row followed by the dynamic row without its repeated hex. */
export type FullRow = [...StaticRow, ...Tail<DynamicRow>];
type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;

const STATIC_LEN = 11;
const DYNAMIC_LEN = 10;

/** One tile's message. Short keys keep the stream small. */
export interface TileMessage {
  /** The tile key as the browser asked for it. */
  k: string;
  /** Server time of the message, ms. */
  t: number;
  /** Provider that answered. */
  s?: string;
  /** How old the data already was on the server, ms. */
  a?: number;
  /** A provider was busy or rate-limited (a fallback may still have answered). */
  b?: 1;
  /** The tile could not be refreshed; the text is shown to nobody, it only marks the tile failed. */
  e?: string;
  /** Replace the browser's whole copy of the tile (first message after subscribing). */
  f?: 1;
  /** Aircraft that entered the tile, or whose static fields changed: full rows. */
  n?: FullRow[];
  /** Aircraft already in the tile that changed: dynamic rows. */
  u?: DynamicRow[];
  /** Hexes that left the tile. */
  d?: string[];
}

/** 1e-5 degrees is about a metre, far below what the map can show. */
const round5 = (v: number) => Math.round(v * 1e5) / 1e5;
const round1 = (v: number) => Math.round(v * 10) / 10;

export function encodeStatic(a: Aircraft): StaticRow {
  return [
    a.hex,
    a.callsign,
    a.registration,
    a.type,
    a.description,
    a.operator,
    typeof a.year === "number" ? a.year : null,
    a.military ? 1 : 0,
    a.category,
    a.kind,
    a.kindLabel,
  ];
}

export function encodeDynamic(a: Aircraft): DynamicRow {
  return [
    a.hex,
    round5(a.lat),
    round5(a.lon),
    a.altFt,
    a.onGround ? 1 : 0,
    a.gs,
    a.track,
    a.vRate,
    a.squawk,
    round1(a.seenPos),
  ];
}

export const joinRow = (s: StaticRow, d: DynamicRow): FullRow =>
  [...s, ...d.slice(1)] as unknown as FullRow;

// -- Server side: what changed since the last message ------------------------------------------------------------

export interface Tracked {
  /** The static fields as one string, to compare cheaply. */
  st: string;
  dyn: DynamicRow;
  /** Server time that `dyn[9]` (seenPos) refers to. */
  at: number;
}

export type TileState = Map<string, Tracked>;

/**
 * A report newer than the one already sent has a smaller age than the old age plus the time since. One second of
 * slack covers rounding and clock jitter between two answers.
 */
const NEW_REPORT_SLACK_S = 1;

export interface TileDiff {
  n: FullRow[];
  u: DynamicRow[];
  d: string[];
  /** The state to keep for the next diff. */
  next: TileState;
}

/**
 * Compares a tile's new aircraft with the state last sent. An aircraft is "changed" when a field other than its age
 * differs, or when it has a newer position report (its age is smaller than the old age grown by the elapsed time).
 * An unchanged aircraft sends nothing: the browser ages it by itself, as it does for a cached poll result.
 */
export function diffTile(prev: TileState, aircraft: readonly Aircraft[], now: number): TileDiff {
  const next: TileState = new Map();
  const n: FullRow[] = [];
  const u: DynamicRow[] = [];
  for (const a of aircraft) {
    if (next.has(a.hex)) continue;
    const dyn = encodeDynamic(a);
    const staticRow = encodeStatic(a);
    const st = JSON.stringify(staticRow);
    const old = prev.get(a.hex);
    if (!old || old.st !== st) {
      n.push(joinRow(staticRow, dyn));
      next.set(a.hex, { st, dyn, at: now });
      continue;
    }
    const predictedAge = old.dyn[9] + (now - old.at) / 1000;
    let differs = dyn[9] < predictedAge - NEW_REPORT_SLACK_S;
    for (let i = 1; i < DYNAMIC_LEN - 1 && !differs; i++) differs = dyn[i] !== old.dyn[i];
    if (differs) {
      u.push(dyn);
      next.set(a.hex, { st, dyn, at: now });
    } else {
      next.set(a.hex, old);
    }
  }
  const d: string[] = [];
  for (const hex of prev.keys()) if (!next.has(hex)) d.push(hex);
  return { n, u, d, next };
}

/** Every aircraft of a tile as full rows with their age as of `now`, for a browser that has no copy yet. */
export function snapshotRows(state: TileState, now: number): FullRow[] {
  const rows: FullRow[] = [];
  for (const t of state.values()) {
    const dyn = [...t.dyn] as DynamicRow;
    dyn[9] = round1(dyn[9] + (now - t.at) / 1000);
    rows.push(joinRow(JSON.parse(t.st) as StaticRow, dyn));
  }
  return rows;
}

// -- Browser side: apply a message to the tile copy ---------------------------------------------------------------

export interface HeldAircraft {
  /** `seenPos` is its value at `at`. */
  aircraft: Aircraft;
  /** Browser time the row arrived. */
  at: number;
}

export type HeldTile = Map<string, HeldAircraft>;

function fromFull(row: FullRow): Aircraft {
  const a: Aircraft = {
    hex: row[0],
    callsign: row[1],
    registration: row[2],
    type: row[3],
    description: row[4],
    operator: row[5],
    lat: row[11] as number,
    lon: row[12] as number,
    altFt: row[13] as number | null,
    onGround: row[14] === 1,
    gs: row[15] as number | null,
    track: row[16] as number | null,
    vRate: row[17] as number | null,
    squawk: row[18] as string | null,
    category: row[8],
    kind: row[9],
    kindLabel: row[10],
    seenPos: row[19] as number,
  };
  if (typeof row[6] === "number") a.year = row[6];
  if (row[7] === 1) a.military = true;
  return a;
}

const isRow = (r: unknown, len: number): r is unknown[] =>
  Array.isArray(r) && r.length === len && typeof r[0] === "string";

/** True when a message has the shape the server sends. A browser drops the stream and polls when it does not. */
export function isTileMessage(m: unknown): m is TileMessage {
  if (!m || typeof m !== "object") return false;
  const x = m as Record<string, unknown>;
  if (typeof x["k"] !== "string" || typeof x["t"] !== "number") return false;
  const fullLen = STATIC_LEN + DYNAMIC_LEN - 1;
  if (x["n"] !== undefined && !(Array.isArray(x["n"]) && x["n"].every((r) => isRow(r, fullLen))))
    return false;
  if (
    x["u"] !== undefined &&
    !(Array.isArray(x["u"]) && x["u"].every((r) => isRow(r, DYNAMIC_LEN)))
  )
    return false;
  if (
    x["d"] !== undefined &&
    !(Array.isArray(x["d"]) && x["d"].every((h) => typeof h === "string"))
  )
    return false;
  return true;
}

/**
 * Applies a message to the held copy. Returns false when it cannot be applied (an update for an aircraft the browser
 * does not hold, or a change message before any full one): the caller then re-subscribes to get a fresh full copy.
 */
export function applyTileMessage(
  held: HeldTile,
  msg: TileMessage,
  receivedAt: number,
  hasBase: boolean,
): boolean {
  if (msg.e !== undefined) return true;
  if (!msg.f && !hasBase) return false;
  if (msg.f) held.clear();
  for (const hex of msg.d ?? []) held.delete(hex);
  for (const row of msg.n ?? []) held.set(row[0], { aircraft: fromFull(row), at: receivedAt });
  let ok = true;
  for (const row of msg.u ?? []) {
    const cur = held.get(row[0]);
    if (!cur) {
      ok = false;
      continue;
    }
    held.set(row[0], {
      aircraft: {
        ...cur.aircraft,
        lat: row[1],
        lon: row[2],
        altFt: row[3],
        onGround: row[4] === 1,
        gs: row[5],
        track: row[6],
        vRate: row[7],
        squawk: row[8],
        seenPos: row[9],
      },
      at: receivedAt,
    });
  }
  return ok;
}

/** The held aircraft with their age grown by the time since each arrived, like a cached poll result. */
export function heldAircraft(held: HeldTile, now: number): Aircraft[] {
  const out: Aircraft[] = [];
  for (const h of held.values()) {
    const ageS = Math.max(0, (now - h.at) / 1000);
    out.push(ageS < 0.5 ? h.aircraft : { ...h.aircraft, seenPos: h.aircraft.seenPos + ageS });
  }
  return out;
}

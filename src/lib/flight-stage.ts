import { distanceNm, routeProgress, type LatLon } from "./route-geometry";

/*
 * Stage of a flight in progress (Phase 11a), inferred only from what the aircraft broadcasts (on the ground or
 * not, ground speed, altitude, climb or descent rate, position) and, when the route is known, how far it is from
 * the two airports. It is an estimate: ADS-B says nothing about gates, clearances or schedules, and altitude is
 * measured above sea level, so low flying near high airports can be misread. Pure functions.
 */

export type FlightStage =
  | "gate-out"
  | "taxi-out"
  | "takeoff"
  | "climb"
  | "cruise"
  | "descent"
  | "approach"
  | "landing"
  | "taxi-in"
  | "gate-in";

export const STAGE_LABELS: Record<FlightStage, string> = {
  "gate-out": "At the gate",
  "taxi-out": "Taxiing out",
  takeoff: "Taking off",
  climb: "Climbing",
  cruise: "Cruising",
  descent: "Descending",
  approach: "On approach",
  landing: "Landing",
  "taxi-in": "Taxiing in",
  "gate-in": "Arrived at the gate",
};

/** The seven steps of the progress bar, in order. */
export const STEP_NAMES = [
  "Departure",
  "Takeoff",
  "Climb",
  "Cruise",
  "Descent",
  "Approach",
  "Arrival",
] as const;

const STEP_OF: Record<FlightStage, number> = {
  "gate-out": 0,
  "taxi-out": 0,
  takeoff: 1,
  climb: 2,
  cruise: 3,
  descent: 4,
  approach: 5,
  landing: 5,
  "taxi-in": 6,
  "gate-in": 6,
};

/** Which of the seven steps a stage belongs to (0 to 6). */
export function stageStep(stage: FlightStage): number {
  return STEP_OF[stage];
}

export interface StageInput {
  onGround: boolean;
  /** Ground speed, knots. */
  gs: number | null;
  /** Altitude above sea level, feet. */
  altFt: number | null;
  /** Vertical rate, ft/min. */
  vRate: number | null;
  lat: number;
  lon: number;
}

export interface StageRoute {
  origin: LatLon;
  destination: LatLon;
}

export const GATE_SPEED_KT = 2;
export const TAXI_MAX_KT = 30;
/** Within this distance of an airport the aircraft is "at" it. */
export const AT_AIRPORT_NM = 8;
export const APPROACH_NM = 40;
export const CLIMB_FPM = 300;
export const CRUISE_MIN_FT = 18_000;
export const APPROACH_MAX_FT = 10_000;

export interface StageResult {
  stage: FlightStage;
  label: string;
  step: number;
  /** Distance still to fly on the straight line to the destination, nm, when the route is known and airborne. */
  remainingNm: number | null;
  /** Minutes at the current ground speed over the straight line; null when unknown. A rough guide only. */
  etaMin: number | null;
  /** The route on file does not fit where the aircraft is (route data can be weeks old), so it was not used. */
  routeMismatch: boolean;
}

/** An airborne aircraft this far from the straight line between the airports is not flying that route. */
export const ROUTE_MISMATCH_NM = 150;
/** On the ground, farther than this from both airports means the same. */
export const GROUND_MISMATCH_NM = 60;

/**
 * How long a descent, approach or arrival seen earlier still counts as this flight's. Longer than a descent with a
 * long hold (a flight that turned back does land at its origin), and shorter than the gap between one day's arrival
 * and the next day's departure with the same callsign: about 5 hours after the longest flights.
 */
export const OLD_ARRIVAL_MS = 2 * 60 * 60_000;

/** The previous stage belongs to the end of a flight, long enough ago that it can be an earlier flight. */
export function isOldArrival(prev: FlightStage | null, prevAgeMs: number): boolean {
  return prev !== null && STEP_OF[prev] >= STEP_OF.descent && prevAgeMs > OLD_ARRIVAL_MS;
}

/**
 * The stage of one aircraft. `prevStage` is the stage seen last time (it settles cases the numbers cannot, such as
 * whether a stopped aircraft is about to leave or has just arrived), and `prevAgeMs` is how long ago it began.
 */
export function inferStage(
  a: StageInput,
  routeOnFile: StageRoute | null,
  prevStage: FlightStage | null,
  prevAgeMs = 0,
): StageResult {
  const here = { lat: a.lat, lon: a.lon };
  // The route comes from a database that can be weeks old: when the aircraft is clearly somewhere else, ignore it.
  let route = routeOnFile;
  let routeMismatch = false;
  if (routeOnFile) {
    const far = a.onGround
      ? distanceNm(routeOnFile.origin, here) > GROUND_MISMATCH_NM &&
        distanceNm(routeOnFile.destination, here) > GROUND_MISMATCH_NM
      : routeProgress(routeOnFile.origin, routeOnFile.destination, here, 120).offLineNm >
        ROUTE_MISMATCH_NM;
    if (far) {
      route = null;
      routeMismatch = true;
    }
  }
  const dOrigin = route ? distanceNm(route.origin, here) : null;
  const dDest = route ? distanceNm(route.destination, here) : null;
  const gs = a.gs ?? 0;
  const alt = a.altFt;
  const vr = a.vRate ?? 0;
  const atOrigin = dOrigin != null && dDest != null && dOrigin <= AT_AIRPORT_NM && dOrigin < dDest;
  const atDestination =
    dDest != null && dOrigin != null && dDest <= AT_AIRPORT_NM && dDest < dOrigin;
  // Callsigns are used again, often the next day. An old arrival is an earlier flight's when the aircraft is at its
  // origin, or when it moves on the ground somewhere that is not its destination. Parked anywhere else (or with no
  // route to tell) it is still the aircraft that arrived.
  const leavingAgain = atOrigin || (a.onGround && gs >= GATE_SPEED_KT && !atDestination);
  const prev = leavingAgain && isOldArrival(prevStage, prevAgeMs) ? null : prevStage;
  // Arrival side: it just came down from a descent or approach, or it is on the ground close to the
  // destination and nearer to it than to the origin.
  const arrivedSide =
    prev === "descent" ||
    prev === "approach" ||
    prev === "landing" ||
    prev === "taxi-in" ||
    prev === "gate-in" ||
    atDestination;
  let stage: FlightStage;
  if (a.onGround) {
    if (arrivedSide) {
      if (gs < GATE_SPEED_KT) stage = "gate-in";
      else if (
        gs >= TAXI_MAX_KT &&
        (prev === "approach" || prev === "descent" || prev === "landing")
      )
        stage = "landing";
      else stage = "taxi-in";
    } else if (gs >= TAXI_MAX_KT) stage = "takeoff";
    else if (gs < GATE_SPEED_KT) stage = "gate-out";
    else stage = "taxi-out";
  } else {
    const nearOrigin = dOrigin != null && dOrigin <= AT_AIRPORT_NM;
    const nearDest = dDest != null && dDest <= APPROACH_NM;
    if (prev === "takeoff" && vr > CLIMB_FPM && (alt == null || alt < 3000)) stage = "takeoff";
    else if (nearOrigin && vr > CLIMB_FPM && (alt == null || alt < 3000)) stage = "takeoff";
    else if (vr < -CLIMB_FPM) {
      // Low and descending is an approach, unless the route says the destination is still far away.
      stage = nearDest || (dDest == null && alt != null && alt < 3000) ? "approach" : "descent";
      // No route to tell: low and still descending after a descent is an approach.
      if (
        !route &&
        alt != null &&
        alt < APPROACH_MAX_FT / 2 &&
        (prev === "descent" || prev === "approach")
      )
        stage = "approach";
    } else if (vr > CLIMB_FPM) stage = "climb";
    else if (alt != null && alt >= CRUISE_MIN_FT) stage = "cruise";
    else if (nearDest && alt != null && alt < APPROACH_MAX_FT) stage = "approach";
    else if (prev === "approach" || prev === "descent") stage = prev;
    else if (alt != null && alt >= APPROACH_MAX_FT) stage = "cruise";
    else stage = prev === "cruise" ? "cruise" : "climb";
  }

  let remainingNm: number | null = null;
  let etaMin: number | null = null;
  if (route && !a.onGround) {
    const p = routeProgress(route.origin, route.destination, here, 120);
    // Straight-line distance to the destination (the aircraft may be off the line).
    remainingNm = dDest ?? p.remainingNm;
    if (gs >= 100 && remainingNm > 1) etaMin = Math.round((remainingNm / gs) * 60);
  }
  return {
    stage,
    label: STAGE_LABELS[stage],
    step: STEP_OF[stage],
    remainingNm,
    etaMin,
    routeMismatch,
  };
}

// ---------- history of stage changes ----------

export interface StageChange {
  stage: FlightStage;
  /** When it was first seen in this stage, ms. */
  at: number;
}

export interface FlightTrack {
  /** Newest last. */
  changes: StageChange[];
}

export const MAX_STAGE_CHANGES = 30;

/** Add a stage observation: a new entry only when the stage differs from the last one. */
export function recordStage(
  track: FlightTrack | undefined,
  stage: FlightStage,
  now: number,
): FlightTrack {
  const changes = track?.changes ?? [];
  const last = changes[changes.length - 1];
  if (last && last.stage === stage) return track ?? { changes };
  const next = [...changes, { stage, at: now }];
  return {
    changes: next.length > MAX_STAGE_CHANGES ? next.slice(next.length - MAX_STAGE_CHANGES) : next,
  };
}

/** How long ago the last recorded stage began, ms. 0 when there is none. */
export function stageAgeMs(track: FlightTrack | undefined, now: number): number {
  const last = track?.changes[track.changes.length - 1];
  return last ? now - last.at : 0;
}

/**
 * A track whose last change is older than this is dropped: it is an earlier flight. A stage is only recorded when it
 * begins, so this has to be longer than the longest cruise (about 18 hours), and it is under a day so that the same
 * callsign tomorrow starts clean where it can.
 */
export const TRACK_MAX_AGE_MS = 20 * 60 * 60_000;

/** The track, or undefined when it is too old to belong to the flight in view. */
export function freshTrack(track: FlightTrack | undefined, now: number): FlightTrack | undefined {
  return stageAgeMs(track, now) > TRACK_MAX_AGE_MS ? undefined : track;
}

export function currentStage(track: FlightTrack | undefined): FlightStage | null {
  return track?.changes[track.changes.length - 1]?.stage ?? null;
}

/** "-12 min" style: how long ago a stage began. */
export function sinceText(at: number, now: number): string {
  const min = Math.max(0, Math.round((now - at) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return min + " min ago";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? h + " h ago" : h + " h " + m + " min ago";
}

/** Stage changes worth a message for a watched flight. */
export function isNotableChange(from: FlightStage | null, to: FlightStage): boolean {
  if (from === null || from === to) return false;
  return to === "cruise" || to === "descent" || to === "approach" || to === "gate-in";
}

export const STAGE_MESSAGES: Partial<Record<FlightStage, string>> = {
  cruise: "has reached cruising altitude",
  descent: "has started to descend",
  approach: "is on approach",
  "gate-in": "has arrived at the gate",
};

// ---------- storage ----------

export const FLIGHT_STAGES_KEY = "skydeck:flight-stages";
const MAX_TRACKED = 30;

const STAGES = Object.keys(STAGE_LABELS) as FlightStage[];

export function sanitizeTracks(raw: unknown, now: number): Record<string, FlightTrack> {
  const out: Record<string, FlightTrack> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  let n = 0;
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_TRACKED) break;
    if (!/^[A-Z0-9]{3,10}$/.test(key) || !v || typeof v !== "object") continue;
    const list = (v as { changes?: unknown }).changes;
    if (!Array.isArray(list)) continue;
    const changes: StageChange[] = [];
    for (const c of list) {
      const s = c && typeof c === "object" ? (c as Record<string, unknown>) : null;
      if (
        s &&
        STAGES.includes(s["stage"] as FlightStage) &&
        typeof s["at"] === "number" &&
        Number.isFinite(s["at"])
      ) {
        changes.push({ stage: s["stage"] as FlightStage, at: s["at"] });
      }
    }
    const track = freshTrack({ changes: changes.slice(-MAX_STAGE_CHANGES) }, now);
    if (changes.length > 0 && track) {
      out[key] = track;
      n += 1;
    }
  }
  return out;
}

export function loadTracks(): Record<string, FlightTrack> {
  try {
    const raw = localStorage.getItem(FLIGHT_STAGES_KEY);
    return raw ? sanitizeTracks(JSON.parse(raw) as unknown, Date.now()) : {};
  } catch {
    return {};
  }
}

export function storeTracks(tracks: Record<string, FlightTrack>): void {
  try {
    localStorage.setItem(FLIGHT_STAGES_KEY, JSON.stringify(tracks));
  } catch {
    /* storage blocked or full */
  }
}

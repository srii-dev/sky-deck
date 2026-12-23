/*
 * "Look up" (Phase 24q): where each nearby aircraft stands in the sky of someone on the ground. Pure maths, no DOM.
 * Angles are degrees. The observer is taken to be at sea level, because the page does not know the height of the
 * ground there, and the altitude is the pressure altitude the aircraft reports.
 */
import type { Aircraft } from "./aircraft";
import { findAirport, type Airport } from "./airports";
import { destinationPoint, EARTH_RADIUS_NM, FT_PER_NM } from "./glide-ring";
import { distanceNm, type LatLon } from "./route-geometry";

const RAD = Math.PI / 180;

/** Aircraft are asked for within this distance: at 60 nm an airliner in cruise is about 5 degrees up. */
export const LOOK_RADIUS_NM = 60;
/** Lower than this, houses, trees and haze nearly always hide an aircraft. */
export const MIN_ELEVATION_DEG = 5;
/** A position older than this is left out: the aircraft can be anywhere by then. */
const MAX_AGE_S = 60;
/** Positions are moved forward along the track for at most this long. */
const MAX_AHEAD_S = 30;

export const wrap360 = (deg: number): number => ((deg % 360) + 360) % 360;
/** The signed difference a - b, between -180 and 180. */
export const angleDiff = (a: number, b: number): number => wrap360(a - b + 180) - 180;

/** Initial great-circle bearing from a to b, degrees true. */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const dLon = (b.lon - a.lon) * RAD;
  const y = Math.sin(dLon) * Math.cos(b.lat * RAD);
  const x =
    Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) -
    Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos(dLon);
  return wrap360(Math.atan2(y, x) / RAD);
}

/** Angle above the horizon of something `altFt` up, `distNm` away over the curved earth. Negative is below it. */
export function elevationDeg(distNm: number, altFt: number): number {
  const c = distNm / EARTH_RADIUS_NM;
  const ratio = EARTH_RADIUS_NM / (EARTH_RADIUS_NM + altFt / FT_PER_NM);
  return Math.atan2(Math.cos(c) - ratio, Math.sin(c)) / RAD;
}

export interface SkyAircraft {
  aircraft: Aircraft;
  /** Compass direction to look in, degrees true. */
  bearing: number;
  /** Degrees above the horizon: 0 is the horizon, 90 straight up. */
  elevation: number;
  distanceNm: number;
}

export const skyName = (a: Pick<Aircraft, "callsign" | "registration" | "hex">): string =>
  a.callsign ?? a.registration ?? a.hex.toUpperCase();

/**
 * The aircraft in the sky over `me`, highest first. `ageS` is how long ago the list arrived; each aircraft is moved
 * along its track by the age of its position, since a jet covers a mile in seven seconds.
 */
export function aircraftInSky(me: LatLon, aircraft: readonly Aircraft[], ageS = 0): SkyAircraft[] {
  const out: SkyAircraft[] = [];
  for (const a of aircraft) {
    const age = a.seenPos + ageS;
    if (a.onGround || a.altFt == null || a.altFt <= 0 || age > MAX_AGE_S) continue;
    let at: LatLon = a;
    if (a.gs != null && a.track != null) {
      const [lat, lon] = destinationPoint(
        a.lat,
        a.lon,
        (a.gs * Math.min(age, MAX_AHEAD_S)) / 3600,
        a.track,
      );
      at = { lat, lon };
    }
    const d = distanceNm(me, at);
    const elevation = elevationDeg(d, a.altFt);
    if (elevation < MIN_ELEVATION_DEG) continue;
    out.push({ aircraft: a, bearing: bearingDeg(me, at), elevation, distanceNm: d });
  }
  return out.sort((p, q) => q.elevation - p.elevation);
}

const POINTS = [
  "north",
  "north-east",
  "east",
  "south-east",
  "south",
  "south-west",
  "west",
  "north-west",
];

export const directionWord = (bearing: number): string =>
  POINTS[Math.round(wrap360(bearing) / 45) % 8]!;

/** Plain words for a height in the sky. */
export function heightWords(elevation: number): string {
  if (elevation >= 80) return "almost straight up";
  if (elevation >= 60) return "very high";
  if (elevation >= 35) return "about halfway up";
  if (elevation >= 15) return "fairly low";
  return "just above the horizon";
}

export function whereToLook(s: Pick<SkyAircraft, "bearing" | "elevation">): string {
  const deg = Math.round(s.elevation);
  const up = `${heightWords(deg)} (${deg}° up)`;
  return s.elevation >= 80 ? `Look ${up}` : `Look ${directionWord(s.bearing)}, ${up}`;
}

/** Where a point of the sky goes on a round chart of radius 1: straight up in the middle, north at the top, east right. */
export function domePoint(bearing: number, elevation: number): { x: number; y: number } {
  const r = 1 - Math.max(0, Math.min(90, elevation)) / 90;
  return { x: r * Math.sin(bearing * RAD), y: -r * Math.cos(bearing * RAD) };
}

/**
 * The place asked of the server: rounded to a tenth of a degree (about 6 nm), so the exact location stays in the
 * browser. The radius is widened by the most the rounding can move the centre.
 */
export function feedArea(me: LatLon): { lat: number; lon: number; radiusNm: number } {
  const round = (n: number) => Math.round(n * 10) / 10;
  return { lat: round(me.lat), lon: round(me.lon), radiusNm: LOOK_RADIUS_NM + 5 };
}

/** Reads "40.71, -74.01" (degrees, north and east positive), or null. */
export function parseCoordinates(text: string): LatLon | null {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

export interface Place extends LatLon {
  label: string;
}

/** A typed place: coordinates, or the code of an airport in the given list or the short built-in one. */
export function parsePlace(text: string, airports: readonly Airport[] = []): Place | null {
  const c = parseCoordinates(text);
  if (c) return { ...c, label: `${c.lat}, ${c.lon}` };
  const code = text.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,4}$/.test(code)) return null;
  const a = findAirport(code) ?? airports.find((x) => x.iata === code || x.icao === code);
  return a ? { lat: a.lat, lon: a.lon, label: `${a.name} (${a.iata || a.icao})` } : null;
}

// ---------- pointing a phone ----------

/** East, north, up. */
export type Vec = readonly [number, number, number];

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export interface Pose {
  /** Out of the back of the phone, where its camera looks. */
  forward: Vec;
  /** The right and the top of the picture on the screen. */
  right: Vec;
  up: Vec;
}

/**
 * How the phone is held, from the angles of a deviceorientation event (rotations about z, x, y in that order).
 * `turn` is added to the compass direction; `screenAngle` is screen.orientation.angle (90 when held sideways).
 */
export function devicePose(
  alpha: number,
  beta: number,
  gamma: number,
  turn = 0,
  screenAngle = 0,
): Pose {
  // alpha grows counter-clockwise, compass directions clockwise.
  const a = (alpha - turn) * RAD;
  const b = beta * RAD;
  const g = gamma * RAD;
  const [sa, ca, sb, cb, sg, cg] = [
    Math.sin(a),
    Math.cos(a),
    Math.sin(b),
    Math.cos(b),
    Math.sin(g),
    Math.cos(g),
  ];
  const x: Vec = [ca * cg - sa * sb * sg, sa * cg + ca * sb * sg, -cb * sg];
  const y: Vec = [-sa * cb, ca * cb, sb];
  const z: Vec = [ca * sg + sa * sb * cg, sa * sg - ca * sb * cg, cb * cg];
  const s = Math.sin(screenAngle * RAD);
  const c = Math.cos(screenAngle * RAD);
  const mix = (p: Vec, m: number, q: Vec, n: number): Vec => [
    p[0] * m + q[0] * n,
    p[1] * m + q[1] * n,
    p[2] * m + q[2] * n,
  ];
  return {
    forward: [-z[0], -z[1], -z[2]],
    right: mix(x, c, y, -s),
    up: mix(x, s, y, c),
  };
}

/** Where the back of the phone points. */
export function poseDirection(p: Pose): { bearing: number; elevation: number } {
  const [e, n, u] = p.forward;
  return {
    bearing: wrap360(Math.atan2(e, n) / RAD),
    elevation: Math.asin(Math.max(-1, Math.min(1, u))) / RAD,
  };
}

/** How to turn the phone from where it points to a place in the sky, such as "40° right and 10° up". */
export function howToTurn(pose: Pose, s: Pick<SkyAircraft, "bearing" | "elevation">): string {
  const at = poseDirection(pose);
  const side = Math.round(angleDiff(s.bearing, at.bearing));
  const up = Math.round(s.elevation - at.elevation);
  return `${Math.abs(side)}° ${side < 0 ? "left" : "right"} and ${Math.abs(up)}° ${up < 0 ? "down" : "up"}`;
}

/**
 * iPhones give an alpha that starts anywhere, plus the compass direction of the top edge. While the phone lies fairly
 * flat the two can be compared; the difference is the turn for devicePose. Null when the phone is held too upright to tell.
 */
export function compassTurn(
  alpha: number,
  beta: number,
  gamma: number,
  compass: number,
): number | null {
  if (Math.abs(beta) > 45 || Math.abs(gamma) > 45) return null;
  return angleDiff(compass, wrap360(-alpha));
}

/** The long side of a phone's main camera picture covers about this much. Phones differ. */
const LONG_SIDE_FOV_DEG = 65;

/**
 * Where a direction falls on the picture: x and y from the centre, in units of half the long side (so -1 to 1 along it),
 * y down. Null when it is behind the phone.
 */
export function onScreen(
  pose: Pose,
  bearing: number,
  elevation: number,
): { x: number; y: number } | null {
  const c = Math.cos(elevation * RAD);
  const v: Vec = [
    Math.sin(bearing * RAD) * c,
    Math.cos(bearing * RAD) * c,
    Math.sin(elevation * RAD),
  ];
  const f = dot(v, pose.forward);
  if (f <= 0.1) return null;
  const k = 1 / Math.tan((LONG_SIDE_FOV_DEG / 2) * RAD) / f;
  return { x: dot(v, pose.right) * k, y: -dot(v, pose.up) * k };
}

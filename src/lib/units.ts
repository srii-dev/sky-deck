export type UnitSystem = "aviation" | "metric" | "imperial";

export const UNIT_LABELS: Record<UnitSystem, string> = {
  aviation: "Aviation",
  metric: "Metric",
  imperial: "Imperial",
};

const FT_TO_M = 0.3048;
const KT_TO_KMH = 1.852;
const KT_TO_MPH = 1.150779;

// Math.round and toFixed keep the sign of a small negative number ("-0"). Adding 0 turns -0 into 0.

export function fmtAltitude(ft: number | null, u: UnitSystem): string {
  if (ft == null) return "—";
  if (u === "metric") return `${(Math.round(ft * FT_TO_M) + 0).toLocaleString("en-US")} m`;
  return `${(Math.round(ft) + 0).toLocaleString("en-US")} ft`;
}

export function fmtSpeed(kt: number | null, u: UnitSystem): string {
  if (kt == null) return "—";
  if (u === "metric") return `${Math.round(kt * KT_TO_KMH)} km/h`;
  if (u === "imperial") return `${Math.round(kt * KT_TO_MPH)} mph`;
  return `${Math.round(kt)} kt`;
}

export function fmtVerticalRate(fpm: number | null, u: UnitSystem): string {
  if (fpm == null) return "—";
  // The plus sign comes from the rounded value, so a rate that rounds to zero has no sign.
  if (u === "metric") {
    const mps = Number(((fpm * FT_TO_M) / 60).toFixed(1)) + 0;
    return `${mps > 0 ? "+" : ""}${mps.toFixed(1)} m/s`;
  }
  const rate = Math.round(fpm) + 0;
  return `${rate > 0 ? "+" : ""}${rate.toLocaleString("en-US")} ft/min`;
}

export function fmtHeading(deg: number | null): string {
  if (deg == null) return "—";
  // Wrapped into 1..360 as pilots and ATC read it: north is "360", never "000" (runway 36, "heading 360").
  const wrapped = ((Math.round(deg) % 360) + 360) % 360 || 360;
  return `${String(wrapped).padStart(3, "0")}°`;
}

export function compassPoint(deg: number | null): string {
  if (deg == null) return "";
  const pts = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return pts[Math.round((((deg % 360) + 360) % 360) / 45) % 8] ?? "";
}

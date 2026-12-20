/*
 * The map view remembered in this browser (`skydeck:view`). The stored text can come from an older version, a data
 * import or plain corruption, so every field is checked before it reaches MapLibre, which throws on a centre that
 * is not a finite number. Anything wrong falls back to the default for that field.
 */
export interface MapView {
  lat: number;
  lon: number;
  zoom: number;
  pitch: number;
  bearing: number;
}

const num = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : fallback;

const wrapLon = (lon: number): number =>
  lon >= -180 && lon <= 180 ? lon : ((((lon + 180) % 360) + 360) % 360) - 180;

/** Merge a parsed stored value into the default view, keeping only valid numbers in range. */
export function sanitizeSavedView(raw: unknown, base: MapView): MapView {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...base };
  const r = raw as Record<string, unknown>;
  return {
    lat: num(r["lat"], -90, 90, base.lat),
    // The map saves its centre as it is after panning past the date line (for example 190), so wrap it instead of dropping it.
    lon: wrapLon(num(r["lon"], -1e4, 1e4, base.lon)),
    zoom: num(r["zoom"], 0, 24, base.zoom),
    pitch: num(r["pitch"], 0, 85, base.pitch),
    bearing: num(r["bearing"], -360, 360, base.bearing),
  };
}

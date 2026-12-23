import { APP_NAME } from "@/config/brand";
import type { Aircraft } from "./aircraft";
import { fmtAltitude, fmtSpeed, type UnitSystem } from "./units";

/*
 * A picture of the map to save or share (Phase 24e). The map hands over a copy of its canvas; this adds a footer with
 * what is shown, the time and the credit of every source drawn. The credit is always part of the picture, because the
 * map licences ask for it wherever the map is shown. Built in the browser; nothing is uploaded.
 */

export interface MapImageLayers {
  basemap: "dark" | "light" | "satellite";
  terrain: boolean;
  radar: boolean;
  echoTops: boolean;
  lightning: boolean;
  /** SIGMETs, AIRMETs or pilot reports. */
  weatherReports: boolean;
  /** Class B, C and D or special use areas. */
  airspace: boolean;
  /** The line between the selected flight's origin and destination. */
  route: boolean;
  /** Provider of the latest aircraft positions. */
  source?: string | null | undefined;
}

export interface MapImageInfo {
  /** The moment the map shows (behind now, or a past moment in a replay). */
  at: Date;
  replay: boolean;
  aircraft:
    | (Pick<Aircraft, "callsign" | "registration" | "hex" | "type" | "altFt" | "gs"> & {
        onGround: boolean;
      })
    | null;
  units: UnitSystem;
  layers: MapImageLayers;
}

/** Longest side of the saved picture in pixels; a large screen at 3x would otherwise make a file too big to share. */
export const MAX_IMAGE_SIDE = 2560;

/** Short credit of everything the picture shows, for the footer. */
export function imageCredit(l: MapImageLayers): string {
  const parts = ["OpenFreeMap © OpenMapTiles, data © OpenStreetMap contributors"];
  if (l.basemap === "satellite")
    parts.unshift("Imagery © Esri, Vantor, Earthstar Geographics, and the GIS User Community");
  if (l.terrain) parts.push("Terrain: Mapzen / AWS Terrain Tiles");
  parts.push(
    "Aircraft: " + (l.source && l.source !== "none" ? l.source : "adsb.lol / airplanes.live"),
  );
  if (l.radar) parts.push("Radar: RainViewer");
  if (l.echoTops) parts.push("Echo tops: Iowa Environmental Mesonet");
  if (l.lightning) parts.push("Lightning: NOAA nowCOAST / NWS Ocean Prediction Center");
  if (l.weatherReports) parts.push("Weather: NOAA Aviation Weather Center");
  if (l.airspace) parts.push("Airspace: FAA");
  if (l.route) parts.push("Route: Virtual Radar Server standing data / adsb.lol");
  return parts.join(" · ");
}

/** "BAW123 · B77W · 35,000 ft · 480 kt", or null with nothing selected. */
export function imageCaption(info: MapImageInfo): string | null {
  const a = info.aircraft;
  if (!a) return null;
  return [
    a.callsign ?? a.registration ?? a.hex.toUpperCase(),
    a.type,
    a.onGround ? "on the ground" : a.altFt == null ? null : fmtAltitude(a.altFt, info.units),
    a.gs == null ? null : fmtSpeed(a.gs, info.units),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function imageTime(info: Pick<MapImageInfo, "at" | "replay">): string {
  const t = info.at.toISOString();
  return t.slice(0, 10) + " " + t.slice(11, 16) + " UTC" + (info.replay ? " (replay)" : "");
}

export function imageFilename(info: MapImageInfo): string {
  const name = info.aircraft?.callsign || info.aircraft?.registration || "map";
  const stamp = info.at.toISOString().slice(0, 16).replace(/[-:]/g, "");
  return `skydeck-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}Z.png`;
}

/** Splits text at spaces so every line fits; a single longer word keeps its own line. */
export function wrapText(text: string, max: number, measure: (s: string) => number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    const next = line ? line + " " + word : word;
    if (line && measure(next) > max) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** The picture's size for a map canvas: same shape, longest side at most MAX_IMAGE_SIDE, never enlarged. */
export function imageSize(width: number, height: number): { width: number; height: number } {
  const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height));
  return { width: Math.round(width * k), height: Math.round(height * k) };
}

const DISPLAY = '"Chakra Petch", system-ui, sans-serif';

/** Draws the map copy and its footer and encodes a PNG. `pixelRatio` is how many canvas pixels one CSS pixel has. */
export async function composeMapImage(
  map: HTMLCanvasElement,
  info: MapImageInfo,
  pixelRatio: number,
): Promise<Blob> {
  const size = imageSize(map.width, map.height);
  if (size.width === 0 || size.height === 0) throw new Error("The map is not ready yet.");
  // Text keeps its screen size, also after the picture was scaled down.
  const u = Math.max(1, pixelRatio * (size.width / map.width));
  const out = document.createElement("canvas");
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("This browser could not make the picture.");

  const pad = 12 * u;
  const inner = size.width - pad * 2;
  const headFont = `600 ${16 * u}px ${DISPLAY}`;
  const textFont = `500 ${13 * u}px ${DISPLAY}`;
  const smallFont = `400 ${10 * u}px ${DISPLAY}`;
  const measure = (font: string) => (s: string) => {
    ctx.font = font;
    return ctx.measureText(s).width;
  };
  // A canvas does not wait for a web font by itself. Without it the text is drawn in the system font.
  await Promise.all([headFont, textFont, smallFont].map((f) => document.fonts.load(f))).catch(
    () => undefined,
  );
  const time = imageTime(info);
  const caption = imageCaption(info);
  const rows: { text: string; font: string; color: string; height: number }[] = [
    { text: APP_NAME + "  " + time, font: headFont, color: "#f5b83d", height: 22 * u },
    ...(caption ? wrapText(caption, inner, measure(textFont)) : []).map((text) => ({
      text,
      font: textFont,
      color: "#e8eef4",
      height: 18 * u,
    })),
    ...wrapText(imageCredit(info.layers), inner, measure(smallFont)).map((text) => ({
      text,
      font: smallFont,
      color: "#a9b6c2",
      height: 14 * u,
    })),
  ];
  const footer = Math.ceil(rows.reduce((h, r) => h + r.height, 0) + pad * 1.5);

  // Setting the size clears the canvas and its font, so everything is drawn after it.
  out.width = size.width;
  out.height = size.height + footer;
  ctx.fillStyle = "#0f161d";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(map, 0, 0, size.width, size.height);
  ctx.textBaseline = "top";
  let y = size.height + pad * 0.75;
  for (const r of rows) {
    ctx.font = r.font;
    ctx.fillStyle = r.color;
    ctx.fillText(r.text, pad, y, inner);
    y += r.height;
  }
  return new Promise((resolve, reject) => {
    // toBlob throws when a tile from another site made the canvas unreadable; the promise turns that into a rejection.
    out.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("This browser could not make the picture."))),
      "image/png",
    );
  });
}

/** Whether this browser can hand a picture to another app. */
export function canShareImage(file: File): boolean {
  try {
    return (
      typeof navigator.share === "function" && navigator.canShare?.({ files: [file] }) === true
    );
  } catch {
    return false;
  }
}

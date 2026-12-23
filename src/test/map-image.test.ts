import { afterEach, describe, expect, it, vi } from "vitest";
import type { Map as MLMap } from "maplibre-gl";

import { captureMap } from "@/components/skydeck/flight-map/capture";
import { downloadBlob } from "@/lib/download";
import {
  canShareImage,
  imageCaption,
  imageCredit,
  imageFilename,
  imageSize,
  imageTime,
  MAX_IMAGE_SIDE,
  wrapText,
  type MapImageInfo,
} from "@/lib/map-image";

/* Pictures of the map (Phase 24e): the words and sizes. The drawing itself is checked in e2e/flows.spec.ts. */

const LAYERS: MapImageInfo["layers"] = {
  basemap: "dark",
  terrain: false,
  radar: false,
  echoTops: false,
  lightning: false,
  weatherReports: false,
  airspace: false,
  route: false,
  source: "adsb.lol",
};
const INFO: MapImageInfo = {
  at: new Date("2026-12-23T04:05:06Z"),
  replay: false,
  aircraft: {
    callsign: "BAW123",
    registration: "G-ABCD",
    hex: "400123",
    type: "B77W",
    altFt: 35000,
    gs: 480,
    onGround: false,
  },
  units: "aviation",
  layers: LAYERS,
};

describe("the footer", () => {
  it("always credits the map and the aircraft data", () => {
    const c = imageCredit(LAYERS);
    expect(c).toContain("OpenStreetMap");
    expect(c).toContain("Aircraft: adsb.lol");
    expect(c).not.toContain("Esri");
    expect(imageCredit({ ...LAYERS, source: "none" })).toContain("adsb.lol / airplanes.live");
  });

  it("credits each layer that is shown", () => {
    const c = imageCredit({
      ...LAYERS,
      basemap: "satellite",
      terrain: true,
      radar: true,
      echoTops: true,
      lightning: true,
      weatherReports: true,
      airspace: true,
      route: true,
    });
    for (const s of [
      "Esri",
      "Mapzen",
      "RainViewer",
      "Iowa",
      "Aviation Weather Center",
      "nowCOAST",
      "FAA",
      "Virtual Radar",
      "OpenStreetMap",
    ])
      expect(c).toContain(s);
  });

  it("describes the selected aircraft in the chosen units", () => {
    expect(imageCaption(INFO)).toBe("BAW123 · B77W · 35,000 ft · 480 kt");
    expect(imageCaption({ ...INFO, units: "metric" })).toContain("km/h");
    expect(imageCaption({ ...INFO, aircraft: null })).toBeNull();
    expect(
      imageCaption({
        ...INFO,
        aircraft: { ...INFO.aircraft!, callsign: null, type: null, onGround: true, gs: null },
      }),
    ).toBe("G-ABCD · on the ground");
  });

  it("says the time in UTC and marks a replay", () => {
    expect(imageTime(INFO)).toBe("2026-12-23 04:05 UTC");
    expect(imageTime({ ...INFO, replay: true })).toBe("2026-12-23 04:05 UTC (replay)");
  });

  it("wraps long lines and keeps a word that is too long whole", () => {
    expect(wrapText("aa bb cc", 5, (s) => s.length)).toEqual(["aa bb", "cc"]);
    expect(wrapText("aaaaaaaa b", 5, (s) => s.length)).toEqual(["aaaaaaaa", "b"]);
  });
});

describe("the file", () => {
  it("has a safe name", () => {
    expect(imageFilename(INFO)).toBe("skydeck-baw123-20261223T0405Z.png");
    expect(imageFilename({ ...INFO, aircraft: null })).toBe("skydeck-map-20261223T0405Z.png");
    expect(imageFilename({ ...INFO, aircraft: { ...INFO.aircraft!, callsign: "" } })).not.toContain(
      "skydeck--",
    );
    expect(imageFilename({ ...INFO, aircraft: { ...INFO.aircraft!, callsign: "../X Y" } })).toBe(
      "skydeck--x-y-20261223T0405Z.png",
    );
  });

  it("is never enlarged and at most MAX_IMAGE_SIDE long", () => {
    expect(imageSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(imageSize(5120, 2560)).toEqual({ width: MAX_IMAGE_SIDE, height: 1280 });
  });

  it("is downloaded under its name", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const urlApi = { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() };
    const blob = new Blob(["x"], { type: "image/png" });
    expect(downloadBlob("a.png", blob, { urlApi, later: (f) => f() })).toBe(true);
    expect(urlApi.createObjectURL).toHaveBeenCalledWith(blob);
    expect(click).toHaveBeenCalledOnce();
    click.mockRestore();
  });

  it("is only offered for sharing where the browser takes files", () => {
    const file = new File([], "a.png", { type: "image/png" });
    expect(canShareImage(file)).toBe(false);
    vi.stubGlobal("navigator", { share: () => undefined, canShare: () => true });
    expect(canShareImage(file)).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("captureMap", () => {
  afterEach(() => vi.useRealTimers());

  it("gives up with a message when the map never draws", async () => {
    vi.useFakeTimers();
    const map = { once: vi.fn(), off: vi.fn(), triggerRepaint: vi.fn() };
    const p = captureMap(map as unknown as MLMap);
    const check = expect(p).rejects.toThrow("not ready");
    vi.advanceTimersByTime(5000);
    await check;
    expect(map.off).toHaveBeenCalled();
  });
});

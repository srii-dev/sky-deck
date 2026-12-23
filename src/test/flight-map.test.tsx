import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import FlightMap from "@/components/skydeck/FlightMap";
import type { FlightMapProps } from "@/components/skydeck/FlightMap";
import { applyNight } from "@/components/skydeck/night-layers";
import type { MapCtx } from "@/components/skydeck/flight-map/types";

const h = vi.hoisted(() => ({ styleLoad: [] as (() => void)[] }));

// Only the parts FlightMap itself touches: the layers and the camera have their own tests.
vi.mock("maplibre-gl", () => ({
  setWorkerUrl: () => {},
  NavigationControl: class {},
  ScaleControl: class {},
  Map: class {
    getCanvas = () => document.createElement("canvas");
    getStyle = () => ({ layers: [] });
    getSource() {}
    getLayer() {}
    addControl() {}
    on(event: string, fn: () => void) {
      if (event === "style.load") h.styleLoad.push(fn);
    }
    off() {}
    remove() {}
  },
}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "" }));
vi.mock("@/components/skydeck/night-layers", () => ({ applyNight: vi.fn() }));
vi.mock("@/components/skydeck/flight-map/animation-loop", () => ({
  startAnimationLoop: () => () => {},
}));
vi.mock("@/components/skydeck/flight-map/interactions", () => ({
  installInteractions: () => {},
  installRulerMouseLeave: () => {},
}));
vi.mock("@/components/skydeck/flight-map/camera", async (original) => ({
  ...(await original<object>()),
  installViewportReporting: () => {},
  useCamera: () => {},
}));
vi.mock("@/components/skydeck/flight-map/scene", () => ({
  applyTerrain: () => {},
  deferredSceneScheduler: () => ({ schedule: () => {}, cancel: () => {} }),
}));
vi.mock("@/components/skydeck/flight-map/styles", () => ({
  installStyleFallback: () => {},
  styleFor: () => "",
}));
vi.mock("@/components/skydeck/flight-map/overlays", () => ({
  installOverlays: (ctx: MapCtx) => (ctx.styleReadyRef.current = true),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("moves the day and night line every minute, also when it was on before the style had loaded", () => {
  vi.useFakeTimers();
  const night = vi.mocked(applyNight);
  const props = {
    aircraft: [],
    selectedHex: null,
    trail: [],
    basemap: "dark",
    onViewportChange: () => {},
    onSelect: () => {},
    flyTarget: null,
  } as unknown as FlightMapProps;
  const { rerender } = render(<FlightMap {...props} nightShade />);
  expect(night).not.toHaveBeenCalled();
  act(() => h.styleLoad.forEach((fn) => fn()));
  vi.advanceTimersByTime(120_000);
  expect(night).toHaveBeenCalledTimes(2);
  const [first, second] = night.mock.calls.map((c) => c[2].getTime());
  expect(second! - first!).toBe(60_000);

  // Switched off: drawn once more (which removes it), then no timer.
  rerender(<FlightMap {...props} nightShade={false} />);
  expect(night.mock.lastCall![1]).toBe(false);
  night.mockClear();
  vi.advanceTimersByTime(120_000);
  expect(night).not.toHaveBeenCalled();
});

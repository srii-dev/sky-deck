import { describe, expect, it } from "vitest";
import { sanitizeSavedView } from "@/lib/view-storage";

const BASE = { lat: 40.72, lon: -73.95, zoom: 8.3, pitch: 45, bearing: -15 };

describe("sanitizeSavedView", () => {
  it("keeps a valid saved view", () => {
    const v = { lat: 51.5, lon: -0.12, zoom: 10, pitch: 30, bearing: 90 };
    expect(sanitizeSavedView(v, BASE)).toEqual(v);
  });
  it("falls back per field for wrong types, NaN-like and out-of-range values", () => {
    expect(
      sanitizeSavedView({ lat: "51", lon: null, zoom: 99, pitch: -5, bearing: 12 }, BASE),
    ).toEqual({ ...BASE, bearing: 12 });
    expect(sanitizeSavedView({ lat: 120, lon: 1e9 }, BASE)).toEqual(BASE);
  });
  it("wraps a longitude saved past the date line", () => {
    expect(sanitizeSavedView({ lat: 0, lon: 190 }, BASE).lon).toBe(-170);
    expect(sanitizeSavedView({ lat: 0, lon: -200 }, BASE).lon).toBe(160);
  });
  it("drops unknown keys and non-object values", () => {
    expect(sanitizeSavedView({ lat: 1, lon: 2, evil: 1 }, BASE)).not.toHaveProperty("evil");
    for (const bad of [null, 5, "x", [1, 2], undefined])
      expect(sanitizeSavedView(bad, BASE)).toEqual(BASE);
  });
  it("does not change the base object", () => {
    const out = sanitizeSavedView(null, BASE);
    expect(out).not.toBe(BASE);
  });
});

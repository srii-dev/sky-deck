import { describe, expect, it } from "vitest";
import {
  compassPoint,
  fmtAltitude,
  fmtHeading,
  fmtSpeed,
  fmtVerticalRate,
  type UnitSystem,
} from "@/lib/units";

const ALL: UnitSystem[] = ["aviation", "metric", "imperial"];

describe("units", () => {
  it("shows a dash for missing values in every system", () => {
    for (const u of ALL) {
      expect(fmtAltitude(null, u)).toBe("—");
      expect(fmtSpeed(null, u)).toBe("—");
      expect(fmtVerticalRate(null, u)).toBe("—");
    }
    expect(fmtHeading(null)).toBe("—");
    expect(compassPoint(null)).toBe("");
  });

  it("formats altitude in feet, or in metres for metric", () => {
    expect(fmtAltitude(35000, "aviation")).toBe("35,000 ft");
    expect(fmtAltitude(35000, "imperial")).toBe("35,000 ft");
    expect(fmtAltitude(35000, "metric")).toBe("10,668 m");
    expect(fmtAltitude(0, "metric")).toBe("0 m");
  });

  it("formats speed in knots, km/h or mph", () => {
    expect(fmtSpeed(100, "aviation")).toBe("100 kt");
    expect(fmtSpeed(100, "metric")).toBe("185 km/h");
    expect(fmtSpeed(100, "imperial")).toBe("115 mph");
  });

  it("formats vertical rate with a plus sign for climbs", () => {
    expect(fmtVerticalRate(1500, "aviation")).toBe("+1,500 ft/min");
    expect(fmtVerticalRate(-800, "imperial")).toBe("-800 ft/min");
    expect(fmtVerticalRate(0, "aviation")).toBe("0 ft/min");
    expect(fmtVerticalRate(1200, "metric")).toBe("+6.1 m/s");
    expect(fmtVerticalRate(-1200, "metric")).toBe("-6.1 m/s");
  });

  it("never puts a sign on a value that rounds to zero", () => {
    expect(fmtAltitude(-1, "metric")).toBe("0 m");
    expect(fmtAltitude(-0.4, "aviation")).toBe("0 ft");
    expect(fmtAltitude(-100, "metric")).toBe("-30 m");
    for (const fpm of [-5, 5]) expect(fmtVerticalRate(fpm, "metric")).toBe("0.0 m/s");
    for (const fpm of [-0.4, 0.4]) expect(fmtVerticalRate(fpm, "aviation")).toBe("0 ft/min");
    expect(fmtVerticalRate(64, "metric")).toBe("+0.3 m/s");
    expect(fmtVerticalRate(-64, "metric")).toBe("-0.3 m/s");
  });

  it("pads headings to three digits and wraps them into 1 to 360 (north is 360, never 000)", () => {
    expect(fmtHeading(5)).toBe("005°");
    expect(fmtHeading(0)).toBe("360°");
    expect(fmtHeading(0.4)).toBe("360°");
    expect(fmtHeading(720)).toBe("360°");
    expect(fmtHeading(359.6)).toBe("360°");
    expect(fmtHeading(360)).toBe("360°");
    expect(fmtHeading(450)).toBe("090°");
    expect(fmtHeading(-10)).toBe("350°");
  });

  it("names the eight compass points, including for negative and large angles", () => {
    expect(compassPoint(0)).toBe("N");
    expect(compassPoint(44)).toBe("NE");
    expect(compassPoint(180)).toBe("S");
    expect(compassPoint(337)).toBe("NW");
    expect(compassPoint(359)).toBe("N");
    expect(compassPoint(-90)).toBe("W");
    expect(compassPoint(450)).toBe("E");
  });
});

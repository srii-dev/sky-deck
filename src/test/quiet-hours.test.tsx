import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { useAlertRules } from "@/hooks/use-alert-rules";
import { useQuietHours } from "@/hooks/use-quiet-hours";
import { useWatchAlerts } from "@/hooks/use-watch-alerts";
import type { Aircraft } from "@/lib/aircraft";
import { storeRules } from "@/lib/alert-rules";
import {
  cleanQuietWindow,
  DEFAULT_QUIET,
  heldSummary,
  inWindow,
  isQuietInZone,
  loadQuiet,
  minuteToTime,
  quietWindow,
  QUIET_KEY,
  sanitizeQuiet,
  storeQuiet,
  timeToMinute,
} from "@/lib/quiet-hours";

/* Quiet hours (Phase 24m): the window maths, the stored choice, and messages held back in the page. */

const NIGHT = { from: 22 * 60, to: 7 * 60 };

describe("the quiet window", () => {
  it("crosses midnight, includes its start and leaves out its end", () => {
    expect(inWindow(NIGHT, 22 * 60)).toBe(true);
    expect(inWindow(NIGHT, 3 * 60)).toBe(true);
    expect(inWindow(NIGHT, 7 * 60)).toBe(false);
    expect(inWindow(NIGHT, 12 * 60)).toBe(false);
  });

  it("works inside one day, and equal ends are empty", () => {
    const nap = { from: 13 * 60, to: 15 * 60 };
    expect(inWindow(nap, 14 * 60)).toBe(true);
    expect(inWindow(nap, 15 * 60)).toBe(false);
    expect(inWindow({ from: 60, to: 60 }, 60)).toBe(false);
  });

  it("follows daylight saving time in the window's own zone", () => {
    const w = { ...NIGHT, tz: "America/New_York" };
    // 11:30 UTC is 06:30 in winter (quiet) and 07:30 in summer (not quiet).
    expect(isQuietInZone(w, Date.UTC(2026, 0, 15, 11, 30))).toBe(true);
    expect(isQuietInZone(w, Date.UTC(2026, 6, 15, 11, 30))).toBe(false);
    // Midnight must read as minute 0, not 24:00.
    expect(isQuietInZone({ from: 0, to: 5, tz: "UTC" }, Date.UTC(2026, 0, 1, 0, 2))).toBe(true);
  });

  it("never holds anything back for an unknown zone", () => {
    expect(isQuietInZone({ from: 0, to: 1439, tz: "Mars/Olympus" }, Date.now())).toBe(false);
  });

  it("is only sent while it is on and not empty", () => {
    expect(quietWindow({ on: true, ...NIGHT }, "UTC")).toEqual({ ...NIGHT, tz: "UTC" });
    expect(quietWindow({ on: false, ...NIGHT }, "UTC")).toBeNull();
    expect(quietWindow({ on: true, from: 5, to: 5 }, "UTC")).toBeNull();
    expect(quietWindow({ on: true, ...NIGHT }, null)).toBeNull();
  });

  it("drops windows a database row should not hold", () => {
    expect(cleanQuietWindow({ ...NIGHT, tz: "UTC", extra: 1 })).toEqual({ ...NIGHT, tz: "UTC" });
    for (const bad of [
      null,
      "x",
      {},
      { ...NIGHT },
      { ...NIGHT, tz: "" },
      { ...NIGHT, tz: "x".repeat(65) },
      { from: -1, to: 10, tz: "UTC" },
      { from: 1.5, to: 10, tz: "UTC" },
      { from: 0, to: 1440, tz: "UTC" },
    ])
      expect(cleanQuietWindow(bad)).toBeNull();
  });
});

describe("the stored choice", () => {
  beforeEach(() => localStorage.clear());

  it("is off by default and survives a round trip", () => {
    expect(loadQuiet()).toEqual(DEFAULT_QUIET);
    storeQuiet({ on: true, from: 60, to: 120 });
    expect(loadQuiet()).toEqual({ on: true, from: 60, to: 120 });
  });

  it("replaces broken parts with the defaults", () => {
    expect(sanitizeQuiet({ on: "yes", from: 9999, to: 30 })).toEqual({ ...DEFAULT_QUIET, to: 30 });
    localStorage.setItem(QUIET_KEY, "{broken");
    expect(loadQuiet()).toEqual(DEFAULT_QUIET);
  });

  it("reads and writes the times a time input uses", () => {
    expect(minuteToTime(1350)).toBe("22:30");
    expect(timeToMinute("22:30")).toBe(1350);
    expect(timeToMinute("07:05:00")).toBe(425);
    for (const bad of ["", "24:00", "7:00", "12:75"]) expect(timeToMinute(bad)).toBeNull();
  });
});

describe("messages in the page", () => {
  beforeEach(() => {
    localStorage.clear();
    toast.mockClear();
    toast.error.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 15, 23, 0));
  });
  afterEach(() => vi.useRealTimers());

  const plane = (p: Partial<Aircraft> = {}): Aircraft => ({
    hex: "abc123",
    callsign: "UAL1",
    registration: null,
    type: "B77W",
    description: null,
    operator: null,
    lat: 40,
    lon: -70,
    altFt: 5000,
    onGround: false,
    gs: 300,
    track: 0,
    vRate: 0,
    squawk: "1200",
    category: null,
    kind: "widebody",
    kindLabel: "Heavy jet",
    seenPos: 1,
    ...p,
  });

  it("holds rule messages back and sums them up once when quiet hours end", () => {
    storeQuiet({ on: true, ...NIGHT });
    storeRules([
      {
        id: "r1",
        name: "Heavies",
        enabled: true,
        createdAt: 1,
        conditions: { kinds: ["widebody"] },
      },
    ]);
    const { rerender } = renderHook(
      ({ aircraft }: { aircraft: Aircraft[] }) => {
        const { hold } = useQuietHours();
        useAlertRules({ aircraft, enabled: true, onShow: () => undefined, hold });
      },
      { initialProps: { aircraft: [] as Aircraft[] } },
    );
    // The first update with rules only learns; the next one brings a new aircraft.
    rerender({ aircraft: [] });
    rerender({ aircraft: [plane()] });
    expect(toast).not.toHaveBeenCalled();
    act(() => {
      vi.setSystemTime(new Date(2026, 0, 16, 7, 0));
      vi.advanceTimersByTime(30_000);
    });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]![0]).toBe(heldSummary(1));
    act(() => void vi.advanceTimersByTime(120_000));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("still shows an emergency squawk of a watched aircraft", () => {
    storeQuiet({ on: true, ...NIGHT });
    const watch = [{ kind: "aircraft" as const, key: "abc123", label: "UAL1", addedAt: 1 }];
    const { rerender } = renderHook(
      ({ aircraft }: { aircraft: Aircraft[] }) => {
        const { hold } = useQuietHours();
        useWatchAlerts({ aircraft, watch, enabled: true, onShow: () => undefined, hold });
      },
      { initialProps: { aircraft: [plane()] } },
    );
    rerender({ aircraft: [plane({ squawk: "7700" })] });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("gives the summary at once when quiet hours are switched off", () => {
    storeQuiet({ on: true, ...NIGHT });
    const { result } = renderHook(() => useQuietHours());
    let held = false;
    act(() => {
      held = result.current.hold();
      result.current.hold();
    });
    expect(held).toBe(true);
    act(() => result.current.setQuiet({ on: false }));
    expect(toast.mock.calls[0]![0]).toBe(heldSummary(2));
    expect(result.current.hold()).toBe(false);
  });
});

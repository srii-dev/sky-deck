import { describe, expect, it } from "vitest";
import {
  ALTITUDE_STOPS,
  ALT_FILTER_MAX,
  EMERGENCY_COLOR,
  GROUND_COLOR,
  activeFilterCount,
  airlineCode,
  altitudeColor,
  DATA_BUSY_MESSAGE,
  DEFAULT_FILTERS,
  flightStatus,
  isConfirmedEmergency,
  isEmergency,
  nextEmergencyMemory,
  passesFilters,
  pickFresherAircraft,
  presentEmergency,
  resolveFeedNotices,
  squawkMeaning,
  type Aircraft,
  type EmergencyObservation,
} from "@/lib/aircraft";
import { fmtAltitude, fmtSpeed, fmtVerticalRate } from "@/lib/units";

const base: Aircraft = {
  hex: "abc123",
  callsign: "UAL130",
  registration: "N24973",
  type: "B789",
  description: null,
  operator: null,
  lat: 0,
  lon: 0,
  altFt: 35000,
  onGround: false,
  gs: 450,
  track: 90,
  vRate: 0,
  squawk: "1200",
  category: "A5",
  kind: "widebody",
  kindLabel: "Heavy jet",
  seenPos: 0,
};

describe("emergency squawks", () => {
  it("flags 7500, 7600 and 7700 only", () => {
    expect(["7500", "7600", "7700"].every(isEmergency)).toBe(true);
    expect(isEmergency("1200")).toBe(false);
  });
  it("does not match words that every object has as a key", () => {
    for (const word of ["constructor", "toString", "__proto__"]) {
      expect(isEmergency(word), word).toBe(false);
      expect(squawkMeaning(word), word).toBeNull();
    }
  });
  it("emergency-only filter hides normal traffic", () => {
    const f = { ...DEFAULT_FILTERS, emergencyOnly: true };
    expect(passesFilters(base, f)).toBe(false);
    expect(passesFilters({ ...base, squawk: "7700" }, f)).toBe(true);
  });
});

describe("emergency confirmation", () => {
  const obs = (over: Partial<EmergencyObservation> = {}): EmergencyObservation => ({
    hex: "abc123",
    squawk: "7700",
    seenPos: 1,
    freshlyFetched: true,
    observedAt: 0,
    ...over,
  });
  const ac = { hex: "abc123", squawk: "7700", seenPos: 1 };

  it("does not confirm the first fresh sample", () => {
    const memory = nextEmergencyMemory({}, [obs()]);
    expect(memory["abc123"]?.count).toBe(1);
    expect(isConfirmedEmergency(memory, ac)).toBe(false);
    const shown = presentEmergency({ ...base, squawk: "7700" }, memory);
    expect(shown.squawk).toBeNull();
    expect(shown.reportedSquawk).toBe("7700");
  });

  it("confirms the same code on a second fresh sample at least 5s later", () => {
    const first = nextEmergencyMemory({}, [obs()]);
    const second = nextEmergencyMemory(first, [obs({ observedAt: 5000 })]);
    expect(second["abc123"]?.count).toBe(2);
    expect(isConfirmedEmergency(second, ac)).toBe(true);
    expect(presentEmergency({ ...base, squawk: "7700" }, second).squawk).toBe("7700");
  });

  it("does not count a fresh sample from an immediate refresh inside 5s", () => {
    const first = nextEmergencyMemory({}, [obs()]);
    const second = nextEmergencyMemory(first, [obs({ observedAt: 4999 })]);
    expect(second["abc123"]?.count).toBe(1);
    expect(isConfirmedEmergency(second, ac)).toBe(false);
  });

  it("does not count a cached circle response", () => {
    const first = nextEmergencyMemory({}, [obs()]);
    const inside = nextEmergencyMemory(first, [obs({ observedAt: 1000, freshlyFetched: false })]);
    const later = nextEmergencyMemory(inside, [obs({ observedAt: 8000, freshlyFetched: false })]);
    expect(inside["abc123"]?.count).toBe(1);
    expect(later["abc123"]?.count).toBe(1);
  });

  it("ignores an emergency squawk with seenPos over 30s", () => {
    const memory = nextEmergencyMemory({}, [obs({ seenPos: 31 })]);
    expect(memory["abc123"]).toBeUndefined();
    const counted = nextEmergencyMemory({}, [obs({ seenPos: 30 })]);
    expect(counted["abc123"]?.count).toBe(1);
    expect(
      isConfirmedEmergency(
        { abc123: { code: "7700", count: 2, lastCountedAt: 0 } },
        { ...ac, seenPos: 31 },
      ),
    ).toBe(false);
  });

  it("resets when the code changes and clears when the code is normal or the hex leaves", () => {
    const first = nextEmergencyMemory({}, [obs()]);
    const changed = nextEmergencyMemory(first, [obs({ observedAt: 5000, squawk: "7600" })]);
    expect(changed["abc123"]).toEqual({ code: "7600", count: 1, lastCountedAt: 5000 });
    expect(
      nextEmergencyMemory(first, [obs({ squawk: "1200", observedAt: 5000 })])["abc123"],
    ).toBeUndefined();
    expect(nextEmergencyMemory(first, [])["abc123"]).toBeUndefined();
  });
});

describe("overlap merge", () => {
  it("keeps the whole fresher record, including its squawk", () => {
    const older = { ...base, seenPos: 8, squawk: "7700", lat: 2 };
    const newer = { ...base, seenPos: 1, squawk: "1200", lat: 1 };
    expect(pickFresherAircraft(older, newer)).toEqual(newer);
    expect(pickFresherAircraft(newer, older)).toEqual(newer);
    const fresherEmergency = { ...base, seenPos: 1, squawk: "7700", lat: 3 };
    expect(pickFresherAircraft(older, fresherEmergency)).toMatchObject({
      squawk: "7700",
      lat: 3,
      seenPos: 1,
    });
  });

  it("keeps the first record when seenPos ties", () => {
    const first = { ...base, seenPos: 4, squawk: "1200", lat: 1 };
    const second = { ...base, seenPos: 4, squawk: "7700", lat: 9 };
    expect(pickFresherAircraft(first, second)).toBe(first);
  });
});

describe("feed notices", () => {
  it("uses the hard message only when every circle failed", () => {
    expect(resolveFeedNotices({ circles: 3, failed: 3, fallbackBusy: true })).toEqual({
      error: DATA_BUSY_MESSAGE,
      backup: false,
      areasMissing: false,
    });
  });

  it("shows a backup notice when a fallback answered and data arrived", () => {
    expect(resolveFeedNotices({ circles: 2, failed: 0, fallbackBusy: true })).toEqual({
      error: null,
      backup: true,
      areasMissing: false,
    });
  });

  it("shows a soft notice when some circles failed", () => {
    expect(resolveFeedNotices({ circles: 3, failed: 1, fallbackBusy: false })).toEqual({
      error: null,
      backup: false,
      areasMissing: true,
    });
  });

  it("shows nothing when every circle succeeded on the primary source", () => {
    expect(resolveFeedNotices({ circles: 2, failed: 0, fallbackBusy: false })).toEqual({
      error: null,
      backup: false,
      areasMissing: false,
    });
  });
});

describe("flight status", () => {
  it("classifies by vertical rate and ground state", () => {
    expect(flightStatus({ onGround: true, vRate: 0 })).toBe("ground");
    expect(flightStatus({ onGround: false, vRate: 1500 })).toBe("climbing");
    expect(flightStatus({ onGround: false, vRate: -1200 })).toBe("descending");
    expect(flightStatus({ onGround: false, vRate: 100 })).toBe("cruising");
  });
});

describe("filters", () => {
  it("hide ground traffic removes aircraft on ground", () => {
    expect(
      passesFilters({ ...base, onGround: true }, { ...DEFAULT_FILTERS, hideGround: true }),
    ).toBe(false);
  });
  it("altitude range and airline", () => {
    expect(passesFilters(base, { ...DEFAULT_FILTERS, altMax: 30000 })).toBe(false);
    expect(passesFilters(base, { ...DEFAULT_FILTERS, airline: "UAL" })).toBe(true);
    expect(passesFilters(base, { ...DEFAULT_FILTERS, airline: "DAL" })).toBe(false);
  });
});

describe("units", () => {
  it("converts across aviation, metric and imperial", () => {
    expect(fmtAltitude(10000, "metric")).toBe("3,048 m");
    expect(fmtSpeed(100, "aviation")).toBe("100 kt");
    expect(fmtSpeed(100, "metric")).toBe("185 km/h");
    expect(fmtSpeed(100, "imperial")).toBe("115 mph");
    expect(fmtVerticalRate(1000, "metric")).toBe("+5.1 m/s");
  });
});

describe("airlineCode", () => {
  it("takes the three letters before the flight number, in upper case", () => {
    expect(airlineCode("UAL130")).toBe("UAL");
    expect(airlineCode("  dal45a ")).toBe("DAL");
  });
  it("gives null for registrations, short or missing callsigns", () => {
    expect(airlineCode("N123AB")).toBeNull();
    expect(airlineCode("AB12")).toBeNull();
    expect(airlineCode("UALX30")).toBeNull();
    expect(airlineCode("")).toBeNull();
    expect(airlineCode(null)).toBeNull();
  });
});

describe("activeFilterCount", () => {
  it("is 0 for the defaults and counts each kind of filter once", () => {
    expect(activeFilterCount(DEFAULT_FILTERS)).toBe(0);
    expect(activeFilterCount({ ...DEFAULT_FILTERS, altMin: 1000, altMax: 20000 })).toBe(1);
    expect(activeFilterCount({ ...DEFAULT_FILTERS, altMax: ALT_FILTER_MAX - 1 })).toBe(1);
    expect(activeFilterCount({ ...DEFAULT_FILTERS, type: "B73" })).toBe(1);
    expect(
      activeFilterCount({
        altMin: 500,
        altMax: 30000,
        type: "A32",
        airline: "DAL",
        hideGround: true,
        emergencyOnly: true,
      }),
    ).toBe(5);
  });
});

describe("altitudeColor", () => {
  it("is grey on the ground or without an altitude", () => {
    expect(altitudeColor(30000, true)).toBe(GROUND_COLOR);
    expect(altitudeColor(null)).toBe(GROUND_COLOR);
  });
  it("uses the end colours below the first and above the last stop", () => {
    expect(altitudeColor(-500)).toBe(ALTITUDE_STOPS[0]![1]);
    expect(altitudeColor(0)).toBe(ALTITUDE_STOPS[0]![1]);
    expect(altitudeColor(80000)).toBe(ALTITUDE_STOPS.at(-1)![1]);
  });
  it("hits a stop colour exactly and mixes halfway between two stops", () => {
    expect(altitudeColor(6000)).toBe("rgb(245,166,35)");
    // Halfway from #f5a623 (6,000 ft) to #c6e046 (14,000 ft).
    expect(altitudeColor(10000)).toBe("rgb(222,195,53)");
  });
  it("keeps its colours distinct from the emergency colour", () => {
    expect(ALTITUDE_STOPS.map(([, c]) => c)).not.toContain(EMERGENCY_COLOR);
  });
});

describe("squawkMeaning", () => {
  it("names the emergency codes and the common VFR and no-code squawks", () => {
    expect(squawkMeaning("7700")).toBe("General emergency");
    expect(squawkMeaning("1200")).toBe("VFR, North America");
    expect(squawkMeaning("7000")).toBe("VFR, Europe");
    expect(squawkMeaning("2000")).toBe("No code assigned yet");
  });
  it("says nothing about other codes or a missing one", () => {
    expect(squawkMeaning("3401")).toBeNull();
    expect(squawkMeaning(null)).toBeNull();
    expect(squawkMeaning(undefined)).toBeNull();
  });
});

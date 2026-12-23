import { describe, expect, it } from "vitest";

import { parseRuleText } from "@/lib/alert-rule-parser";
import {
  cleanConditions,
  closestPass,
  describeConditions,
  evaluateRules,
  isPushEligible,
  matchesRule,
  newRuleState,
  overheadConditions,
  type RuleAircraft,
} from "@/lib/alert-rules";

/* Overhead alerts (Phase 24r): will an aircraft pass close to a place in the next few minutes? */

const HOME = { lat: 51.5, lon: -0.1, label: "my home" };
const RULE = overheadConditions(HOME, { withinNm: 2, minutes: 5 });

function plane(p: Partial<RuleAircraft> = {}): RuleAircraft {
  return {
    hex: "abc123",
    callsign: "BAW1",
    kind: "widebody",
    // 24 nm south of home.
    lat: 51.1,
    lon: -0.1,
    altFt: 8000,
    onGround: false,
    gs: 360,
    track: 0,
    squawk: null,
    seenPos: 1,
    ...p,
  };
}

describe("closestPass", () => {
  it("finds when and how close an aircraft passes", () => {
    const p = closestPass(HOME, plane())!;
    expect(p.nm).toBeCloseTo(0, 5);
    // 24 nm at 6 nm a minute.
    expect(p.minutes).toBeCloseTo(4, 1);
  });

  it("is now for an aircraft moving away, at its present distance", () => {
    const p = closestPass(HOME, plane({ track: 180 }))!;
    expect(p.minutes).toBe(0);
    expect(p.nm).toBeCloseTo(24, 0);
  });

  it("works across the date line", () => {
    const p = closestPass({ lat: 0, lon: 179.9 }, plane({ lat: 0, lon: -179.9, track: 270 }))!;
    expect(p.nm).toBeCloseTo(0, 5);
    expect(p.minutes).toBeCloseTo(2, 1);
  });

  it("cannot say without a track and a real speed, or on the ground", () => {
    for (const bad of [{ track: null }, { gs: null }, { gs: 10 }, { onGround: true }])
      expect(closestPass(HOME, plane(bad))).toBeNull();
  });
});

describe("the overhead condition", () => {
  it("matches only aircraft heading over the place soon", () => {
    expect(matchesRule(RULE, plane())).toBe(true);
    expect(matchesRule(RULE, plane({ track: 40 }))).toBe(false);
    expect(matchesRule(RULE, plane({ track: 180 }))).toBe(false);
    // Too far away in time.
    expect(matchesRule(RULE, plane({ gs: 120 }))).toBe(false);
    expect(matchesRule(RULE, plane({ gs: undefined }))).toBe(false);
  });

  it("looks far enough out for a fast jet, and can be checked while the page is closed", () => {
    expect(RULE.area!.radiusNm).toBe(52);
    expect(isPushEligible(RULE)).toBe(true);
  });

  it("survives storage, and is dropped without an area or with silly numbers", () => {
    expect(cleanConditions(JSON.parse(JSON.stringify(RULE)))).toEqual(RULE);
    expect(cleanConditions({ approach: RULE.approach, airborne: true })).toEqual({
      airborne: true,
    });
    for (const approach of [{ withinNm: 0, minutes: 5 }, { withinNm: 2, minutes: 90 }, "x"])
      expect(cleanConditions({ ...RULE, approach }).approach).toBeUndefined();
  });

  it("says so in words, in the rule and in the message", () => {
    expect(describeConditions(RULE)).toBe(
      "in the air, about to pass within 2 nm of my home (next 5 min)",
    );
    const rules = [{ id: "r", name: "Over home", enabled: true, createdAt: 0, conditions: RULE }];
    const learned = evaluateRules(newRuleState(), rules, [], 0).state;
    const { events } = evaluateRules(learned, rules, [plane()], 1000);
    expect(events.map((e) => e.detail)).toEqual(["8,000 ft, closest in about 4 min"]);
  });
});

describe("plain English", () => {
  const resolve = (t: string) => (t === "jfk" ? { lat: 40.6, lon: -73.8, label: "JFK" } : null);

  it("understands passing over a place", () => {
    for (const text of ["heavy jets passing over JFK", "heavy overhead JFK"]) {
      const r = parseRuleText(text, resolve);
      expect(r.ok).toBe(true);
      expect(r.conditions.kinds).toEqual(["widebody"]);
      expect(r.conditions.approach).toEqual({ withinNm: 2, minutes: 5 });
      expect(r.conditions.area!.label).toBe("JFK");
      expect(r.ignored).toEqual([]);
    }
  });

  it("asks for a place it can find", () => {
    expect(parseRuleText("anything passing over atlantis", resolve).errors[0]).toContain(
      "atlantis",
    );
    expect(parseRuleText("jets overhead", resolve).errors[0]).toContain("Planes over my home");
  });
});

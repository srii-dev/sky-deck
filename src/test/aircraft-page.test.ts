import { describe, expect, it } from "vitest";

import type { Aircraft } from "@/lib/aircraft";
import {
  airlineList,
  idText,
  localRecord,
  matchAircraft,
  parseAircraftId,
  registryUrl,
} from "@/lib/aircraft-page";
import { AIRLINES } from "@/lib/airlines";
import { airlineFromSearch, airlineMapUrl, withoutMapAction } from "@/lib/site-meta";

const plane = (hex: string, registration: string | null, callsign: string | null = null) =>
  ({ hex, registration, callsign }) as Aircraft;

describe("the address of an aircraft page", () => {
  it("reads hex codes and registrations", () => {
    expect(parseAircraftId("A5C303")).toEqual({ hex: "a5c303" });
    expect(parseAircraftId(" n303sd ")).toEqual({ registration: "N303SD" });
    expect(parseAircraftId("g-abcd")).toEqual({ registration: "G-ABCD" });
    expect(idText({ hex: "a5c303" })).toBe("A5C303");
  });
  it("refuses everything else", () => {
    for (const bad of ["", "x", "hello", "..", "a/b", "<script>", "N12345678901", "-N1", "é1234"])
      expect(parseAircraftId(bad)).toBeNull();
  });
});

describe("matchAircraft", () => {
  it("takes the aircraft itself, not one that uses the text as its flight number", () => {
    const found = [plane("a00001", "N1", "N303SD"), plane("a5c303", "N303SD")];
    expect(matchAircraft({ registration: "N303SD" }, found)?.hex).toBe("a5c303");
    expect(matchAircraft({ registration: "N303SD" }, found.slice(0, 1))).toBeNull();
    expect(matchAircraft({ hex: "a00001" }, found)?.hex).toBe("a00001");
  });
  it("ignores dashes, which feeds leave out at times", () => {
    expect(
      matchAircraft({ registration: "G-ABCD" }, [plane("400001", "GABCD")])?.registration,
    ).toBe("GABCD");
  });
});

describe("localRecord", () => {
  const view = {
    hex: "a5c303",
    callsign: "SKD303",
    registration: "N303SD",
    type: "B77W",
    viewedAt: 5,
  };
  const lists = {
    recent: [view],
    watch: [{ kind: "aircraft" as const, key: "a5c303", label: "N303SD", addedAt: 1 }],
    collection: { regs: { N303SD: { first: 1, count: 3, type: "B77W" } } },
  };
  it("joins hex and registration through what is known", () => {
    for (const id of [{ hex: "a5c303" }, { registration: "N303SD" }])
      expect(localRecord(id, lists, null)).toEqual({
        hex: "a5c303",
        registration: "N303SD",
        lastView: view,
        opened: { first: 1, count: 3, type: "B77W" },
        watched: true,
      });
  });
  it("is empty for an aircraft never seen, and does not match unknown registrations with each other", () => {
    const none = { ...lists, recent: [{ ...view, registration: null }] };
    expect(localRecord({ hex: "a00009" }, none, null)).toEqual({
      hex: "a00009",
      registration: null,
      lastView: null,
      opened: null,
      watched: false,
    });
  });
});

describe("registryUrl", () => {
  it("links N-numbers only", () => {
    expect(registryUrl("N303SD")).toMatch(/^https:\/\/registry\.faa\.gov\/.*=N303SD$/);
    for (const r of ["G-ABCD", "N0123", "NASA1", "N1234567", null])
      expect(registryUrl(r)).toBeNull();
  });
});

describe("airlines", () => {
  it("lists all by name and finds by code start or part of the name, without accents", () => {
    expect(airlineList()).toHaveLength(Object.keys(AIRLINES).length);
    expect(airlineList("dlh").map((r) => r.name)).toEqual(["Lufthansa"]);
    expect(airlineList("aeromex").map((r) => r.code)).toContain("AMX");
    expect(airlineList("zzzzz")).toEqual([]);
  });
  it("makes a map address that the map reads and then tidies", () => {
    expect(airlineFromSearch(airlineMapUrl("DLH").slice(1))).toBe("DLH");
    expect(airlineFromSearch("?airline=<b>")).toBeNull();
    expect(airlineFromSearch("")).toBeNull();
    expect(withoutMapAction("?airline=DLH&lat=1")).toBe("?lat=1");
  });
});

import { describe, expect, it } from "vitest";

import type { Aircraft } from "@/lib/aircraft";
import {
  aircraftInSky,
  angleDiff,
  bearingDeg,
  compassTurn,
  devicePose,
  directionWord,
  domePoint,
  elevationDeg,
  feedArea,
  heightWords,
  howToTurn,
  onScreen,
  parseCoordinates,
  parsePlace,
  poseDirection,
  whereToLook,
} from "@/lib/look-up";
import { SECURITY_HEADERS, wantsSensors, withSecurityHeaders } from "@/lib/security-headers";

const me = { lat: 40, lon: -74 };

function plane(over: Partial<Aircraft>): Aircraft {
  return {
    hex: "a00001",
    callsign: "TST1",
    registration: null,
    type: null,
    description: null,
    operator: null,
    lat: 40,
    lon: -74,
    altFt: 30000,
    onGround: false,
    gs: null,
    track: null,
    vRate: 0,
    squawk: null,
    category: null,
    kind: "narrowbody",
    kindLabel: "Narrowbody",
    seenPos: 0,
    ...over,
  };
}

describe("angles in the sky", () => {
  it("gives compass bearings", () => {
    expect(bearingDeg(me, { lat: 41, lon: -74 })).toBeCloseTo(0, 5);
    expect(bearingDeg(me, { lat: 39, lon: -74 })).toBeCloseTo(180, 5);
    expect(bearingDeg({ lat: 0, lon: 179.5 }, { lat: 0, lon: -179.5 })).toBeCloseTo(90, 5);
    expect(angleDiff(350, 10)).toBe(-20);
    expect(angleDiff(10, 350)).toBe(20);
  });

  it("is 90 degrees overhead, about 45 when as far as it is high, and drops with the earth's curve", () => {
    expect(elevationDeg(0, 30000)).toBeCloseTo(90, 5);
    expect(elevationDeg(5, 5 * 6076.12)).toBeGreaterThan(44.8);
    expect(elevationDeg(5, 5 * 6076.12)).toBeLessThan(45);
    // The horizon seen from 35,000 ft is about 1.06 * sqrt(35000) = 198 nm away without refraction: 0 degrees there.
    expect(elevationDeg(198.9, 35000)).toBeCloseTo(0, 1);
    expect(elevationDeg(230, 35000)).toBeLessThan(0);
  });

  it("lists what is high enough, highest first, and leaves out ground, unknown height and old positions", () => {
    const list = aircraftInSky(me, [
      plane({ hex: "far", lat: 40.5 }),
      plane({ hex: "top", lat: 40.02 }),
      plane({ hex: "low", lat: 40.9, altFt: 3000 }),
      plane({ hex: "gnd", onGround: true }),
      plane({ hex: "unk", altFt: null }),
      plane({ hex: "old", seenPos: 61 }),
    ]);
    expect(list.map((s) => s.aircraft.hex)).toEqual(["top", "far"]);
    expect(list[1]!.distanceNm).toBeCloseTo(30, 0);
    expect(list[1]!.bearing).toBeCloseTo(0, 3);
  });

  it("moves an aircraft along its track by the age of its position, for 30 seconds at most", () => {
    const a = plane({ lat: 40.2, gs: 480, track: 0, seenPos: 5 });
    const fresh = aircraftInSky(me, [{ ...a, seenPos: 0 }])[0]!.distanceNm;
    expect(aircraftInSky(me, [a], 10)[0]!.distanceNm - fresh).toBeCloseTo(2, 2);
    expect(aircraftInSky(me, [a], 50)[0]!.distanceNm - fresh).toBeCloseTo(4, 2);
  });

  it("puts it in words", () => {
    expect(directionWord(359)).toBe("north");
    expect(directionWord(226)).toBe("south-west");
    expect(heightWords(6)).toBe("just above the horizon");
    expect(whereToLook({ bearing: 224, elevation: 42.4 })).toBe(
      "Look south-west, about halfway up (42° up)",
    );
    expect(whereToLook({ bearing: 224, elevation: 86 })).toBe("Look almost straight up (86° up)");
  });

  it("draws north at the top, east on the right and the zenith in the middle", () => {
    expect(domePoint(0, 0).y).toBeCloseTo(-1);
    expect(domePoint(90, 0).x).toBeCloseTo(1);
    expect(Math.hypot(domePoint(33, 90).x, domePoint(33, 90).y)).toBeCloseTo(0);
  });
});

describe("the place", () => {
  it("sends the server a rounded position only", () => {
    expect(feedArea({ lat: 40.71283, lon: -74.00602 })).toEqual({
      lat: 40.7,
      lon: -74,
      radiusNm: 65,
    });
  });
  it("reads coordinates and airport codes and refuses the rest", () => {
    expect(parseCoordinates(" 40.71, -74.01 ")).toEqual({ lat: 40.71, lon: -74.01 });
    expect(parseCoordinates("40.71 -74.01")).toEqual({ lat: 40.71, lon: -74.01 });
    for (const bad of ["", "40", "91, 0", "0, 181", "1,2,3", "a, b"])
      expect(parseCoordinates(bad)).toBeNull();
    expect(parsePlace("jfk")?.label).toContain("(JFK)");
    expect(parsePlace("ZZZZ")).toBeNull();
    expect(
      parsePlace("zzzz", [{ iata: "", icao: "ZZZZ", name: "Test", city: "", lat: 1, lon: 2 }]),
    ).toEqual({ lat: 1, lon: 2, label: "Test (ZZZZ)" });
  });
});

describe("pointing a phone", () => {
  const dir = (...a: Parameters<typeof devicePose>) => poseDirection(devicePose(...a));

  it("knows where the back of the phone points", () => {
    // Upright, screen towards the user, who faces north, then east (alpha counts counter-clockwise).
    expect(dir(0, 90, 0).elevation).toBeCloseTo(0);
    expect(angleDiff(dir(0, 90, 0).bearing, 0)).toBeCloseTo(0);
    expect(dir(270, 90, 0).bearing).toBeCloseTo(90);
    // Tilted back by 45 degrees the camera looks up; flat on a table it looks down.
    expect(dir(0, 135, 0).elevation).toBeCloseTo(45);
    expect(dir(0, 0, 0).elevation).toBeCloseTo(-90);
    // A correction turns it clockwise.
    expect(dir(0, 90, 0, 30).bearing).toBeCloseTo(30);
  });

  it("puts a direction on the picture: right is right, up is up, behind is nothing", () => {
    const north = devicePose(0, 90, 0);
    const mid = onScreen(north, 0, 0)!;
    expect(mid.x).toBeCloseTo(0);
    expect(mid.y).toBeCloseTo(0);
    expect(onScreen(north, 10, 0)!.x).toBeGreaterThan(0.2);
    expect(onScreen(north, 0, 10)!.y).toBeLessThan(-0.2);
    expect(onScreen(north, 180, 0)).toBeNull();
    // The edge of the picture's long side is half the camera's angle away.
    expect(onScreen(north, 0, 32.5)!.y).toBeCloseTo(-1);
  });

  it("says how to turn, the short way round", () => {
    expect(howToTurn(devicePose(0, 90, 0), { bearing: 320, elevation: 20 })).toBe(
      "40° left and 20° up",
    );
    expect(howToTurn(devicePose(0, 150, 0), { bearing: 10, elevation: 20 })).toBe(
      "10° right and 40° down",
    );
  });

  it("keeps up at the top when the phone is held sideways", () => {
    // Turned a quarter counter-clockwise: the top edge points left, the screen reports 90.
    const side = devicePose(90, 0, -90, 0, 90);
    const d = poseDirection(side);
    const above = onScreen(side, d.bearing, d.elevation + 10)!;
    expect(above.y).toBeLessThan(-0.2);
    expect(above.x).toBeCloseTo(0);
    expect(onScreen(side, d.bearing + 10, d.elevation)!.x).toBeGreaterThan(0.2);
  });

  it("lines an iPhone's own angle up with its compass, only while the phone is fairly flat", () => {
    const turn = compassTurn(100, 10, 5, 45)!;
    expect(turn).toBeCloseTo(angleDiff(45, 260));
    // The same phone raised without turning then faces the compass direction.
    expect(dir(100, 90, 0, turn).bearing).toBeCloseTo(45);
    expect(compassTurn(100, 80, 0, 45)).toBeNull();
  });
});

describe("sensor permission", () => {
  it("opens the camera and motion sensors for the Look up page alone", () => {
    expect(wantsSensors("https://x.example/look-up?a=1")).toBe(true);
    expect(wantsSensors("https://x.example/look-up/")).toBe(true);
    for (const u of ["https://x.example/", "https://x.example/look-up/x", "nonsense"])
      expect(wantsSensors(u)).toBe(false);
    const policy = (sensors: boolean) =>
      withSecurityHeaders(new Response("x"), { sensors }).headers.get("Permissions-Policy")!;
    expect(policy(true)).toContain("camera=(self)");
    expect(policy(true)).toContain("microphone=()");
    expect(policy(false)).toBe(SECURITY_HEADERS["Permissions-Policy"]);
  });
});

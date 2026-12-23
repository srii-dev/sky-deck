import { describe, expect, it } from "vitest";
import { classifyAircraft, keepUprightWithoutHeading } from "@/lib/aircraft-kind";
import { glideRatioBounds } from "@/lib/glide-ring";

describe("aircraft category sorting", () => {
  it("uses the ADS-B emitter category first", () => {
    expect(classifyAircraft("A5", "B738").kind).toBe("widebody");
    expect(classifyAircraft("A7", null).kind).toBe("helicopter");
    expect(classifyAircraft("B2", null).kind).toBe("balloon");
  });
  it("maps emitter category codes to expected kinds for mock fixture", () => {
    expect(classifyAircraft("B2", null).kind).toBe("balloon");
    expect(classifyAircraft("B6", null).kind).toBe("drone");
    expect(classifyAircraft("C1", null).kind).toBe("ground");
    expect(classifyAircraft("B1", null).kind).toBe("glider");
    expect(classifyAircraft("A1", null).kind).toBe("light");
    expect(classifyAircraft("A3", null).kind).toBe("narrowbody");
  });
  it("verifies glideRatioBounds is null for exempt categories (balloon, drone, ground)", () => {
    expect(glideRatioBounds("balloon")).toBeNull();
    expect(glideRatioBounds("drone")).toBeNull();
    expect(glideRatioBounds("ground")).toBeNull();
    expect(glideRatioBounds("glider")).not.toBeNull();
    expect(glideRatioBounds("light")).not.toBeNull();
    expect(glideRatioBounds("narrowbody")).not.toBeNull();
  });
  it("falls back to the type code when the category is missing", () => {
    expect(classifyAircraft(null, "B738").kind).toBe("narrowbody");
    expect(classifyAircraft("A0", "A388").kind).toBe("widebody");
    expect(classifyAircraft(null, "R44").kind).toBe("helicopter");
  });
  it("uses the generic icon when neither is recognised", () => {
    expect(classifyAircraft(null, null).kind).toBe("generic");
    expect(classifyAircraft(null, "ZZZZ").kind).toBe("generic");
  });
  it("does not mistake a Socata TB20 or TB21 for the TB2 drone", () => {
    expect(classifyAircraft(null, "TB2").kind).toBe("drone");
    expect(classifyAircraft(null, "TB20").kind).toBe("light");
    expect(classifyAircraft(null, "TB21").kind).toBe("light");
  });
  it("treats the C-130J like the other Hercules, and not as a business jet", () => {
    expect(classifyAircraft(null, "C30J")).toEqual(classifyAircraft(null, "C130"));
    expect(classifyAircraft(null, "C30J").label).toBe("Turboprop");
  });
  it.each([
    ["widebody", "A306 A30B A332 A359 A35K A388 B744 B74S B763 B77W B789 B78X MD11 C17 C135 R135"],
    ["narrowbody", "A20N A321 BCS3 B712 B738 B39M E145 E45X E75L E190 E295 CRJ9 CRJX RJ85 RJ1H"],
    ["narrowbody", "AJ27 AN72 F100 J328 E390 P8 SU95"],
    ["bizjet", "C25A C25M C55B C56X C68A CL35 GLEX GLF6 GA6C GALX LJ45 E35L E55P FA7X HDJT PC24"],
    ["Turboprop", "AT76 DH8D SF34 B190 E120 E121 D228 C130 C160 C27J C295 AN26 P3 P180 MU2 AC90"],
    ["light", "C172 C72R C82S P210 P28A P32R P32T PA32 P46T PAY2 SR22 DA42 DA50 DV20 M20P AA1"],
    ["light", "BE20 BE36 BE58 BE9L BE9T B350 PC12 TBM9 KODI DH3T AT8T DR40 E300 A210 AR11 TB20"],
    ["helicopter", "R44 EC35 AS32 AS3B AS50 AS65 A139 B06 B105 B407 S76 S64 H60 H500 G2CA MI2 MI8"],
    ["glider", "GLID AS20 AS25 AS29 AS31 DG80 LS8 DUOD"],
    ["drone", "Q4 Q9 MQ9 HRON TB2"],
    // Fighters have no category: the map draws them by type code (aircraft-shape.ts).
    ["generic", "F16 F35 EUFI A10 T38 SU27 MG29"],
  ])("sorts common type codes: %s (%s)", (expected, codes) => {
    const got = codes.split(" ").map((t) => {
      const r = classifyAircraft(null, t);
      return t + " " + (r.label === "Turboprop" ? r.label : r.kind);
    });
    expect(got).toEqual(codes.split(" ").map((t) => t + " " + expected));
  });
  it("keeps only balloons and helicopters upright without heading", () => {
    expect(keepUprightWithoutHeading("balloon")).toBe(true);
    expect(keepUprightWithoutHeading("helicopter")).toBe(true);
    expect(keepUprightWithoutHeading("narrowbody")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  crc24,
  decodeFrame,
  gillhamAltitudeFt,
  nacpMeaning,
  silMeaning,
  squawkFromField,
  type AdsbMessage,
} from "@/lib/modes-decode";

/*
 * Decoder gaps closed 2026-12-20: Gillham altitude, GNSS height, emergency / priority status with squawk, and the
 * NACp and SIL tables. "pyModeS" values were computed with the open-source pyModeS decoder (junzis/pyModeS,
 * MIT licence) from the same bit patterns; the frames are synthetic (built here with this decoder's CRC), so they
 * prove agreement with that decoder, not a capture from the air.
 */
const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
const toHex = (n: number) => n.toString(16).toUpperCase().padStart(6, "0");
function df17(meBits: string): string {
  const data = (parseInt("8", 16) << 4) | 0xd; // DF17, CA 5
  const dataHex =
    data.toString(16).toUpperCase().padStart(2, "0") +
    "ABCDEF" +
    meBits
      .match(/.{8}/g)!
      .map((b) => parseInt(b, 2).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  return dataHex + toHex(crc24(bytesOf(dataHex)));
}
function msg<K extends AdsbMessage["kind"]>(hex: string, kind: K) {
  const r = decodeFrame(hex);
  if (!r.ok) throw new Error(r.error);
  const m = r.value.message;
  if (!m || m.kind !== kind) throw new Error(`expected ${kind}, got ${m?.kind}`);
  return m as Extract<AdsbMessage, { kind: K }>;
}
const bin = (n: number, len: number) => n.toString(2).padStart(len, "0");

describe("Gillham altitude (Q bit 0)", () => {
  // [12-bit altitude field, altitude in ft] computed with pyModeS 2.11 (`pip download pyModeS==2.11 --only-binary :all:`):
  // for a field v, insert a 0 (the M bit) after bit 6 of its 12-bit string to get the 13-bit code, then call
  // pyModeS.py_common.altitude(code).
  const cases: [number, number][] = [
    [2828, 112400],
    [2670, 121400],
    [3178, 25300],
    [2658, 3400],
    [3690, 25400],
    [642, -400],
    [463, 71800],
    [1921, 46600],
    [417, 50700],
    [2350, 113300],
    [1671, 93900],
    [745, 56900],
  ];
  it.each(cases)("field %i is %i ft", (field, ft) => {
    expect(gillhamAltitudeFt(field)).toBe(ft);
  });

  it("is used for a position message with the Q bit clear", () => {
    const alt = 3178; // 25,300 ft
    const me = `01011${"0".repeat(2)}0${bin(alt, 12)}${"0".repeat(3)}${"0".repeat(34)}`.slice(
      0,
      56,
    );
    const m = msg(df17(me.padEnd(56, "0")), "airborne-position");
    expect(m.altitudeFt).toBe(25300);
    expect(m.altitudeSource).toBe("barometric");
  });

  it("gives no altitude for the invalid 100 ft codes", () => {
    // C1 C2 C4 = 000 gives n100 = 0, which is not a valid code, whatever the other bits are (here only D2 is set).
    expect(gillhamAltitudeFt(0b000000000100)).toBeNull();
  });
});

describe("GNSS height, type codes 20 to 22", () => {
  it("reads whole metres and converts to feet", () => {
    const metres = 1500;
    const me = `${bin(20, 5)}${"00"}0${bin(metres, 12)}${"0".repeat(36)}`;
    const m = msg(df17(me), "airborne-position");
    expect(m.altitudeSource).toBe("GNSS height");
    expect(m.heightM).toBe(1500);
    expect(m.altitudeFt).toBe(4921); // 1500 * 3.28084, as pyModeS
  });

  it("says when the height is not available", () => {
    const me = `${bin(21, 5)}${"0".repeat(51)}`;
    const m = msg(df17(me), "airborne-position");
    expect(m.altitudeFt).toBeNull();
    expect(m.altitudeNote).toMatch(/not available/);
  });
});

describe("aircraft status, type code 28 subtype 1", () => {
  // Mode A bits C1 A1 C2 A2 C4 A4 X B1 D1 B2 D2 B4 D4. pyModeS squawk('0100000100000') = 1100,
  // squawk('1111111111111') = 7777.
  it("reads the emergency state and squawk", () => {
    const status = (state: number, id: string) =>
      `${bin(28, 5)}${bin(1, 3)}${bin(state, 3)}${id}${"0".repeat(56 - 24)}`;
    const m = msg(df17(status(1, "0100000100000")), "aircraft-status");
    expect(m.emergencyState).toBe(1);
    expect(m.emergencyLabel).toBe("General emergency");
    expect(m.squawk).toBe("1100");
    expect(msg(df17(status(4, "1111111111111")), "aircraft-status")).toMatchObject({
      emergencyLabel: "No communications",
      squawk: "7777",
    });
    expect(msg(df17(status(7, "0000000000000")), "aircraft-status").emergencyLabel).toBe(
      "Reserved",
    );
  });

  it("decodes the squawk from the field bits", () => {
    expect(squawkFromField(0b0100000100000)).toBe("1100");
    expect(squawkFromField(0b1111111111111)).toBe("7777");
    expect(squawkFromField(0)).toBe("0000");
  });

  it("leaves other subtypes as not decoded", () => {
    const r = decodeFrame(df17(`${bin(28, 5)}${bin(2, 3)}${"0".repeat(48)}`));
    expect(r.ok && r.value.message?.kind).toBe("other");
  });
});

describe("NACp and SIL meanings", () => {
  it("names every defined NACp value and flags reserved ones", () => {
    expect(nacpMeaning(0)).toMatch(/Unknown/);
    expect(nacpMeaning(8)).toMatch(/93 m/);
    expect(nacpMeaning(11)).toMatch(/3 m/);
    expect(nacpMeaning(12)).toBe("Reserved value");
  });
  it("names the SIL values", () => {
    expect(silMeaning(3)).toMatch(/10,000,000/);
    expect(silMeaning(0)).toMatch(/Unknown/);
  });
});

import { describe, expect, it } from "vitest";
import { AIRLINES, airlineName } from "@/lib/airlines";

describe("airline designators", () => {
  it("are three upper-case letters with a name", () => {
    for (const [code, name] of Object.entries(AIRLINES)) {
      expect(code, code).toMatch(/^[A-Z]{3}$/);
      expect(name.trim(), code).not.toBe("");
    }
  });
  it("looks a name up and gives null for unknown or missing codes", () => {
    expect(airlineName("DAL")).toBe("Delta Air Lines");
    expect(airlineName("EXS")).toBe("Jet2");
    expect(airlineName("ZZZ")).toBeNull();
    expect(airlineName(null)).toBeNull();
  });
});

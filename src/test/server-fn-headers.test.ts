import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAirportAtis } from "@/lib/airport.functions";
import { getAirspace } from "@/lib/airspace.functions";
import { getPireps } from "@/lib/weather.functions";

/*
 * What the airport, airspace and weather server functions let browsers keep. TanStack Start answers a server function
 * that throws with status 200, the error in the body and the response headers set so far, so a public cache header set
 * before the load would keep the failure in the browser.
 */

const server = vi.hoisted(() => ({
  ip: "",
  headers: new Map<string, string>(),
  atis: vi.fn(),
  airspace: vi.fn(),
  pireps: vi.fn(),
}));

// A server function becomes a plain function that validates its input and runs the handler.
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (d: unknown) => d;
    const builder = {
      validator(v: (d: unknown) => unknown) {
        validate = v;
        return builder;
      },
      handler(h: (o: { data: unknown }) => unknown) {
        return async (o: { data: unknown }) => h({ data: validate(o.data) });
      },
    };
    return builder;
  },
}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeader: (name: string) => (name === "cf-connecting-ip" ? server.ip : undefined),
  setResponseHeader: (name: string, value: string) => server.headers.set(name, value),
}));
vi.mock("@/lib/airport-sources", () => ({
  loadAirportAtis: server.atis,
  loadAirportBrief: vi.fn(),
}));
vi.mock("@/lib/airspace-sources", () => ({ loadAirspace: server.airspace }));
vi.mock("@/lib/weather-sources", () => ({ loadPireps: server.pireps, loadAdvisories: vi.fn() }));

const cacheControl = () => server.headers.get("Cache-Control");
let visitor = 0;
beforeEach(() => {
  server.ip = "203.0.113." + ++visitor;
  server.headers.clear();
  for (const f of [server.atis, server.airspace, server.pireps]) f.mockReset();
});

const box = { south: 40, west: -74, north: 41, east: -73 };

describe("a failed load is not cacheable", () => {
  it("airspace: public for an hour after a load, nothing after a failure", async () => {
    const call = () => getAirspace({ data: { layer: "class", ...box } });
    server.airspace.mockRejectedValueOnce(new Error("HTTP 503"));
    await expect(call()).rejects.toThrow("HTTP 503");
    expect(cacheControl()).toBeUndefined();

    server.airspace.mockResolvedValue({ areas: [] });
    await expect(call()).resolves.toEqual({ areas: [] });
    expect(cacheControl()).toBe("public, max-age=3600");
  });

  it("pilot reports: public for a minute after a load, nothing after a failure", async () => {
    const call = () => getPireps({ data: box });
    server.pireps.mockRejectedValueOnce(new Error("HTTP 503"));
    await expect(call()).rejects.toThrow("HTTP 503");
    expect(cacheControl()).toBeUndefined();

    server.pireps.mockResolvedValue({ pireps: [] });
    await expect(call()).resolves.toEqual({ pireps: [] });
    expect(cacheControl()).toBe("public, max-age=60");
  });
});

describe("getAirportAtis", () => {
  it("answers 'not available', uncached, once one visitor passes 30 calls a minute", async () => {
    const call = (icao: string) => getAirportAtis({ data: { icao } });
    server.atis.mockImplementation(async (icao: string) => ({ icao, atis: [], fetchedAt: 1 }));
    for (let i = 0; i < 30; i++) await call("K" + String(i).padStart(3, "0"));
    expect(cacheControl()).toBe("public, max-age=60");

    // null means "could not ask"; [] would tell the visitor that the airport has no ATIS.
    await expect(call("kjfk")).resolves.toMatchObject({ icao: "KJFK", atis: null });
    expect(cacheControl()).toBe("no-store");
    expect(server.atis).toHaveBeenCalledTimes(30);

    server.ip = "203.0.113.250";
    await expect(call("KJFK")).resolves.toMatchObject({ atis: [] });
  });
});

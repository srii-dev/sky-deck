import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";

import type { FlightMapProps } from "@/components/skydeck/FlightMap";
import { POLL_MS } from "@/hooks/use-aircraft-feed";
import { getAircraftFeed, searchAircraft } from "@/lib/adsb.functions";
import { FOLLOW_POLL_MS } from "@/lib/selected-lookup";
import type { Aircraft } from "@/lib/aircraft";
import { Route } from "@/routes/index";

/* The map page with the real feed hook: the map is a stand-in that keeps its props, the server functions are fakes. */
const h = vi.hoisted(() => ({
  map: null as unknown as FlightMapProps,
  showOnMap: null as unknown as (hex: string) => void,
  search: null as unknown as { onAirport: (a: object) => void },
}));

vi.mock("@/components/skydeck/FlightMap", async () => {
  const { useEffect } = await import("react");
  return {
    default: function FakeMap(props: FlightMapProps) {
      h.map = props;
      useEffect(() => {
        props.onViewportChange({ lat: 40, lon: -74, radiusNm: 100, zoom: 8 });
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return null;
    },
  };
});
vi.mock("@/components/skydeck/AcarsFeedPanel", () => ({
  AcarsFeedPanel: (p: { onSelectAircraft: (hex: string) => void }) => {
    h.showOnMap = p.onSelectAircraft;
    return null;
  },
}));
vi.mock("@/components/skydeck/SearchBox", () => ({
  SearchBox: (p: { onAirport: (a: object) => void }) => {
    h.search = p;
    return null;
  },
}));
vi.mock("@/components/skydeck/AirportPanel", () => ({
  AirportPanel: () => <div>Airport panel</div>,
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<object>()),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/lib/adsb.functions", () => ({
  getAircraftFeed: vi.fn(),
  searchAircraft: vi.fn(),
  getFlightRoute: vi.fn(async () => null),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const search = searchAircraft as unknown as Mock;
const plane = (hex: string, lat = 40): Aircraft =>
  ({
    hex,
    callsign: "SKD" + hex.slice(-3),
    lat,
    lon: -74,
    altFt: 10000,
    onGround: false,
    gs: 300,
    track: 90,
    vRate: 0,
    kind: "jet",
    kindLabel: "Jet",
    seenPos: 1,
  }) as unknown as Aircraft;
const tick = async (ms: number) => {
  for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(ms / 5));
};

let lat = 40;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.setItem("skydeck:guide-seen", "1");
  (getAircraftFeed as unknown as Mock).mockImplementation(async () => ({
    aircraft: [plane("aaa111", (lat += 0.01))],
    source: "adsb.lol",
    fetchedAt: Date.now(),
  }));
  search.mockResolvedValue({ aircraft: [] });
  vi.mocked(toast).mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState(null, "", "/");
});

async function open(address = "/") {
  window.history.replaceState(null, "", address);
  const Page = Route.options.component!;
  // The map is loaded lazily, which needs real time.
  await import("@/components/skydeck/FlightMap");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Page />
    </QueryClientProvider>,
  );
  await tick(3000);
}

it("lets go of an aircraft from an old link, says so, and drops it from the address", async () => {
  await open("/?hex=eee555");
  expect(search).toHaveBeenCalledWith({ data: { q: "eee555", follow: true } });
  expect(h.map.selectedHex).toBeNull();
  expect(vi.mocked(toast).mock.calls).toEqual([
    ["Aircraft EEE555 is not sending a position right now, so it is no longer selected."],
  ]);
  expect(window.location.search).not.toContain("hex=");
});

it("keeps the aircraft from a link while the lookup fails", async () => {
  search.mockResolvedValue({ aircraft: [], busy: true, error: "Search unavailable right now" });
  await open("/?hex=eee555");
  await tick(FOLLOW_POLL_MS * 2);
  expect(search.mock.calls.length).toBeGreaterThan(1);
  expect(h.map.selectedHex).toBe("eee555");
  expect(toast).not.toHaveBeenCalled();
});

it("does not send the airspace and route to the map again on every data update", async () => {
  await open();
  act(() => h.map.onSelect("aaa111"));
  await tick(100);
  const before = { aircraft: h.map.aircraft, routeAirspace: h.map.routeAirspace };
  await tick(POLL_MS * 2);
  expect(h.map.aircraft).not.toBe(before.aircraft);
  expect(h.map.routeAirspace).toBe(before.routeAirspace);
});

it("closes the airport when an ACARS message is shown on the map", async () => {
  await open();
  act(() => h.search.onAirport({ icao: "KJFK", iata: "JFK", name: "JFK", lat: 40.6, lon: -73.8 }));
  expect(screen.getByText("Airport panel")).toBeTruthy();
  act(() => h.showOnMap("aaa111"));
  expect(h.map.selectedHex).toBe("aaa111");
  act(() => h.map.onSelect(null));
  expect(screen.queryByText("Airport panel")).toBeNull();
});

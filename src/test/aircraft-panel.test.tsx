import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AircraftPanel } from "@/components/skydeck/AircraftPanel";
import type { Aircraft } from "@/lib/aircraft";

vi.mock("@/lib/adsb.functions", () => ({
  getFlightRoute: vi.fn(async () => ({
    origin: {
      iata: "JFK",
      icao: "KJFK",
      name: "JFK",
      location: "New York",
      lat: 40.64,
      lon: -73.78,
    },
    destination: {
      iata: "BOS",
      icao: "KBOS",
      name: "BOS",
      location: "Boston",
      lat: 42.36,
      lon: -71,
    },
  })),
}));

/** jsdom has no layout, so the test says when an element is on screen. */
let watched: { el: Element; show: () => void }[] = [];
const fetchMock = vi.fn(async () => ({ ok: false }) as Response);

beforeEach(() => {
  watched = [];
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
      observe(el: Element) {
        watched.push({ el, show: () => this.cb([{ isIntersecting: true }]) });
        this.cb([{ isIntersecting: false }]);
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  const aircraft = {
    hex: "a5c101",
    callsign: "SKD101",
    lat: 41,
    lon: -73,
    altFt: 12000,
    gs: 280,
    track: 40,
    vRate: 0,
    onGround: false,
    kind: "jet",
    kindLabel: "Jet",
    seenPos: 1,
  } as unknown as Aircraft;
  const onFollow = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AircraftPanel
        aircraft={aircraft}
        units="aviation"
        trail={[]}
        trail3d={false}
        onTrail3d={vi.fn()}
        follow={false}
        onFollow={onFollow}
        chase={false}
        onChase={vi.fn()}
        glideRing={false}
        onGlideRing={vi.fn()}
        glideRatio={null}
        onGlideRatio={vi.fn()}
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { onFollow };
}

it("fetches the elevation tiles only once the terrain chart is on screen", async () => {
  setup();
  // The phone sheet is closed, so this is the copy in the side panel, which a phone never shows.
  await waitFor(() => expect(watched).toHaveLength(1));
  expect(watched[0]!.el.closest("aside")).not.toBeNull();
  await act(async () => {});
  expect(fetchMock).not.toHaveBeenCalled();
  act(() => watched[0]!.show());
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
});

it("has no duplicate ids with the phone sheet open, and each label works its own switch", () => {
  const { onFollow } = setup();
  fireEvent.click(screen.getByLabelText("Expand details"));
  const ids = Array.from(document.querySelectorAll("[id]"), (el) => el.id);
  expect(ids.length).toBeGreaterThan(0);
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);

  const [sheet, side] = screen.getAllByLabelText("Aircraft details");
  for (const panel of [sheet!, side!]) {
    const toggle = within(panel).getByRole("switch", { name: "Follow aircraft" });
    expect(panel.contains(toggle)).toBe(true);
    fireEvent.click(toggle);
  }
  expect(onFollow).toHaveBeenCalledTimes(2);
});

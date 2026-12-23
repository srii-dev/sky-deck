import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { LocateFixed } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";

import { PointPhone } from "@/components/skydeck/PointPhone";
import { SiteFooter, SiteHeader } from "@/components/skydeck/SiteChrome";
import { SkyDome } from "@/components/skydeck/SkyDome";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePhonePose } from "@/hooks/use-phone-pose";
import { getAircraftFeed } from "@/lib/adsb.functions";
import { DATA_BUSY_MESSAGE } from "@/lib/aircraft";
import { loadLargeAirports } from "@/lib/airport-list";
import { locate } from "@/lib/geolocate";
import { fmtRange } from "@/lib/glide-ring";
import { pollIntervalMs, readFlagPref, STORAGE_KEYS } from "@/lib/local-settings";
import {
  aircraftInSky,
  feedArea,
  MIN_ELEVATION_DEG,
  parsePlace,
  type Place,
  type SkyAircraft,
  skyName,
  whereToLook,
} from "@/lib/look-up";
import { buildShareSearch } from "@/lib/share-link";
import { pageMeta } from "@/lib/site-meta";
import { fmtAltitude, UNIT_LABELS, type UnitSystem } from "@/lib/units";

export const Route = createFileRoute("/look-up")({
  head: () => ({
    meta: pageMeta(
      "Look up — SkyDeck",
      "Which aircraft are in the sky above you right now, and where to look to see them.",
    ),
  }),
  component: LookUpPage,
});

const MAX_ROWS = 30;

function LookUpPage() {
  const [place, setPlace] = useState<Place | null>(null);
  const [text, setText] = useState("");
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [units, setUnits] = useState<UnitSystem>("aviation");
  const [saver, setSaver] = useState(false);
  const [now, setNow] = useState(0);
  const [adjust, setAdjust] = useState(0);
  const phone = usePhonePose(adjust);

  useEffect(() => {
    setSaver(readFlagPref(STORAGE_KEYS.batterySaver, false));
    try {
      const u = localStorage.getItem(STORAGE_KEYS.units);
      if (u && u in UNIT_LABELS) setUnits(u as UnitSystem);
    } catch {
      /* blocked storage: aviation units */
    }
  }, []);

  const area = place && feedArea(place);
  const feed = useQuery({
    queryKey: ["look-up", area],
    enabled: !!area,
    queryFn: async () => {
      const res = await getAircraftFeed({ data: area! });
      if (res.error && !res.aircraft.length) throw new Error(res.error);
      // seenPos counts up to the moment of the answer; `at` is that moment on this device's clock.
      return { aircraft: res.aircraft, at: Date.now() };
    },
    // Same pace as the map, and React Query stops it while the page is hidden.
    refetchInterval: pollIntervalMs(saver),
    retry: false,
    gcTime: 60_000,
  });

  // Aircraft move between answers, so their place in the sky is worked out again every second.
  useEffect(() => {
    if (!place) return;
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [place]);

  const data = feed.data;
  const sky = useMemo(
    () =>
      place && data ? aircraftInSky(place, data.aircraft, Math.max(0, (now - data.at) / 1000)) : [],
    [place, data, now],
  );

  const choose = (p: Place) => {
    setError(null);
    setPlace(p);
  };
  const takeMine = async () => {
    setLocating(true);
    setError(null);
    try {
      choose({ ...(await locate()), label: "your location" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not get your location.");
    } finally {
      setLocating(false);
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = parsePlace(text) ?? parsePlace(text, await loadLargeAirports().catch(() => []));
    if (p) choose(p);
    else
      setError(
        "That is not an airport code or a pair of coordinates. Try JFK, EGLL or 40.71, -74.01.",
      );
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background text-foreground">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 p-4 pb-10">
        <h1 className="font-display text-2xl font-bold tracking-wide">Look up</h1>
        <p className="text-sm text-muted-foreground">
          See which aircraft are in the sky above you and which way to look. Your exact location
          stays in this browser: our server is only asked for the area around it, rounded to about
          10 km.
        </p>
        <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
          <Button onClick={() => void takeMine()} disabled={locating}>
            <LocateFixed />
            {locating ? "Finding you…" : "Use my location"}
          </Button>
          <form onSubmit={(e) => void submit(e)} className="flex items-end gap-2">
            <label className="text-sm">
              <span className="mb-1 block text-xs text-muted-foreground">
                Or an airport code or coordinates
              </span>
              <Input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="JFK or 40.71, -74.01"
                autoComplete="off"
                maxLength={40}
              />
            </label>
            <Button type="submit" variant="outline">
              Look
            </Button>
          </form>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive-text">
            {error}
          </p>
        )}
        {place && (
          <>
            <p role="status" className="text-sm font-medium">
              {data
                ? skyCount(sky.length, place.label)
                : feed.isError
                  ? ""
                  : "Looking for aircraft…"}
            </p>
            {feed.isError && (
              <p role="alert" className="text-sm text-destructive-text">
                {DATA_BUSY_MESSAGE}
              </p>
            )}
            <PointPhone
              state={phone.state}
              pose={phone.pose}
              sky={sky}
              adjust={adjust}
              onAdjust={setAdjust}
              onStart={() => void phone.start()}
              onStop={phone.stop}
            />
            <div className="grid items-start gap-4 md:grid-cols-2">
              <div>
                <SkyDome sky={sky} pose={phone.pose} />
                <p className="mt-1 text-center text-xs text-muted-foreground">
                  The middle is straight up, the edge is the horizon. North is at the top and east
                  on the right, as on a map.
                </p>
              </div>
              <SkyList sky={sky} units={units} />
            </div>
          </>
        )}
        <section className="space-y-2 text-sm text-muted-foreground">
          <h2 className="font-display text-lg font-semibold tracking-wide text-foreground">
            How exact is this?
          </h2>
          <p>
            Good enough to know which way to look. Directions are true compass directions and come
            from the last reported position, moved along the aircraft's track by a few seconds.
            Heights are pressure altitudes above sea level, so on high ground or in unusual weather
            an aircraft nearby stands a little lower or higher than shown. Aircraft under{" "}
            {MIN_ELEVATION_DEG}° are left out: buildings and trees usually hide them.
          </p>
          <p>
            Some aircraft in the sky do not broadcast a position, or no volunteer's receiver hears
            them, and clouds hide many that are listed. The sound of a jet comes from where it was
            10 to 40 seconds ago, so look ahead of it. For fun only, never for safety decisions.
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

function skyCount(n: number, where: string): string {
  if (n === 0) return `No aircraft high enough to see from ${where} right now.`;
  return `${n} aircraft in the sky over ${where}.`;
}

function SkyList({ sky, units }: { sky: readonly SkyAircraft[]; units: UnitSystem }) {
  if (!sky.length) return null;
  return (
    <div>
      <ul aria-label="Aircraft in the sky, highest first" className="space-y-2">
        {sky.slice(0, MAX_ROWS).map((s) => {
          const a = s.aircraft;
          const name = skyName(a);
          return (
            <li
              key={a.hex}
              className="rounded-md border border-border bg-card/60 px-3 py-2 text-sm"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="data-value font-bold">{name}</span>
                <a
                  href={"/?" + buildShareSearch({ lat: a.lat, lon: a.lon, zoom: 9.5, hex: a.hex })}
                  className="inline-flex min-h-6 items-center text-xs text-primary underline-offset-2 hover:underline"
                >
                  Open on the map<span className="sr-only">: {name}</span>
                </a>
              </div>
              <div>{whereToLook(s)}</div>
              <div className="text-xs text-muted-foreground">
                {[
                  a.description ?? a.type ?? a.kindLabel,
                  a.operator,
                  fmtAltitude(a.altFt, units),
                  `${fmtRange(s.distanceNm, units)} away`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </li>
          );
        })}
      </ul>
      {sky.length > MAX_ROWS && (
        <p className="mt-2 text-xs text-muted-foreground">
          And {sky.length - MAX_ROWS} more, lower in the sky.
        </p>
      )}
    </div>
  );
}

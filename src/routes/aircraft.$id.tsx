import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { ExternalLink, MapPin, Star } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { SiteFooter, SiteHeader } from "@/components/skydeck/SiteChrome";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { usePersonalData } from "@/hooks/use-personal-data";
import { searchAircraft } from "@/lib/adsb.functions";
import { type Aircraft, flightStatus } from "@/lib/aircraft";
import { aircraftDetailFields } from "@/lib/aircraft-details";
import {
  idText,
  localRecord,
  matchAircraft,
  parseAircraftId,
  registryUrl,
} from "@/lib/aircraft-page";
import { emptyCollection, loadCollection } from "@/lib/collection";
import { STORAGE_KEYS } from "@/lib/local-settings";
import { FOLLOW_POLL_MS } from "@/lib/selected-lookup";
import { buildShareSearch } from "@/lib/share-link";
import { pageMeta } from "@/lib/site-meta";
import { hasStoredSession } from "@/lib/supabase-client";
import {
  fmtAltitude,
  fmtHeading,
  fmtSpeed,
  fmtVerticalRate,
  UNIT_LABELS,
  type UnitSystem,
} from "@/lib/units";

export const Route = createFileRoute("/aircraft/$id")({
  loader: ({ params }) => {
    const id = parseAircraftId(params.id);
    if (!id) throw notFound();
    return id;
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
          ...pageMeta(
            `Aircraft ${idText(loaderData)} — SkyDeck`,
            `Where aircraft ${idText(loaderData)} is now, if a receiver hears it, and what the live feed says about it.`,
          ),
          // One page per aircraft in the world, nearly all of them empty at any moment: nothing for a search engine.
          { name: "robots", content: "noindex" },
        ]
      : [],
  }),
  component: AircraftPage,
});

const REFRESH_ABSENT_MS = 120_000;

const STATUS_TEXT = {
  ground: "On the ground",
  climbing: "Climbing",
  descending: "Descending",
  cruising: "In level flight",
} as const;

function AircraftPage() {
  const id = Route.useLoaderData();
  const name = idText(id);
  const [units, setUnits] = useState<UnitSystem>("aviation");
  const [collection, setCollection] = useState(() => emptyCollection());
  const [session, setSession] = useState(false);
  // The same lists as on the map: signed-in visitors keep them in their account too.
  const personal = usePersonalData(useAuth(session));
  useEffect(() => {
    setSession(hasStoredSession());
    setCollection(loadCollection());
    try {
      const u = localStorage.getItem(STORAGE_KEYS.units);
      if (u && u in UNIT_LABELS) setUnits(u as UnitSystem);
    } catch {
      /* blocked storage: aviation units */
    }
  }, []);

  // Once the hex code is known the page follows the aircraft by it: one request instead of up to three, and it leaves
  // the allowance for typed searches alone.
  const heard = useRef<{ name: string; hex: string } | null>(null);
  const q = useQuery({
    queryKey: ["aircraft-page", name],
    queryFn: async () => {
      const hex =
        "hex" in id ? id.hex : heard.current?.name === name ? heard.current.hex : undefined;
      const res = await searchAircraft({ data: hex ? { q: hex, follow: true } : { q: name } });
      const aircraft = matchAircraft(id, res.aircraft);
      if (!aircraft && (res.busy || res.error)) throw new Error("busy");
      if (aircraft) heard.current = { name, hex: aircraft.hex };
      return aircraft;
    },
    // Slower too after a busy or failed answer, so the page does not keep hitting the same limit.
    refetchInterval: (query) =>
      query.state.data && query.state.status !== "error" ? FOLLOW_POLL_MS : REFRESH_ABSENT_MS,
    retry: false,
  });
  const live = q.data ?? null;
  // Once seen, the description stays on the page when the aircraft goes out of range.
  const [known, setKnown] = useState<Aircraft | null>(null);
  useEffect(() => {
    if (live) setKnown(live);
  }, [live]);
  useEffect(() => setKnown(null), [name]);

  const mine = useMemo(
    () =>
      localRecord(
        id,
        { recent: personal.recent, watch: personal.watch, collection },
        live ?? known,
      ),
    [id, personal.recent, personal.watch, collection, live, known],
  );
  const title = mine.registration ?? name;
  const registry = registryUrl(mine.registration);
  const toggleWatch = () => {
    if (!mine.hex) return;
    const r = personal.toggleWatch("aircraft", mine.hex, title);
    if (r === "full") toast("Your watchlist is full. Remove an item first.");
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background text-foreground">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-5 p-4 pb-10">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-wide">{title}</h1>
            <p className="text-sm text-muted-foreground">
              {(live ?? known)?.description ?? mine.lastView?.type ?? "Aircraft"}
              {mine.hex && ` · ICAO hex ${mine.hex.toUpperCase()}`}
            </p>
          </div>
          {mine.hex && (
            <Button variant="outline" size="sm" aria-pressed={mine.watched} onClick={toggleWatch}>
              <Star className={mine.watched ? "fill-current" : undefined} />
              {mine.watched ? "Watching" : "Watch"}
            </Button>
          )}
        </div>

        <section aria-labelledby="now" className="space-y-2">
          <h2 id="now" className="font-display text-lg font-semibold tracking-wide">
            Right now
          </h2>
          <p role="status" className="text-sm">
            {q.isPending
              ? "Looking for it…"
              : q.isError
                ? "The live data is busy, so this page cannot tell right now. It tries again by itself."
                : live
                  ? `${STATUS_TEXT[flightStatus(live)]}${live.callsign ? ` as ${live.callsign}` : ""}, position ${Math.round(live.seenPos)} s old when received.`
                  : "Not received at the moment. It is probably parked with its transponder off, or outside the range of volunteers' receivers."}
          </p>
          {live && !q.isError && (
            <>
              <Rows
                rows={[
                  ["Altitude", live.onGround ? "Ground" : fmtAltitude(live.altFt, units)],
                  ["Ground speed", fmtSpeed(live.gs, units)],
                  ["Heading", fmtHeading(live.track)],
                  ["Vertical rate", fmtVerticalRate(live.vRate, units)],
                  ["Squawk", live.squawk ?? "—"],
                ]}
              />
              <Button asChild>
                <a
                  href={
                    "/?" +
                    buildShareSearch({ lat: live.lat, lon: live.lon, zoom: 9.5, hex: live.hex })
                  }
                >
                  <MapPin />
                  Show it on the map
                </a>
              </Button>
            </>
          )}
        </section>

        {(live ?? known) && (
          <section aria-labelledby="about" className="space-y-2">
            <h2 id="about" className="font-display text-lg font-semibold tracking-wide">
              About this aircraft
            </h2>
            <Rows
              rows={aircraftDetailFields((live ?? known)!, new Date()).map((f) => [
                f.label,
                f.value,
              ])}
            />
            <p className="text-xs text-muted-foreground">
              From the live feed&apos;s aircraft database. Many aircraft have no full entry.
            </p>
          </section>
        )}

        <section aria-labelledby="mine" className="space-y-2">
          <h2 id="mine" className="font-display text-lg font-semibold tracking-wide">
            In this browser
          </h2>
          {mine.lastView || mine.opened ? (
            <ul className="list-inside list-disc space-y-1 text-sm">
              {mine.lastView && (
                <li>
                  Last opened {new Date(mine.lastView.viewedAt).toLocaleString()}
                  {mine.lastView.callsign && ` as flight ${mine.lastView.callsign}`}.
                </li>
              )}
              {mine.opened && (
                <li>
                  In your collection since {new Date(mine.opened.first).toLocaleDateString()},
                  opened {mine.opened.count} {mine.opened.count === 1 ? "time" : "times"}.
                </li>
              )}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              You have not opened this aircraft on the map yet.
            </p>
          )}
        </section>

        <section className="space-y-2 text-sm text-muted-foreground">
          {registry && (
            <p>
              <a
                href={registry}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-6 items-center gap-1 text-primary underline-offset-2 hover:underline"
              >
                {title} in the FAA registry
                <ExternalLink className="size-3.5" aria-hidden />
              </a>
            </p>
          )}
          <p>
            SkyDeck keeps no flight history, so past flights, photos and incidents are not shown
            here. Times above come only from what you opened yourself, and stay in this browser or
            your account.
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  );
}

function Rows({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="divide-y divide-border rounded-md border border-border bg-card/60 px-3 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 py-1.5">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="text-right">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

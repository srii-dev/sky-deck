import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Star, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { usePanelFocus } from "@/hooks/use-panel-focus";
import { useSheetInset } from "@/hooks/use-sheet-inset";
import { AirportAiBrief } from "@/components/skydeck/AirportAiBrief";
import { getAirportAtis, getAirportBrief } from "@/lib/airport.functions";
import { faaChartsUrl } from "@/lib/airport-charts";
import { airportSummary } from "@/lib/airport-summary";
import type { AtisKind } from "@/lib/airport-data";
import type { FlightCategory } from "@/lib/airport-data";
import { airportTraffic, TRAFFIC_RADIUS_NM } from "@/lib/airport-traffic";
import type { Aircraft } from "@/lib/aircraft";
import type { Airport } from "@/lib/airports";
import { likelyRunwaysWithTraffic, runwayGuessText } from "@/lib/runway-traffic";
import { fmtAltitude, type UnitSystem } from "@/lib/units";
import { cn } from "@/lib/utils";

/*
 * Airport page (Phase 4a, 4b, 4d, 4f): weather, FAA delays, likely runway and nearby traffic.
 * Weather and FAA status come from the server; traffic is counted from the aircraft already on the map.
 */

interface Props {
  airport: Airport;
  aircraft: readonly Aircraft[];
  units: UnitSystem;
  onClose: () => void;
  /** Watch this airport (Phase 5a). */
  watching?: boolean;
  onToggleWatch?: () => void;
}

const CATEGORY_STYLE: Record<FlightCategory, string> = {
  VFR: "border-green-500/60 bg-green-500/15 text-green-400",
  MVFR: "border-blue-400/60 bg-blue-400/15 text-blue-300",
  IFR: "border-red-500/60 bg-red-500/15 text-red-400",
  LIFR: "border-fuchsia-500/60 bg-fuchsia-500/15 text-fuchsia-300",
};

const ATIS_LABEL: Record<AtisKind, string> = {
  combined: "Information",
  arrival: "Arrival information",
  departure: "Departure information",
};

const FT_PER_M = 3.28084;

function utcTime(ms: number | null): string {
  if (ms == null) return "—";
  return new Date(ms).toISOString().slice(11, 16) + " UTC";
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <span className="hud-label shrink-0">{label}</span>
      <span className="data-value text-right">{children}</span>
    </div>
  );
}

export function AirportPanel({
  airport,
  aircraft,
  units,
  onClose,
  watching,
  onToggleWatch,
}: Props) {
  const icao = airport.icao;
  const brief = useQuery({
    queryKey: ["airport-brief", icao],
    queryFn: () => getAirportBrief({ data: { icao, iata: airport.iata || null } }),
    enabled: icao.length >= 3,
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
  // A separate query: a slow or failing ATIS service must not hold back the weather and FAA status.
  const atisQuery = useQuery({
    queryKey: ["airport-atis", icao],
    queryFn: () => getAirportAtis({ data: { icao } }),
    enabled: icao.length >= 3,
    staleTime: 60_000,
    refetchInterval: 180_000,
  });
  const atis = atisQuery.data?.atis ?? null;
  const chartsUrl = useMemo(() => faaChartsUrl(icao), [icao]);
  const b = brief.data;
  const traffic = useMemo(() => airportTraffic(aircraft, airport), [aircraft, airport]);
  // There is no feed-loaded flag here: an empty list means "not loaded yet" for the first seconds, after
  // that the sky really is empty and the brief may say so.
  const [graceOver, setGraceOver] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  useSheetInset(panelRef);
  usePanelFocus("Airport details");
  useEffect(() => {
    const t = setTimeout(() => setGraceOver(true), 8000);
    return () => clearTimeout(t);
  }, []);
  const trafficReady = aircraft.length > 0 || graceOver;
  const metar = b?.metar ?? null;
  const info = b?.info ?? null;
  const runways = useMemo(() => info?.runways ?? [], [info]);
  const elevFt = info?.elevM != null ? info.elevM * FT_PER_M : null;
  const likely = useMemo(
    () =>
      likelyRunwaysWithTraffic(
        runways,
        metar?.windDir ?? null,
        metar?.windKt ?? null,
        aircraft,
        airport,
        elevFt,
      ),
    [runways, metar, aircraft, airport, elevFt],
  );

  const summary = useMemo(
    () =>
      b
        ? airportSummary({
            metar: b.metar,
            weatherFailed: b.failed.includes("weather"),
            nas: b.nas,
            nasFailed: b.failed.includes("nas"),
            atis,
            traffic,
            runway: likely,
          })
        : [],
    [b, atis, traffic, likely],
  );

  const wind = !metar
    ? "—"
    : metar.windKt == null
      ? "—"
      : metar.windKt === 0
        ? "Calm"
        : (metar.windVariable ? "Variable" : String(metar.windDir ?? "—").padStart(3, "0") + "°") +
          " at " +
          metar.windKt +
          " kt" +
          (metar.gustKt ? ", gusts " + metar.gustKt : "");

  return (
    <aside
      ref={panelRef}
      data-map-panel
      aria-label="Airport details"
      data-panel-focus
      tabIndex={-1}
      onKeyDown={(e) => {
        // Only while focus is inside the panel (portalled dialogs and the map are not).
        if (e.key === "Escape" && !e.defaultPrevented && e.currentTarget.contains(e.target as Node))
          onClose();
      }}
      className={cn(
        "glass-panel pointer-events-auto fixed inset-x-0 bottom-0 z-40 flex flex-col overflow-hidden outline-none rounded-t-xl pb-[env(safe-area-inset-bottom)]",
        "md:absolute md:inset-x-auto md:bottom-4 md:right-14 md:z-30 md:w-[360px] md:rounded-lg md:pb-0",
      )}
      style={{ maxHeight: "min(70vh, calc(100dvh - var(--hud-h, 76px) - 8px))" }}
    >
      <div className="flex items-start gap-3 border-b border-border/60 p-4">
        <div className="min-w-0 flex-1">
          <h2 className="data-value truncate text-lg">{airport.name}</h2>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            {airport.iata && <Badge variant="outline">{airport.iata}</Badge>}
            <Badge variant="outline">{airport.icao}</Badge>
            <span>{airport.city}</span>
          </div>
        </div>
        {onToggleWatch && (
          <Button
            variant={watching ? "default" : "ghost"}
            size="icon"
            aria-label={watching ? "Stop watching this airport" : "Watch this airport"}
            aria-pressed={!!watching}
            onClick={onToggleWatch}
          >
            <Star className="size-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" aria-label="Close airport details" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {brief.isPending && (
          <div
            role="status"
            aria-busy="true"
            aria-label="Loading airport data"
            className="space-y-3"
          >
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        )}
        {brief.isError && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2 text-sm"
          >
            <span className="text-muted-foreground">Could not load airport data.</span>
            <Button
              variant="outline"
              size="sm"
              disabled={brief.isFetching}
              onClick={() => void brief.refetch()}
            >
              Try again
            </Button>
          </div>
        )}

        {b && b.failed.length > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border/60 px-3 py-2 text-sm">
            <span className="text-muted-foreground">Some airport data did not load.</span>
            <Button
              variant="outline"
              size="sm"
              disabled={brief.isFetching}
              onClick={() => void brief.refetch()}
            >
              Try again
            </Button>
          </div>
        )}

        {b && (
          <>
            <section aria-label="Airport brief" className="space-y-1">
              <div className="hud-label">Brief</div>
              <p className="text-sm">{summary.join(" ")}</p>
              <p className="text-xs text-muted-foreground">
                Written by fixed rules from the data below, not by AI.
              </p>
              <AirportAiBrief
                icao={airport.icao}
                name={airport.name}
                brief={summary.join(" ")}
                ready={trafficReady}
              />
            </section>

            <section aria-label="FAA status" className="space-y-1">
              <div className="hud-label">FAA status</div>
              {b.nas === null ? (
                <p className="text-sm text-muted-foreground">
                  {b.failed.includes("nas")
                    ? "FAA status is not available right now."
                    : "No FAA status for this airport."}
                </p>
              ) : b.nas.length === 0 ? (
                <p className="text-sm">No FAA delays or closures reported.</p>
              ) : (
                b.nas.map((e, i) => (
                  <div
                    key={i}
                    className="rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm"
                  >
                    <div className="font-medium">{e.summary}</div>
                    {e.reason && (
                      <div className="mt-0.5 break-words text-xs text-muted-foreground">
                        {e.reason}
                      </div>
                    )}
                  </div>
                ))
              )}
            </section>

            <section aria-label="Weather" className="space-y-1.5">
              <div className="flex items-center justify-between">
                <div className="hud-label">Weather (METAR)</div>
                {metar?.flightCategory && (
                  <Badge variant="outline" className={CATEGORY_STYLE[metar.flightCategory]}>
                    {metar.flightCategory}
                  </Badge>
                )}
              </div>
              {metar ? (
                <>
                  <Row label="Wind">{wind}</Row>
                  <Row label="Visibility">{metar.visibility ? metar.visibility + " SM" : "—"}</Row>
                  <Row label="Temp / dew">
                    {metar.tempC != null ? Math.round(metar.tempC) + "°C" : "—"} /{" "}
                    {metar.dewpointC != null ? Math.round(metar.dewpointC) + "°C" : "—"}
                  </Row>
                  <Row label="Observed">{utcTime(metar.obsAt)}</Row>
                  <p className="break-words rounded-md bg-background/40 p-2 font-mono text-xs">
                    {metar.raw}
                  </p>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {b.failed.includes("weather")
                    ? "Weather is not available right now."
                    : "No METAR for this airport."}
                </p>
              )}
              {b.taf && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-muted-foreground">Forecast (TAF)</summary>
                  <p className="mt-1 break-words rounded-md bg-background/40 p-2 font-mono text-xs">
                    {b.taf.raw}
                  </p>
                </details>
              )}
            </section>

            <section aria-label="ATIS" className="space-y-1.5">
              <div className="hud-label">ATIS</div>
              {atisQuery.isPending ? (
                <div
                  role="status"
                  aria-busy="true"
                  aria-label="Loading ATIS"
                  className="space-y-1.5"
                >
                  <Skeleton className="h-3 w-1/3" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : atisQuery.isError || atisQuery.data?.atis === null ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">ATIS is not available right now.</span>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={atisQuery.isFetching}
                    onClick={() => void atisQuery.refetch()}
                  >
                    Try again
                  </Button>
                </div>
              ) : atis && atis.length > 0 ? (
                atis.map((r, i) => (
                  <div key={i} className="space-y-1">
                    <div className="text-xs text-muted-foreground">
                      {ATIS_LABEL[r.kind]}
                      {r.code ? " " + r.code : ""}
                      {r.time ? ", " + r.time + "Z" : ""}
                    </div>
                    <p className="break-words rounded-md bg-background/40 p-2 font-mono text-xs">
                      {r.text}
                    </p>
                  </div>
                ))
              ) : (
                <p className="text-sm text-muted-foreground">No digital ATIS for this airport.</p>
              )}
            </section>

            <section aria-label="Runways" className="space-y-1.5">
              <div className="hud-label">Runways</div>
              {b.info?.elevM != null && (
                <Row label="Elevation">{fmtAltitude(b.info.elevM * FT_PER_M, units)}</Row>
              )}
              {likely ? (
                <p className="text-sm">{runwayGuessText(likely)}</p>
              ) : (
                metar && (
                  <p className="text-sm text-muted-foreground">
                    No runway stands out from the wind or the traffic right now.
                  </p>
                )
              )}
              {runways.length > 0 ? (
                <ul className="space-y-0.5 text-sm">
                  {runways.map((r) => (
                    <li key={r.id} className="flex justify-between gap-3">
                      <span className="data-value">{r.id}</span>
                      <span className="text-muted-foreground">
                        {r.lengthFt != null ? r.lengthFt.toLocaleString("en-US") + " ft" : "—"}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {b.failed.includes("info")
                    ? "Runway data is not available right now."
                    : "No runway data."}
                </p>
              )}
            </section>
          </>
        )}

        <section aria-label="Nearby traffic" className="space-y-1.5">
          <div className="hud-label">Traffic within {TRAFFIC_RADIUS_NM} nm</div>
          <Row label="Aircraft">{traffic.nearby}</Row>
          <Row label="On the ground (3 nm)">{traffic.onGround}</Row>
          <Row label="Arriving (inferred)">{traffic.arriving.length}</Row>
          <Row label="Departing (inferred)">{traffic.departing.length}</Row>
          <p className="text-xs text-muted-foreground">
            Counted from aircraft this map can currently see, not from schedules.
          </p>
        </section>

        {chartsUrl && (
          <section aria-label="Charts" className="space-y-1">
            <div className="hud-label">Charts</div>
            <a
              href={chartsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm text-primary underline-offset-2 hover:underline"
            >
              FAA airport diagram and approach charts
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
            <p className="text-xs text-muted-foreground">
              Opens the FAA chart search in a new tab. Small airports may have no charts.
            </p>
          </section>
        )}

        <p className="text-xs text-muted-foreground">
          Weather: NOAA Aviation Weather Center. Delays: FAA NAS Status. ATIS: atis.info. For
          information only, not for flight planning.
        </p>
      </div>
    </aside>
  );
}

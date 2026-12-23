import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { toast } from "sonner";

import type { NotifyAlert } from "@/hooks/use-discord-alerts";
import type { HoldMessage } from "@/hooks/use-quiet-hours";
import type { Aircraft, FlightRoute } from "@/lib/aircraft";
import { getFlightRoute } from "@/lib/adsb.functions";
import {
  currentStage,
  freshTrack,
  inferStage,
  isNotableChange,
  isOldArrival,
  loadTracks,
  recordStage,
  stageAgeMs,
  STAGE_MESSAGES,
  storeTracks,
  type FlightTrack,
  type StageChange,
  type StageResult,
} from "@/lib/flight-stage";
import type { WatchItem } from "@/lib/watchlist";

/*
 * Stage of every watched flight (Phase 11a): at the gate, taxiing, taking off, climbing, cruising, descending, on
 * approach, landing, arrived. It looks at each aircraft update while the page is open, so a flight that is not in
 * the area the map loaded shows no stage. Changes are remembered in this browser, so the timeline survives a reload.
 */

export interface FlightView {
  callsign: string;
  aircraft: Aircraft | null;
  result: StageResult | null;
  route: FlightRoute | null | undefined;
  changes: StageChange[];
}

export function useFlightStages(opts: {
  aircraft: readonly Aircraft[];
  watch: readonly WatchItem[];
  alertsOn: boolean;
  onShow: (hex: string) => void;
  /** Quiet hours: true keeps the message back; the stage is recorded either way. */
  hold?: HoldMessage | undefined;
  /** Also gets every message shown here (Discord alerts). */
  notify?: NotifyAlert | undefined;
}): Record<string, FlightView> {
  const { aircraft, watch, alertsOn, onShow } = opts;
  const flights = useMemo(
    () => watch.filter((w) => w.kind === "flight").map((w) => w.key),
    [watch],
  );
  const [tracks, setTracks] = useState<Record<string, FlightTrack>>({});
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const onShowRef = useRef(onShow);
  onShowRef.current = onShow;
  const holdRef = useRef(opts.hold);
  holdRef.current = opts.hold;
  const notifyRef = useRef(opts.notify);
  notifyRef.current = opts.notify;

  // This browser's saved timelines, read after the first render.
  useEffect(() => setTracks(loadTracks()), []);

  const routeQueries = useQueries({
    queries: flights.map((cs) => ({
      queryKey: ["route", cs],
      queryFn: () => getFlightRoute({ data: { callsign: cs } }),
      staleTime: 30 * 60 * 1000,
    })),
  });
  // One string, so the dependency list has a fixed length however many flights are tracked.
  const routesKey = routeQueries.map((q) => q.dataUpdatedAt).join(",");
  const routes = useMemo(() => {
    const m = new Map<string, FlightRoute | null | undefined>();
    flights.forEach((cs, i) => m.set(cs, routeQueries[i]?.data));
    return m;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flights, routesKey]);

  // Flights whose route is still being looked up, for the effect below.
  const routePendingRef = useRef(new Set<string>());
  routePendingRef.current = new Set(flights.filter((_, i) => routeQueries[i]?.isPending));

  // The aircraft currently in view for each watched flight number.
  const inView = useMemo(() => {
    const m = new Map<string, Aircraft>();
    for (const a of aircraft) {
      const cs = a.callsign?.trim().toUpperCase();
      if (cs && flights.includes(cs) && !m.has(cs) && a.seenPos < 60) m.set(cs, a);
    }
    return m;
  }, [aircraft, flights]);

  // Remember stage changes (and tell the visitor about the notable ones).
  useEffect(() => {
    let next = tracksRef.current;
    let changed = false;
    const now = Date.now();
    for (const [cs, a] of inView) {
      const route = routes.get(cs);
      const prevTrack = freshTrack(next[cs], now);
      const prev = currentStage(prevTrack);
      const prevAge = stageAgeMs(prevTrack, now);
      // Only the route can tell whether an old arrival is this flight's. Recording a stage from it before the route
      // is known would make it look new.
      if (isOldArrival(prev, prevAge) && routePendingRef.current.has(cs)) continue;
      const r = inferStage(
        a,
        route ? { origin: route.origin, destination: route.destination } : null,
        prev,
        prevAge,
      );
      const updated = recordStage(prevTrack, r.stage, now);
      if (updated !== prevTrack) {
        next = { ...next, [cs]: updated };
        changed = true;
        if (alertsOn && isNotableChange(prev, r.stage)) {
          const msg = STAGE_MESSAGES[r.stage];
          if (msg && !holdRef.current?.()) {
            toast(cs + " " + msg, {
              action: { label: "Show", onClick: () => onShowRef.current(a.hex) },
              duration: 8000,
            });
            notifyRef.current?.({ title: cs + " " + msg, detail: "", hex: a.hex });
          }
        }
      }
    }
    if (changed) {
      setTracks(next);
      storeTracks(next);
    }
  }, [inView, routes, alertsOn]);

  return useMemo(() => {
    const out: Record<string, FlightView> = {};
    const now = Date.now();
    for (const cs of flights) {
      const a = inView.get(cs) ?? null;
      const route = routes.get(cs);
      out[cs] = {
        callsign: cs,
        aircraft: a,
        result: a
          ? inferStage(
              a,
              route ? { origin: route.origin, destination: route.destination } : null,
              currentStage(tracks[cs]),
              stageAgeMs(tracks[cs], now),
            )
          : null,
        route,
        changes: tracks[cs]?.changes ?? [],
      };
    }
    return out;
  }, [flights, inView, routes, tracks]);
}

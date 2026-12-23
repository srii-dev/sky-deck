import { useEffect, useMemo, useState } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Aircraft } from "@/lib/aircraft";
import { currentAirportList, loadLargeAirports } from "@/lib/airport-list";
import { returnFocus } from "@/lib/return-focus";
import {
  AIRPORT_ALT_FT,
  AIRPORT_NM,
  bandLabel,
  busiestAirports,
  type CountRow,
  MAX_SEEN,
  type TrafficRecord,
  type TrafficSession,
  trafficStats,
} from "@/lib/traffic-stats";
import { fmtAltitude, fmtSpeed, type UnitSystem } from "@/lib/units";

/* Statistics of the aircraft the map has loaded (Phase 24s). Live: the numbers follow the feed while it is open. */

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  aircraft: readonly Aircraft[];
  session: TrafficSession;
  units: UnitSystem;
  onSelectAircraft: (hex: string) => void;
}

export function TrafficStatsDialog({ open, onOpenChange, ...rest }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent {...returnFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Traffic statistics</DialogTitle>
          <DialogDescription>
            The aircraft the map has loaded right now, before any filters. That is the area you are
            looking at and a little around it, not the whole world.
          </DialogDescription>
        </DialogHeader>
        {/* Mounted only while open. Only the "since you opened this page" set grows in the background. */}
        {open && <Stats {...rest} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

const n = (v: number) => v.toLocaleString("en-US");

function Stats({
  aircraft,
  session,
  units,
  onSelectAircraft,
  onClose,
}: Omit<Props, "open" | "onOpenChange"> & { onClose: () => void }) {
  const [airports, setAirports] = useState(currentAirportList);
  useEffect(() => {
    let live = true;
    loadLargeAirports()
      .then((list) => live && setAirports(list))
      .catch(() => {
        /* the short built-in list is used */
      });
    return () => {
      live = false;
    };
  }, []);
  const stats = useMemo(() => trafficStats(aircraft), [aircraft]);
  const busiest = useMemo(() => busiestAirports(aircraft, airports), [aircraft, airports]);

  if (!stats.total) {
    return (
      <p className="text-sm text-muted-foreground">
        No aircraft are loaded yet. Move the map or wait for the next update.
      </p>
    );
  }
  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <Tile label="Aircraft" value={stats.total} />
        <Tile label="On the ground" value={stats.onGround} />
        <Tile label="Climbing" value={stats.climbing} />
        <Tile label="Level" value={stats.level} />
        <Tile label="Descending" value={stats.descending} />
      </dl>
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
        <Bars
          title="Height of aircraft in the air"
          rows={stats.altitudes.map((count, i) => ({
            key: String(i),
            label: bandLabel(i, units),
            count,
          }))}
        />
        <Bars title="Kinds of aircraft" rows={stats.kinds} />
        <Bars
          title="Airlines"
          rows={stats.airlines}
          empty="No aircraft with a known airline code."
        />
        <Bars title="Aircraft types" rows={stats.types} empty="No aircraft reports its type." />
        <Bars
          title="Busiest airports"
          rows={busiest}
          note={`Aircraft on the ground or below ${fmtAltitude(AIRPORT_ALT_FT, units)}, within ${AIRPORT_NM} nm, counted for the nearest airport. Some are only passing, and many receivers cannot hear aircraft on the ground.`}
          empty="No aircraft low near an airport."
        />
        <section className="space-y-2">
          <h3 className="hud-label">Right now</h3>
          <ul className="space-y-1.5">
            {stats.records.map((r) => (
              <li key={r.id} className="text-sm">
                <button
                  type="button"
                  className="flex min-h-6 w-full flex-wrap items-baseline justify-between gap-x-3 rounded-sm text-left hover:text-primary"
                  onClick={() => {
                    onClose();
                    onSelectAircraft(r.aircraft.hex);
                  }}
                >
                  <span>
                    {RECORD_LABEL[r.id]}:{" "}
                    <b>{r.aircraft.callsign ?? r.aircraft.registration ?? r.aircraft.hex}</b>
                  </span>
                  <span className="data-value">{recordValue(r, units)}</span>
                </button>
              </li>
            ))}
          </ul>
          <h3 className="hud-label pt-2">Since you opened this page</h3>
          <p className="text-sm">
            {n(session.seen.size)}
            {session.seen.size >= MAX_SEEN && "+"} different aircraft received
            {session.peakAt != null && (
              <>
                , at most {n(session.peak)} at once (at{" "}
                {new Date(session.peakAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
                )
              </>
            )}
            . Moving the map changes these numbers. Nothing is stored.
          </p>
        </section>
      </div>
      <p className="text-xs text-muted-foreground">
        Only aircraft that broadcast and that a volunteer's receiver hears are counted, so these are
        not official traffic figures.
      </p>
    </div>
  );
}

const RECORD_LABEL: Record<TrafficRecord["id"], string> = {
  highest: "Highest",
  fastest: "Fastest over the ground",
  oldest: "Oldest airframe",
};

function recordValue({ id, aircraft: a }: TrafficRecord, units: UnitSystem): string {
  if (id === "highest") return fmtAltitude(a.altFt, units);
  if (id === "fastest") return fmtSpeed(a.gs, units);
  return `built ${a.year}`;
}

function Tile({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col-reverse justify-end rounded-md border border-border/60 bg-background/40 px-3 py-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold">{n(value)}</dd>
    </div>
  );
}

/** One measure in one colour, every bar labelled with its number, so the list is its own table. */
function Bars({
  title,
  rows,
  note,
  empty,
}: {
  title: string;
  rows: readonly CountRow[];
  note?: string;
  empty?: string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="space-y-2">
      <h3 className="hud-label">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="space-y-1">
          {rows.map((r) => (
            <li key={r.key} className="grid grid-cols-[9.5rem_1fr] items-center gap-2 text-sm">
              <span className="truncate" title={r.label}>
                {r.label}
              </span>
              <span className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="h-3 rounded-r-sm bg-primary"
                  // The longest bar leaves room for its number.
                  style={{ width: `calc((100% - 3rem) * ${r.count / max})` }}
                />
                <span className="data-value">{n(r.count)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </section>
  );
}

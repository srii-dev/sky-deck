import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";

import { searchAircraft } from "@/lib/adsb.functions";
import type { Aircraft } from "@/lib/aircraft";
import { MISSING_KEEP_MS } from "@/lib/smooth-motion";

/**
 * Calls `onLost` when the selected aircraft is really gone, so the page can deselect it.
 *
 * While a selected aircraft is not in the feed, use-aircraft-feed.ts looks it up by hex on every refresh. This reads
 * those answers from the query cache and sends no request itself. Aircraft drop out of coverage and come back, so one
 * that was shown gets as long as the map keeps its fading icon; one that never appeared (an old link) is given up at
 * the first finished lookup. A lookup that failed, or was only partly answered, says nothing about the aircraft.
 */
export function useLostSelection(
  selectedHex: string | null,
  /** The selected aircraft while it is in the data. */
  selected: Aircraft | null,
  paused: boolean,
  onLost: (name: string) => void,
): void {
  const lookup = useQuery({
    queryKey: ["aircraft-hex", selectedHex],
    queryFn: () => searchAircraft({ data: { q: selectedHex! } }),
    enabled: false,
  });
  const onLostRef = useRef(onLost);
  onLostRef.current = onLost;
  const present = !!selected;
  // About this selection only: whether the aircraft was in the data, under what name, and since when it is missing.
  const last = useRef({ hex: selectedHex, shown: false, name: null as string | null, since: 0 });
  if (last.current.hex !== selectedHex)
    last.current = { hex: selectedHex, shown: false, name: null, since: 0 };
  if (selected) {
    last.current.shown = true;
    last.current.name = selected.callsign ?? selected.registration;
  }
  useEffect(() => {
    last.current.since = Date.now();
  }, [selectedHex, present]);

  const { data, dataUpdatedAt } = lookup;
  useEffect(() => {
    if (!selectedHex || present || paused || !data || data.busy || data.error) return;
    if (data.aircraft.some((a) => a.hex === selectedHex)) return;
    // Also skips an answer remembered from an earlier selection of the same aircraft.
    const { shown, name, since } = last.current;
    if (dataUpdatedAt < since + (shown ? MISSING_KEEP_MS : 0)) return;
    onLostRef.current(name ?? "Aircraft " + selectedHex.toUpperCase());
  }, [selectedHex, present, paused, data, dataUpdatedAt]);
}

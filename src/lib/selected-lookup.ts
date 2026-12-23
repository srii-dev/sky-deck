import { searchAircraft } from "./adsb.functions";

/**
 * How often a selected aircraft outside the map's data is looked up. Slower than the map: it is off screen (following
 * with the camera moves the map, which then has the aircraft itself), and the map glides it along its heading for 30 s.
 */
export const FOLLOW_POLL_MS = 30_000;
/** Without a new answer for this long, the last one is no longer shown (as for the whole map in an outage). */
export const FOLLOW_KEEP_MS = 120_000;

/** The lookup's query, shared by the hook that sends it and the one that only reads the answers. */
export const selectedLookup = (hex: string | null) => ({
  queryKey: ["aircraft-hex", hex],
  queryFn: async () => {
    const res = await searchAircraft({ data: { q: hex!, follow: true } });
    // Thrown, so the last good answer stays: an answer nobody could give must not make the aircraft vanish.
    if (res.error) throw new Error(res.error);
    return res;
  },
  // The next lookup is soon enough, and a retry would spend the same small allowance.
  retry: false,
});

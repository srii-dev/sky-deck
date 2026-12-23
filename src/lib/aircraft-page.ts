/*
 * The page of one aircraft (Phase 24n): what its address means and which live record belongs to it. An aircraft is named
 * by its ICAO hex code or its registration. Pure functions.
 */
import type { Aircraft } from "./aircraft";
import { AIRLINES } from "./airlines";
import { type Collection, normalizeReg } from "./collection";
import { isWatched, type RecentFlight, type WatchItem } from "./watchlist";

export type AircraftId = { hex: string } | { registration: string };

/** Reads the last part of /aircraft/…; null for anything that is neither a hex code nor a registration. */
export function parseAircraftId(raw: string): AircraftId | null {
  const t = raw.trim();
  // Six hex digits are read as a hex code first, as the search does.
  if (/^[0-9a-f]{6}$/i.test(t)) return { hex: t.toLowerCase() };
  const reg = normalizeReg(t);
  // At least one digit or a dash: a plain word is not a registration.
  return reg && /[0-9-]/.test(reg) ? { registration: reg } : null;
}

export const idText = (id: AircraftId): string =>
  "hex" in id ? id.hex.toUpperCase() : id.registration;

const plain = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** The record of this aircraft among search results. The search also finds flight numbers, which must not match here. */
export function matchAircraft(id: AircraftId, found: readonly Aircraft[]): Aircraft | null {
  return (
    found.find((a) =>
      "hex" in id
        ? a.hex.toLowerCase() === id.hex
        : a.registration != null && plain(a.registration) === plain(id.registration),
    ) ?? null
  );
}

/** What this browser remembers about the aircraft. */
export function localRecord(
  id: AircraftId,
  lists: {
    recent: readonly RecentFlight[];
    watch: readonly WatchItem[];
    collection: Pick<Collection, "regs">;
  },
  live: Pick<Aircraft, "hex" | "registration"> | null,
) {
  const reg = "registration" in id ? id.registration : (live?.registration ?? null);
  const hexOf = "hex" in id ? id.hex : live?.hex;
  const view = lists.recent.find((r) =>
    hexOf
      ? r.hex === hexOf.toLowerCase()
      : r.registration != null && reg != null && plain(r.registration) === plain(reg),
  );
  const hex = hexOf ?? view?.hex ?? null;
  const registration = reg ?? view?.registration ?? null;
  const key = normalizeReg(registration);
  return {
    hex,
    registration,
    lastView: view ?? null,
    opened: key ? (lists.collection.regs[key] ?? null) : null,
    watched: hex != null && isWatched(lists.watch, "aircraft", hex),
  };
}

/** The United States registry's own page for an N-number; other countries have no single free lookup. */
export function registryUrl(registration: string | null): string | null {
  const t = registration?.toUpperCase() ?? "";
  return /^N[1-9][0-9]{0,4}[A-Z]{0,2}$/.test(t) && t.length <= 6
    ? "https://registry.faa.gov/AircraftInquiry/Search/NNumberResult?nNumberTxt=" + t
    : null;
}

export interface AirlineRow {
  code: string;
  name: string;
}

/** The airlines SkyDeck can name, by name; `query` matches the start of the code or any part of the name. */
export function airlineList(query = ""): AirlineRow[] {
  const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const q = fold(query.trim());
  return Object.entries(AIRLINES)
    .map(([code, name]) => ({ code, name }))
    .filter((r) => !q || r.code.toLowerCase().startsWith(q) || fold(r.name).includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
}

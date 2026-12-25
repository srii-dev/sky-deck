/*
 * Quiet hours (Phase 24m): a daily window, in the visitor's own local time, in which alert messages wait. The page
 * counts what it held back and says so once when the window ends (use-quiet-hours.ts). For closed-page alerts the
 * window travels with the account's copy of each rule, together with the time zone, and the server's check holds the
 * push back unless the aircraft has an emergency squawk (push-alerts.ts). Pure functions plus a storage layer that never throws.
 */

export const QUIET_KEY = "skydeck:quiet-hours";
const DAY_MIN = 24 * 60;

export interface QuietHours {
  on: boolean;
  /** Start and end as minutes after local midnight (0 to 1439). The end is not included. */
  from: number;
  to: number;
}

/** The window as the server needs it: only sent while quiet hours are on. */
export interface QuietWindow {
  from: number;
  to: number;
  /** IANA time zone name, so the server follows daylight saving time. */
  tz: string;
}

export const DEFAULT_QUIET: QuietHours = { on: false, from: 22 * 60, to: 7 * 60 };

const isMinute = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < DAY_MIN;

export function sanitizeQuiet(raw: unknown): QuietHours {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_QUIET };
  const r = raw as Record<string, unknown>;
  return {
    on: r["on"] === true,
    from: isMinute(r["from"]) ? r["from"] : DEFAULT_QUIET.from,
    to: isMinute(r["to"]) ? r["to"] : DEFAULT_QUIET.to,
  };
}

/** Whether a minute of the day is inside the window, which may cross midnight. Equal ends are an empty window. */
export function inWindow(w: { from: number; to: number }, minute: number): boolean {
  if (w.from === w.to) return false;
  return w.from < w.to ? minute >= w.from && minute < w.to : minute >= w.from || minute < w.to;
}

/** Whether it is quiet now, by this device's clock. */
export function isQuietNow(q: QuietHours, now: Date): boolean {
  return q.on && inWindow(q, now.getHours() * 60 + now.getMinutes());
}

/** "22:30" for 1350, the form a time input uses. */
export function minuteToTime(minute: number): string {
  const h = Math.floor(minute / 60);
  return String(h).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
}

/** Minutes for "22:30"; null for anything else (a time input gives "" while it is incomplete). */
export function timeToMinute(text: string): number | null {
  const m = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (!m) return null;
  const minute = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && isMinute(minute) ? minute : null;
}

export function localTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** What to send with the rules for closed-page alerts, or null when there is nothing to hold back. */
export function quietWindow(q: QuietHours, tz: string | null): QuietWindow | null {
  return q.on && q.from !== q.to && tz ? { from: q.from, to: q.to, tz } : null;
}

/** A window from the database (written by a browser, so not trusted): null unless every part is usable. */
export function cleanQuietWindow(raw: unknown): QuietWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const tz = r["tz"];
  if (!isMinute(r["from"]) || !isMinute(r["to"]) || typeof tz !== "string") return null;
  if (tz.length === 0 || tz.length > 64) return null;
  return { from: r["from"], to: r["to"], tz };
}

/** The minute of the day in a time zone, or null for a zone this runtime does not know. */
export function minuteInZone(at: number, tz: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const minute = part("hour") * 60 + part("minute");
    return isMinute(minute) ? minute : null;
  } catch {
    return null;
  }
}

/** Whether it is quiet at a moment in the window's own time zone. An unknown zone is never quiet. */
export function isQuietInZone(w: QuietWindow, at: number): boolean {
  const minute = minuteInZone(at, w.tz);
  return minute !== null && inWindow(w, minute);
}

/** The message shown when quiet hours end. */
export function heldSummary(count: number): string {
  return (
    count.toLocaleString("en-US") +
    (count === 1 ? " message was" : " messages were") +
    " held back during quiet hours"
  );
}

export function loadQuiet(): QuietHours {
  try {
    const raw = localStorage.getItem(QUIET_KEY);
    return raw ? sanitizeQuiet(JSON.parse(raw) as unknown) : { ...DEFAULT_QUIET };
  } catch {
    return { ...DEFAULT_QUIET };
  }
}

export function storeQuiet(q: QuietHours): void {
  try {
    localStorage.setItem(QUIET_KEY, JSON.stringify(q));
  } catch {
    /* storage blocked or full: the choice lasts until the page closes */
  }
}

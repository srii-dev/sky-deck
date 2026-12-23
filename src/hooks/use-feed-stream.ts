import { useEffect, useRef, useState } from "react";

import { applyTileMessage, isTileMessage, type HeldTile, type TileMessage } from "@/lib/feed-delta";
import type { Circle } from "@/lib/coverage";

/*
 * The pushed live feed (dev-plan 20e, 20f), browser side. One EventSource to /api/feed-stream carries the tiles in
 * view and the prefetch tiles around them; the server sends each tile in full once and then only the changes.
 * This hook only keeps the stream and the browser's copy of each tile. useAircraftFeed decides when the stream is
 * good enough to stop polling, and turns the copies into the aircraft list.
 *
 * It gives up (status "failed") when the stream cannot work: the server answers with an error status or something
 * that is not a stream (EventSource then closes for good), the connection fails several times in a row, the data
 * does not look right, or nothing arrives for too long. Polling takes over at once, and the stream is tried
 * again after a pause that doubles up to ten minutes.
 */

export type StreamStatus = "off" | "connecting" | "live" | "failed";

export interface StreamTileCopy {
  held: HeldTile;
  /** The server has sent the full copy on the open connection, so changes will follow. */
  hasBase: boolean;
  /** A full copy arrived at some point (it may be from a connection that has since closed). */
  loaded: boolean;
  /** Browser time of the last message for this tile, any kind. */
  lastAt: number;
  /** Browser time of the last message that carried data. */
  dataAt: number;
  source: string;
  ageMs: number;
  busy: boolean;
  /** The last message said the tile could not be refreshed. */
  failed: boolean;
  /** A message arrived since the aircraft list was last built. */
  dirty: boolean;
}

export interface StreamTileWish extends Circle {
  /** A prefetch tile around the view, not in it. */
  buffer: boolean;
}

/** Wait before opening a changed subscription, so a pan across several tiles opens one connection. */
const RESUBSCRIBE_DEBOUNCE_MS = 250;
/** Nothing at all from the server this long (it pings every 20 s when silent) means a dead connection. */
const SILENT_MS = 30_000;
const WATCHDOG_MS = 5000;
/** Connection errors in a row (without a message between them) before polling takes over. */
const MAX_ERRORS = 3;
/** A hidden page closes its stream after this long. */
const HIDDEN_CLOSE_MS = 20_000;
export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 10 * 60 * 1000;

export const streamUrl = (tiles: readonly StreamTileWish[]): string => {
  const q = new URLSearchParams();
  for (const t of tiles) q.append(t.buffer ? "p" : "c", t.key);
  return `/api/feed-stream?${q.toString()}`;
};

export const streamSupported = () => typeof EventSource !== "undefined";

export function useFeedStream(
  wishes: readonly StreamTileWish[],
  enabled: boolean,
  onChange: () => void,
) {
  const [status, setStatus] = useState<StreamStatus>("off");
  const tilesRef = useRef(new Map<string, StreamTileCopy>());
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  const wishRef = useRef(wishes);
  wishRef.current = wishes;
  const statusRef = useRef<StreamStatus>("off");
  const setStatusBoth = (s: StreamStatus) => {
    statusRef.current = s;
    setStatus(s);
  };
  // Bumped to make the connection effect run again (resync, or the retry after a failure).
  const [attempt, setAttempt] = useState(0);
  const failuresRef = useRef(0);
  /** No connection is opened before this time after a failure, also when the tiles change (a pan). */
  const retryAtRef = useRef(0);

  // The subscription: tile keys with their kind. A new view that needs other tiles changes it.
  const subKey = wishes.map((w) => `${w.buffer ? "p" : "c"}${w.key}`).join("|");

  useEffect(() => {
    if (!enabled || !subKey || !streamSupported()) {
      setStatusBoth("off");
      return;
    }
    let es: EventSource | null = null;
    let closed = false;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let lastAny = Date.now();
    let errors = 0;
    let resyncs = 0;
    let paused = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const wanted = new Set(wishRef.current.map((w) => w.key));
    for (const key of [...tilesRef.current.keys()])
      if (!wanted.has(key)) tilesRef.current.delete(key);
    for (const copy of tilesRef.current.values()) copy.hasBase = false;

    const fail = (retry: boolean) => {
      if (closed) return;
      es?.close();
      es = null;
      failuresRef.current += 1;
      setStatusBoth("failed");
      changeRef.current();
      if (retry) {
        const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (failuresRef.current - 1));
        retryAtRef.current = Date.now() + wait;
        retryTimer = setTimeout(() => {
          if (!closed) setAttempt((n) => n + 1);
        }, wait);
      }
    };

    const connect = () => {
      if (closed || es) return;
      // A retry that comes due in a hidden page waits; onVisibility connects when the page returns.
      if (document.hidden) {
        paused = true;
        return;
      }
      setStatusBoth("connecting");
      lastAny = Date.now();
      const source = new EventSource(streamUrl(wishRef.current));
      es = source;
      source.addEventListener("hello", () => {
        errors = 0;
        lastAny = Date.now();
        failuresRef.current = 0;
        setStatusBoth("live");
      });
      source.addEventListener("tile", (ev) => {
        lastAny = Date.now();
        errors = 0;
        let msg: unknown;
        try {
          msg = JSON.parse((ev as MessageEvent<string>).data);
        } catch {
          msg = null;
        }
        if (!isTileMessage(msg)) {
          fail(true);
          return;
        }
        if (!handle(msg)) {
          // A change for something we do not hold: ask for a fresh full copy. If that keeps happening, poll instead.
          if (++resyncs > 5) {
            fail(true);
            return;
          }
          source.close();
          es = null;
          for (const copy of tilesRef.current.values()) copy.hasBase = false;
          connect();
        }
      });
      source.addEventListener("error", () => {
        if (closed || es !== source) return;
        // Closed for good: the server answered with an error status or a wrong type. Otherwise the browser reconnects.
        if (source.readyState === EventSource.CLOSED || ++errors >= MAX_ERRORS) fail(true);
      });
    };

    const handle = (msg: TileMessage): boolean => {
      const now = Date.now();
      let copy = tilesRef.current.get(msg.k);
      if (!copy) {
        // Not one of ours (a stale message from a closed subscription).
        if (!wanted.has(msg.k)) return true;
        copy = {
          held: new Map(),
          hasBase: false,
          loaded: false,
          lastAt: 0,
          dataAt: 0,
          source: "",
          ageMs: 0,
          busy: false,
          failed: false,
          dirty: false,
        };
        tilesRef.current.set(msg.k, copy);
      }
      copy.lastAt = now;
      copy.dirty = true;
      if (msg.e !== undefined) {
        copy.failed = true;
        copy.busy = !!msg.b;
        changeRef.current();
        return true;
      }
      const ok = applyTileMessage(copy.held, msg, now, copy.hasBase);
      if (!ok) return false;
      if (msg.f) {
        copy.hasBase = true;
        copy.loaded = true;
      }
      copy.failed = false;
      copy.dataAt = now;
      copy.source = msg.s ?? copy.source;
      copy.ageMs = msg.a ?? 0;
      copy.busy = !!msg.b;
      changeRef.current();
      return true;
    };

    // A short wait first, so a pan that crosses several tiles opens one connection, not one per step.
    // After a failure the retry time still holds, however often the view moves; polling serves the page until then.
    const startTimer = setTimeout(
      connect,
      Math.max(
        tilesRef.current.size ? RESUBSCRIBE_DEBOUNCE_MS : 0,
        retryAtRef.current - Date.now(),
      ),
    );
    const watchdog = setInterval(() => {
      if (closed || paused || !es) return;
      if (Date.now() - lastAny > SILENT_MS) fail(true);
    }, WATCHDOG_MS);

    // A hidden page does not need live data: close the stream after a while and reopen it when the page returns.
    const onVisibility = () => {
      if (document.hidden) {
        hiddenTimer = setTimeout(() => {
          // Nothing is open (waiting to retry): the wait goes on.
          if (!es) return;
          paused = true;
          es.close();
          es = null;
          for (const copy of tilesRef.current.values()) copy.hasBase = false;
          setStatusBoth("connecting");
        }, HIDDEN_CLOSE_MS);
      } else {
        clearTimeout(hiddenTimer);
        if (paused) {
          paused = false;
          connect();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      closed = true;
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      clearTimeout(hiddenTimer);
      clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onVisibility);
      es?.close();
    };
  }, [enabled, subKey, attempt]);

  return { status, statusRef, tilesRef };
}

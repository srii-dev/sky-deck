import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import {
  DEFAULT_QUIET,
  heldSummary,
  isQuietNow,
  loadQuiet,
  storeQuiet,
  type QuietHours,
} from "@/lib/quiet-hours";

/*
 * Quiet hours in the page (Phase 24m). The alert hooks ask `hold()` before each message: it answers true while it is
 * quiet and counts the message. When the window ends (or is switched off) one message says how many were held back.
 */

/** Asked before a message is shown: true means do not show it. */
export type HoldMessage = () => boolean;

const CHECK_MS = 30_000;

export function useQuietHours(): {
  quiet: QuietHours;
  setQuiet: (patch: Partial<QuietHours>) => void;
  hold: HoldMessage;
} {
  const [quiet, setState] = useState<QuietHours>(DEFAULT_QUIET);
  const ref = useRef(quiet);
  ref.current = quiet;
  const held = useRef(0);

  // This browser's choice, read after the first render so the server and first paint match.
  useEffect(() => setState(loadQuiet()), []);

  const setQuiet = useCallback((patch: Partial<QuietHours>) => {
    const next = { ...ref.current, ...patch };
    ref.current = next;
    setState(next);
    storeQuiet(next);
  }, []);

  const hold = useCallback(() => {
    if (!isQuietNow(ref.current, new Date())) return false;
    held.current += 1;
    return true;
  }, []);

  useEffect(() => {
    const release = () => {
      if (held.current === 0 || isQuietNow(ref.current, new Date())) return;
      const count = held.current;
      held.current = 0;
      toast(heldSummary(count), {
        description: "The Watchlist and Alert rules show what is happening now.",
        duration: 15_000,
      });
    };
    release();
    if (!quiet.on) return;
    const t = window.setInterval(release, CHECK_MS);
    return () => window.clearInterval(t);
  }, [quiet]);

  return { quiet, setQuiet, hold };
}

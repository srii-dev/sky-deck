import { useEffect } from "react";

import { SEARCH_INPUT_ID } from "@/lib/shortcuts";

/**
 * Keyboard focus for the aircraft and airport panels. They are not dialogs, so nothing moved focus for a keyboard user:
 * picking a result from the search box (Enter) left focus in the search box, and closing a panel dropped it on the page
 * body, which sent the next Tab back to the top of the page.
 *
 * When a panel opens while the search box has focus, focus moves to the panel itself (a labelled region, so a screen
 * reader says what opened). When that panel closes, focus goes back to the search box, but only if focus was lost with
 * the panel (not if it had moved on) and the visitor used the keyboard last, so a tap on the close button leaves a phone's
 * on-screen keyboard down. The panels are drawn again for each aircraft and airport (they have a `key`), so choosing
 * another one with Enter runs this again. A panel opened any other way (a click on the map, the N and P keys) leaves focus
 * alone. `label` is the panel's aria-label; the phone sheet and the side panel share one, and
 * only the one that is displayed takes focus.
 *
 * Whether to return is kept at module level: React runs an effect twice in development (mount, cleanup, mount), and by
 * the second run focus is already in the panel, so the second run cannot tell where focus came from.
 */
let opener: HTMLElement | null = null;

/*
 * Whether the last thing the visitor did was press a key. A panel closed with a tap or click must not pull focus back to
 * the search box: on a phone that would bring the on-screen keyboard up again.
 */
let keyboardUsed = false;
let watching = false;
function watchModality() {
  if (watching || typeof document === "undefined") return;
  watching = true;
  document.addEventListener("keydown", () => (keyboardUsed = true), true);
  document.addEventListener("pointerdown", () => (keyboardUsed = false), true);
}

export function usePanelFocus(label: string): void {
  useEffect(() => {
    watchModality();
    const before = document.activeElement;
    if (before instanceof HTMLElement && before.id === SEARCH_INPUT_ID) {
      opener = before;
      const shown = Array.from(document.querySelectorAll<HTMLElement>("[data-panel-focus]")).find(
        (el) => el.getAttribute("aria-label") === label && el.getClientRects().length > 0,
      );
      shown?.focus({ preventScroll: true });
    } else if (!(before instanceof HTMLElement && before.closest("[data-panel-focus]"))) {
      opener = null; // opened some other way: nothing to return to
    }
    return () => {
      const now = document.activeElement;
      if (!opener || !keyboardUsed || (now && now !== document.body)) return;
      // The page may have drawn the box again meanwhile, so look it up by id when the old one is gone.
      const target = opener.isConnected ? opener : document.getElementById(SEARCH_INPUT_ID);
      opener = null;
      target?.focus();
    };
  }, [label]);
}

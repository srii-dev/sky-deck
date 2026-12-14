import { useEffect } from "react";

import { SEARCH_INPUT_ID } from "@/lib/shortcuts";

/**
 * Keyboard focus for the aircraft and airport panels. They are not dialogs, so nothing moved focus for a keyboard user:
 * picking a result from the search box (Enter) left focus in the search box, and closing a panel dropped it on the page
 * body, which sent the next Tab back to the top of the page.
 *
 * When a panel opens while the search box has focus, focus moves to the panel itself (a labelled region, so a screen
 * reader says what opened). When that panel closes, focus goes back to the search box, but only if focus was lost with
 * the panel (not if it had moved on). A panel opened any other way (a click on the map, the N and P keys) leaves focus
 * alone. `label` is the panel's aria-label; the phone sheet and the side panel share one, and
 * only the one that is displayed takes focus.
 *
 * Whether to return is kept at module level: React runs an effect twice in development (mount, cleanup, mount), and by
 * the second run focus is already in the panel, so the second run cannot tell where focus came from.
 */
let opener: HTMLElement | null = null;

export function usePanelFocus(label: string): void {
  useEffect(() => {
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
      if (!opener || (now && now !== document.body)) return;
      // The page may have drawn the box again meanwhile, so look it up by id when the old one is gone.
      const target = opener.isConnected ? opener : document.getElementById(SEARCH_INPUT_ID);
      opener = null;
      target?.focus();
    };
  }, [label]);
}

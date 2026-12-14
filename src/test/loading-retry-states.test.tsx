import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RadarTimeline } from "@/components/skydeck/RadarTimeline";
import { usePanelFocus } from "@/hooks/use-panel-focus";
import type { RadarControls } from "@/hooks/use-weather-layers";
import { SEARCH_INPUT_ID } from "@/lib/shortcuts";

afterEach(cleanup);

const radar = (over: Partial<RadarControls>): RadarControls => ({
  frames: [],
  index: 0,
  setIndex: vi.fn(),
  playing: false,
  setPlaying: vi.fn(),
  loading: false,
  error: false,
  retry: vi.fn(),
  ...over,
});

describe("radar timeline states", () => {
  it("offers a retry when the frame list failed", () => {
    const retry = vi.fn();
    render(<RadarTimeline radar={radar({ error: true, retry })} now={0} />);
    expect(screen.getByRole("status").textContent).toContain("Radar is not available");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("announces the wait while the frames load", () => {
    render(<RadarTimeline radar={radar({ loading: true })} now={0} />);
    expect(screen.getByRole("status").textContent).toContain("Loading radar");
  });
});

function Panel() {
  usePanelFocus("Test details");
  return (
    <aside aria-label="Test details" data-panel-focus tabIndex={-1}>
      <button>inside</button>
    </aside>
  );
}

describe("usePanelFocus", () => {
  it("takes focus from the search box when a panel opens, and gives it back on close", () => {
    // jsdom has no layout: a panel counts as displayed only if it reports a client rect.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      {},
    ] as unknown as DOMRectList);
    const input = document.createElement("input");
    input.id = SEARCH_INPUT_ID;
    document.body.append(input);
    input.focus();
    const { unmount } = render(<Panel />);
    expect(document.activeElement).toBe(
      screen.getByRole("complementary", { name: "Test details" }),
    );
    // Escape removes the panel, which drops focus on the body.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    unmount();
    expect(document.activeElement).toBe(input);
    input.remove();
    vi.restoreAllMocks();
  });

  it("does not bring focus (and a phone's keyboard) back when the panel was closed by a tap", () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      {},
    ] as unknown as DOMRectList);
    const input = document.createElement("input");
    input.id = SEARCH_INPUT_ID;
    document.body.append(input);
    input.focus();
    const { unmount } = render(<Panel />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "inside" }));
    unmount();
    expect(document.activeElement).toBe(document.body);
    input.remove();
    vi.restoreAllMocks();
  });

  it("does not move focus into a panel that is hidden", () => {
    const input = document.createElement("input");
    input.id = SEARCH_INPUT_ID;
    document.body.append(input);
    input.focus();
    render(<Panel />);
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("leaves focus alone when the panel opens from anywhere else", () => {
    const other = document.createElement("button");
    document.body.append(other);
    other.focus();
    render(<Panel />);
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it("does not steal focus back when focus has moved on before the panel closes", () => {
    const opener = document.createElement("input");
    opener.id = SEARCH_INPUT_ID;
    const elsewhere = document.createElement("button");
    document.body.append(opener, elsewhere);
    opener.focus();
    const { unmount } = render(<Panel />);
    elsewhere.focus();
    unmount();
    expect(document.activeElement).toBe(elsewhere);
    opener.remove();
    elsewhere.remove();
  });
});

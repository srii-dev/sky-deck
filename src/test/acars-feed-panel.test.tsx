import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { AcarsFeedPanel } from "@/components/skydeck/AcarsFeedPanel";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { describeAcarsBatch } from "@/lib/acars-ai.functions";
import type { AcarsMessage } from "@/lib/acars-messages";
import { fetchLatestMessages } from "@/lib/airframes-client";

vi.mock("@/lib/acars-ai.functions", () => ({
  describeAcarsBatch: vi.fn(),
  explainAcars: vi.fn(async () => ({ ok: true, value: "The full story." })),
}));
vi.mock("@/lib/airframes-client", async (original) => ({
  ...(await original<object>()),
  fetchLatestMessages: vi.fn(),
}));

/* All messages here are INVENTED. */
const T0 = Date.parse("2026-01-02T03:04:05Z");
const msg = (id: number): AcarsMessage => ({
  id,
  time: T0 + id * 1000,
  tail: "N000XX",
  flight: "TST" + id,
  label: "H1",
  fromHex: null,
  toHex: null,
  frequency: null,
  sourceType: "acars",
  departing: null,
  destination: null,
  text: "TEST MESSAGE " + id,
});
const latest = fetchLatestMessages as unknown as Mock;
const batch = describeAcarsBatch as unknown as Mock<
  (a: { data: { messages: { id: number }[] } }) => Promise<unknown>
>;
const answer = (messages: AcarsMessage[]) => ({
  ok: true,
  messages,
  fetchedAt: Date.now(),
  cached: false,
});
/** In steps: React runs effects, which start the next timers, only at the end of each act. */
const advance = async (ms: number) => {
  for (let i = 0; i < 10; i++) await act(() => vi.advanceTimersByTimeAsync(ms / 10));
};

beforeEach(() => {
  vi.useFakeTimers();
  latest.mockReset();
  batch.mockReset();
  batch.mockImplementation(async ({ data }) => ({
    ok: true,
    value: Object.fromEntries(data.messages.map((m) => [m.id, "Headline " + m.id])),
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const props = { onOpenChange: vi.fn(), aircraft: [], onSelectAircraft: vi.fn() };

describe("AcarsFeedPanel AI notice", () => {
  it("goes away once the message that failed is no longer kept", async () => {
    latest.mockResolvedValueOnce(answer([msg(1)]));
    latest.mockImplementation(async () =>
      answer(Array.from({ length: 300 }, (_, i) => msg(1000 + i))),
    );
    batch.mockResolvedValueOnce({ ok: false, error: "The AI said no." });
    render(<AcarsFeedPanel open {...props} />);
    await advance(1000);
    expect(screen.getByText(/The AI said no/)).toBeTruthy();
    await advance(30_000);
    expect(screen.queryByText("TEST MESSAGE 1")).toBeNull();
    expect(screen.getByText("Headline 1299")).toBeTruthy();
    expect(screen.queryByText(/The AI said no/)).toBeNull();
  });
});

describe("AcarsFeedPanel message card and Escape", () => {
  const onShortcut = vi.fn(() => true);
  function Page({ open }: { open: boolean }) {
    // As on the map page: its shortcuts listen before a card is opened.
    useShortcuts(true, onShortcut);
    return <AcarsFeedPanel open={open} {...props} />;
  }
  async function openCard() {
    onShortcut.mockClear();
    latest.mockImplementation(async () => answer([msg(1)]));
    const { rerender } = render(<Page open />);
    await advance(1000);
    fireEvent.click(screen.getByText("TST1"));
    rerender(<Page open={false} />);
    await advance(1000);
    return screen.getByRole("region", { name: "ACARS message from TST1" });
  }
  const card = () => screen.queryByRole("region", { name: "ACARS message from TST1" });

  it("closes only the card, and the next Escape goes to the page", async () => {
    fireEvent.keyDown(await openCard(), { key: "Escape" });
    expect(card()).toBeNull();
    expect(onShortcut).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onShortcut).toHaveBeenCalledWith("close");
  });

  it("leaves Escape to a dialog that is open over the card", async () => {
    await openCard();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.dataset["state"] = "open";
    document.body.append(dialog);
    // fireEvent returns false when the press was marked as used, which would keep the dialog open.
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
    expect(card()).not.toBeNull();
    dialog.remove();
  });
});

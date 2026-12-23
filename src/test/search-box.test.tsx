import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import { SearchBox } from "@/components/skydeck/SearchBox";
import { searchAircraft } from "@/lib/adsb.functions";
import type { Aircraft } from "@/lib/aircraft";
import { loadRecent } from "@/lib/search-rank";

vi.mock("@/lib/adsb.functions", () => ({ searchAircraft: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

type Answer = { aircraft: Aircraft[]; error?: string };
const search = searchAircraft as unknown as Mock<() => Promise<Answer>>;
/** The answers of the searches so far, in order; each stays open until the test calls it. */
let answers: { ok: (a: Answer) => void; fail: () => void }[] = [];
const plane = (hex: string) => ({ hex, callsign: hex.toUpperCase() }) as Aircraft;

beforeEach(() => {
  localStorage.clear();
  answers = [];
  search.mockReset();
  search.mockImplementation(
    () =>
      new Promise((resolve, reject) =>
        answers.push({ ok: resolve, fail: () => reject(new Error("offline")) }),
      ),
  );
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(cleanup);

function setup() {
  const onAircraft = vi.fn();
  const ui = (selection: string | null) => (
    <SearchBox aircraft={[]} onAircraft={onAircraft} onAirport={vi.fn()} selection={selection} />
  );
  const { rerender } = render(ui(null));
  const input = screen.getByRole<HTMLInputElement>("combobox");
  return {
    onAircraft,
    input,
    select: (s: string | null) => rerender(ui(s)),
    type: (value: string) => fireEvent.change(input, { target: { value } }),
    enter: () => fireEvent.keyDown(input, { key: "Enter" }),
  };
}
const settle = (fn: () => void) => act(async () => fn());

describe("SearchBox slow answers", () => {
  it("opens the aircraft it found and remembers the submitted text", async () => {
    const s = setup();
    s.type("ZZQ11");
    s.enter();
    expect(screen.getByText("Searching…")).toBeTruthy();
    await settle(() => answers[0]!.ok({ aircraft: [plane("abc111")] }));
    expect(s.onAircraft).toHaveBeenCalledWith(plane("abc111"));
    expect(loadRecent()).toEqual(["ZZQ11"]);
    expect(s.input.value).toBe("");
  });

  it("lets a second search win over the first one's late answer", async () => {
    const s = setup();
    s.type("ZZQ11");
    s.enter();
    s.type("ZZQ22");
    s.enter();
    await settle(() => answers[1]!.ok({ aircraft: [plane("abc222")] }));
    await settle(() => answers[0]!.ok({ aircraft: [plane("abc111")] }));
    expect(s.onAircraft.mock.calls).toEqual([[plane("abc222")]]);
    expect(loadRecent()).toEqual(["ZZQ22"]);
  });

  it("keeps an aircraft picked on the map while the search ran", async () => {
    const s = setup();
    s.type("ZZQ11");
    s.enter();
    s.select("def333");
    expect(screen.queryByText("Searching…")).toBeNull();
    await settle(() => answers[0]!.ok({ aircraft: [plane("abc111")] }));
    expect(s.onAircraft).not.toHaveBeenCalled();
  });

  it("does not clear newer text, or report on a search that was given up", async () => {
    const s = setup();
    s.type("ZZQ11");
    s.enter();
    s.type("ZZQ1");
    await settle(() => answers[0]!.ok({ aircraft: [] }));
    s.enter();
    s.type("ZZQ");
    await settle(() => answers[1]!.fail());
    expect(s.input.value).toBe("ZZQ");
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

it("keeps focus in the search box when the text is cleared", () => {
  const s = setup();
  s.type("ZZQ11");
  const clear = screen.getByLabelText("Clear search");
  clear.focus();
  fireEvent.click(clear);
  expect(s.input.value).toBe("");
  expect(document.activeElement).toBe(s.input);
});

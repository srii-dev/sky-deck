import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CollectionDialog } from "@/components/skydeck/CollectionDialog";
import { emptyCollection } from "@/lib/collection";

afterEach(cleanup);

describe("CollectionDialog accessibility", () => {
  it("gives every progress bar a name (found by an axe sweep, 16 bars had none)", () => {
    render(
      <CollectionDialog
        open
        onOpenChange={() => {}}
        collection={emptyCollection("2026-12-20")}
        onClear={() => {}}
      />,
    );
    const bars = screen.getAllByRole("progressbar");
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) expect(bar.getAttribute("aria-label")?.trim()).toBeTruthy();
  });
});

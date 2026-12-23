import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { SiteFooter, SiteHeader } from "@/components/skydeck/SiteChrome";
import { Input } from "@/components/ui/input";
import { airlineList } from "@/lib/aircraft-page";
import { AIRLINES } from "@/lib/airlines";
import { airlineMapUrl, pageMeta } from "@/lib/site-meta";

export const Route = createFileRoute("/airlines")({
  head: () => ({
    meta: pageMeta(
      "Airlines and their codes — SkyDeck",
      "The three-letter airline codes at the start of a flight number, and each airline's aircraft on the live map.",
    ),
  }),
  component: AirlinesPage,
});

function AirlinesPage() {
  const [query, setQuery] = useState("");
  const rows = airlineList(query);
  return (
    <div className="flex h-full flex-col overflow-y-auto bg-background text-foreground">
      <SiteHeader />
      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 p-4 pb-10">
        <h1 className="font-display text-2xl font-bold tracking-wide">Airlines and their codes</h1>
        <p className="text-sm text-muted-foreground">
          Airliners broadcast a flight number that starts with a three-letter airline code: BAW123
          is a British Airways flight. These are the {Object.keys(AIRLINES).length} codes SkyDeck
          can name. Choose one to see that airline&apos;s aircraft in the part of the map you have
          open.
        </p>
        <label className="max-w-xs text-sm">
          <span className="mb-1 block text-xs text-muted-foreground">
            Find an airline or a code
          </span>
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Lufthansa or DLH"
            autoComplete="off"
          />
        </label>
        <p role="status" className="text-xs text-muted-foreground">
          {rows.length === 0
            ? "No airline matches. Smaller airlines are often missing from this list."
            : `${rows.length} ${rows.length === 1 ? "airline" : "airlines"}`}
        </p>
        <ul className="grid gap-x-6 sm:grid-cols-2">
          {rows.map((r) => (
            <li key={r.code} className="border-b border-border/60">
              <a
                href={airlineMapUrl(r.code)}
                className="flex min-h-9 items-center justify-between gap-3 text-sm hover:text-primary"
              >
                <span>{r.name}</span>
                <span className="data-value text-muted-foreground">
                  {r.code}
                  <span className="sr-only">, show on the map</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          An aircraft can fly for one airline under another&apos;s code, and SkyDeck has no fleet
          lists or timetables.
        </p>
      </main>
      <SiteFooter />
    </div>
  );
}

import { createFileRoute } from "@tanstack/react-router";

import { feedPushOff, openFeedStream } from "@/lib/feed-hub.server";
import { createKeyedLimiter, visitorKey } from "@/lib/rate-limit";

/*
 * The pushed live feed (dev-plan 20e, 20f): a server-sent event stream with the aircraft of the tiles in the query,
 * `?c=lat,lon,radius` (repeat for each tile in view) and `?p=...` for prefetch tiles around the view. The first
 * message of a tile has every aircraft; later ones only the changes (src/lib/feed-delta.ts). The browser keeps
 * polling `getAircraftFeed` when this answers anything but a stream, so FEED_PUSH=off (a Worker variable) is a
 * safe switch-off. The browser never reaches a provider; the tiles are loaded by the same code as the polling path.
 * Opening a stream is limited per visitor here (per instance), and the hub caps open streams per visitor and the distinct tiles it refreshes.
 */
const opens = createKeyedLimiter({ max: 20, windowMs: 60_000 });
const quiet = { "Cache-Control": "no-store" };

export const Route = createFileRoute("/api/feed-stream")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (feedPushOff()) return new Response(null, { status: 404, headers: quiet });
        const visitor = visitorKey((n) => request.headers.get(n));
        if (!opens.allow(visitor, Date.now()).ok) {
          return new Response(null, { status: 429, headers: { "Retry-After": "30", ...quiet } });
        }
        // The hub also limits open streams per visitor and distinct tiles overall, across instances.
        return openFeedStream(request, visitor);
      },
    },
  },
});

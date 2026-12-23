import { DurableObject } from "cloudflare:workers";

import type { FeedResponse } from "../lib/aircraft";
import { loadFeedCached, quotaSnapshot, restoreQuota } from "../lib/adsb-sources";
import { FeedStreamHub, parseStreamTiles } from "../lib/feed-stream";
import type { QuotaState } from "../lib/quota-guard";

/*
 * The shared feed cache (18f, 19h). One global Durable Object runs the feed loader, so its tile cache, the
 * provider pacing, the shared in-flight requests, the refresh budget and the adsb.lol key quota counter are the same
 * for every visitor and every Worker instance, instead of one copy per isolate. Workers reach it through
 * `loadFeedShared` (src/lib/feed-hub.server.ts). Exported from the Worker entry by src/server/exports.cloudflare.ts.
 * The quota counter is saved to the object's storage, so it survives the object being unloaded.
 * The same object also pushes the feed (20e, 20f): `fetch` answers GET /stream with a server-sent event stream
 * (src/lib/feed-stream.ts) and refreshes each watched tile once per tick through `load`, for every open stream.
 * Streams and their state live in memory only; nothing about them is stored.
 */
export class FeedHub extends DurableObject {
  private savedCount = -1;
  // Each tick of the push hub is an alarm: a fresh invocation with its own subrequest and CPU allowance, which a loop
  // inside the stream's own request would use up (the Free plan allows 50 outside requests per invocation).
  private readonly stream = new FeedStreamHub({
    load: (lat, lon, r) => this.load(lat, lon, r),
    schedule: (ms) => {
      // Without the alarm nothing would refresh the open streams any more, so a plain timer does that one tick; the
      // tick then asks for an alarm again.
      void this.ctx.storage.setAlarm(Date.now() + ms).catch(() => {
        setTimeout(() => void this.stream.tick(), ms);
      });
    },
    unschedule: () => {
      void this.ctx.storage.deleteAlarm().catch(() => undefined);
    },
  });

  constructor(ctx: ConstructorParameters<typeof DurableObject>[0], env: unknown) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<QuotaState>("quota");
      if (state) restoreQuota(state);
    });
  }

  async load(lat: number, lon: number, radiusNm: number): Promise<FeedResponse> {
    const result = await loadFeedCached(lat, lon, radiusNm);
    // Written only when a request was counted, not on every cache hit.
    const state = quotaSnapshot();
    if (state.month.count !== this.savedCount) {
      this.savedCount = state.month.count;
      await this.ctx.storage.put("quota", state);
    }
    return result;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/stream") return new Response(null, { status: 404 });
    const tiles = parseStreamTiles(url.searchParams);
    if (!tiles) return new Response(null, { status: 400 });
    // The route sets `o` from the request's address (never from the browser); it is kept in memory to count streams.
    const owner = url.searchParams.get("o")?.slice(0, 64) || undefined;
    return (
      this.stream.open(tiles, request.signal, owner) ??
      new Response(null, { status: 503, headers: { "Retry-After": "30" } })
    );
  }

  async alarm(): Promise<void> {
    await this.stream.tick();
  }
}

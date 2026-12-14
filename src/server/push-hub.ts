import { DurableObject } from "cloudflare:workers";

import type { FeedResponse } from "../lib/aircraft";
import {
  PUSH_TTL_S,
  restoreCooldowns,
  restoreMatching,
  runPushCheck,
  serializeCooldowns,
  serializeMatching,
  type PushCheckReport,
} from "../lib/push-alerts";
import {
  cleanupPushData,
  deletePushSubscription,
  loadPushData,
  type PushCleanupReport,
} from "../lib/push-store.server";
import { requireConfig } from "../lib/server-config.server";
import { buildPushRequest, type VapidCache } from "../lib/web-push";
import type { RuleState } from "../lib/alert-rules";

/*
 * Closed-page alerts (Phase 10f). One global Durable Object runs the scheduled check, so two overlapping cron runs
 * never send the same alert twice and the per-rule cooldowns are shared. The Worker's cron trigger
 * (src/server/push-cron.ts) calls `check()` every two minutes. Aircraft come from the shared FeedHub, so the check
 * spends the same cache and request budget as the map. The cooldowns (rule and aircraft code, time) and which
 * aircraft matched each rule at the last check are saved to storage, because the object is usually evicted between
 * two cron runs. A second, nightly cron trigger calls `cleanup()`, which removes browsers and rules the check could never
 * use (see cleanupPushData). Nothing runs until the VAPID keys and the service role key are set. Exported from the Worker entry by exports.cloudflare.ts.
 */

const SEND_TIMEOUT_MS = 10_000;

interface FeedHubNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { load(lat: number, lon: number, radiusNm: number): Promise<FeedResponse> };
}

export class PushHub extends DurableObject<Record<string, unknown>> {
  private state: RuleState = { matching: new Map(), lastAlert: new Map() };
  private running = false;
  private cleaning = false;
  private vapidCache: VapidCache = new Map();

  constructor(ctx: ConstructorParameters<typeof DurableObject>[0], env: Record<string, unknown>) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.state = {
        ...restoreCooldowns(await ctx.storage.get("cooldowns")),
        matching: restoreMatching(await ctx.storage.get("matching"), Date.now()),
      };
    });
  }

  /** Secrets come from the object's own env (globalThis.__env__ is not set inside a Durable Object). */
  private read(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const name of [
      "SUPABASE_URL",
      "SUPABASE_ANON_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "VAPID_PUBLIC_KEY",
      "VAPID_PRIVATE_KEY",
      "VAPID_SUBJECT",
    ]) {
      const v = this.env[name];
      out[name] = typeof v === "string" ? v : process.env[name];
    }
    return out;
  }

  /** The nightly tidy of data the check cannot use. Counts only; never throws for a missing setting. */
  async cleanup(): Promise<PushCleanupReport | "not-configured" | "busy"> {
    if (this.cleaning) return "busy";
    const env = this.read();
    const serviceKey = (env["SUPABASE_SERVICE_ROLE_KEY"] ?? "").trim();
    let supabase: ReturnType<typeof requireConfig<"supabase">>;
    try {
      supabase = requireConfig("supabase", env);
    } catch {
      return "not-configured";
    }
    if (!serviceKey) return "not-configured";
    this.cleaning = true;
    try {
      return await cleanupPushData({ url: supabase.SUPABASE_URL, serviceKey }, Date.now());
    } finally {
      this.cleaning = false;
    }
  }

  async check(): Promise<PushCheckReport | "not-configured" | "busy"> {
    if (this.running) return "busy";
    const env = this.read();
    let supabase: ReturnType<typeof requireConfig<"supabase">>;
    let push: ReturnType<typeof requireConfig<"push">>;
    const serviceKey = (env["SUPABASE_SERVICE_ROLE_KEY"] ?? "").trim();
    try {
      supabase = requireConfig("supabase", env);
      push = requireConfig("push", env);
    } catch {
      return "not-configured";
    }
    if (!serviceKey) return "not-configured";
    const feedNs = this.env["FEED_HUB"] as FeedHubNamespace | undefined;
    if (!feedNs || typeof feedNs.idFromName !== "function") return "not-configured";
    const feed = feedNs.get(feedNs.idFromName("global"));
    const store = { url: supabase.SUPABASE_URL, serviceKey };
    const vapid = {
      publicKey: push.VAPID_PUBLIC_KEY,
      privateKey: push.VAPID_PRIVATE_KEY,
      subject: push.VAPID_SUBJECT,
    };

    this.running = true;
    const startedAt = Date.now();
    try {
      const { state, report } = await runPushCheck(this.state, {
        loadData: () => loadPushData(store),
        loadFeed: (c) => feed.load(c.lat, c.lon, c.radiusNm),
        send: async (sub, message) => {
          const req = await buildPushRequest(sub, JSON.stringify(message), vapid, {
            ttlS: PUSH_TTL_S,
            urgency: "high",
            cache: this.vapidCache,
          });
          // A push service that hangs must not hold the check (and the next one, which would answer "busy").
          const res = await fetch(req.url, {
            ...req.init,
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
          // The body is not needed; drop it so the connection is released.
          await res.body?.cancel();
          return res.status;
        },
        deleteSubscription: (userId, endpoint) => deletePushSubscription(store, userId, endpoint),
        now: () => Date.now(),
      });
      this.state = state;
      // Matches too: the object is usually evicted between two cron runs (see serializeMatching).
      // One atomic write, so the cooldowns and the matches always come from the same check. The matches are dated
      // from the start of the check, when the feed was read.
      await this.ctx.storage.put({
        cooldowns: serializeCooldowns(state),
        matching: serializeMatching(state, startedAt),
      });
      return report;
    } finally {
      this.running = false;
    }
  }
}

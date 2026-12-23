import type { PushRuleRow, PushSubscriptionRow } from "./push-alerts";
import { isWellFormedSubscription } from "./web-push";

/*
 * Database access for the scheduled push check (Phase 10f), over Supabase's REST API with the service role key.
 * That key bypasses row-level security, so it is used only here, on the server, inside the PushHub object, and is
 * never logged or sent to a browser. Each call is one outside request; the check spends at most three of them on
 * reads and a few on deleting subscriptions a push service said are gone. The nightly cleanup (below) uses a handful more.
 */

export interface PushStoreConfig {
  url: string;
  serviceKey: string;
}

type Fetch = typeof fetch;

/**
 * Rows one read asks for. Never above the Supabase project's "Max rows" setting (1000 by default): that cuts an answer
 * without saying so, and an answer shorter than this limit is taken for the whole table.
 */
const ROW_LIMIT = 1000;
/** A slow database must not hold the check past the next cron run. */
const STORE_TIMEOUT_MS = 10_000;

function headers(c: PushStoreConfig): Record<string, string> {
  return { apikey: c.serviceKey, Authorization: `Bearer ${c.serviceKey}` };
}

async function getRows<T>(c: PushStoreConfig, path: string, f: Fetch): Promise<T[]> {
  const res = await f(`${c.url.replace(/\/$/, "")}/rest/v1/${path}`, {
    headers: headers(c),
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`push store read failed (${res.status})`);
  const data = (await res.json()) as unknown;
  const rows = Array.isArray(data) ? (data as T[]) : [];
  // The table name only: the rest of the path can hold user ids.
  if (rows.length >= ROW_LIMIT)
    console.warn(`[push-store] ${path.split("?")[0]}: row limit reached, later rows were not read`);
  return rows;
}

/**
 * Every saved browser, then the switched-on rules (longest unchanged first, so the caps keep the same rules each
 * time; rules saved together share one time, so the key decides between them).
 */
export async function loadPushData(
  c: PushStoreConfig,
  f: Fetch = fetch,
): Promise<{ subs: PushSubscriptionRow[]; rules: PushRuleRow[] }> {
  const subs = await getRows<PushSubscriptionRow>(
    c,
    `push_subscriptions?select=user_id,endpoint,p256dh,auth&order=created_at.asc&limit=${ROW_LIMIT}`,
    f,
  );
  if (subs.length === 0) return { subs, rules: [] };
  const rules = await getRows<PushRuleRow>(
    c,
    `push_rules?select=user_id,rule_id,name,conditions&enabled=eq.true&order=updated_at.asc,user_id.asc,rule_id.asc&limit=${ROW_LIMIT}`,
    f,
  );
  return { subs, rules };
}

/** Remove a browser the push service no longer knows (it answered 404 or 410). */
export async function deletePushSubscription(
  c: PushStoreConfig,
  userId: string,
  endpoint: string,
  f: Fetch = fetch,
): Promise<void> {
  const q = new URLSearchParams({ user_id: `eq.${userId}`, endpoint: `eq.${endpoint}` });
  const res = await f(`${c.url.replace(/\/$/, "")}/rest/v1/push_subscriptions?${q.toString()}`, {
    method: "DELETE",
    headers: headers(c),
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`push store delete failed (${res.status})`);
}

// ---------- nightly cleanup ----------

/** Rules newer than this are never removed as orphans: their owner may be mid-way through switching alerts on. */
export const ORPHAN_RULE_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Most outside requests the cleanup spends on deleting and the re-reads before them, so one night stays well inside the free plan's 50. */
export const CLEANUP_MAX_DELETES = 20;
/** Users whose rules one delete request removes. */
const ORPHAN_USERS_PER_REQUEST = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PushCleanupReport {
  /** Saved browsers built wrongly (not https, wrong key lengths): they could never be pushed to. */
  invalidSubscriptions: number;
  /** Users who have switched rules on but have no usable browser; their old rules were removed. */
  orphanUsers: number;
  /** True when the table was too large to read in full, so nothing was judged. */
  skipped: boolean;
}

/**
 * Nightly tidy of what the two-minute check cannot use: browsers that are built wrongly, and rules of people with no
 * browser left (for example after the push service reported their last browser gone). Both only crowd the row limit.
 * Nothing here removes a subscription that might work: a browser that merely fails to receive is left alone (an
 * outage or a wrong VAPID key looks the same as a dead browser), and so is one whose push service host is not on the
 * allowlist, which can lag behind a browser vendor's real hosts. A wrong guess would silently switch off a person's
 * alerts. Removed rules come back when the person switches alerts on again,
 * because the page copies its own rules up then (push-client.ts syncPushRules). Counts only in the report.
 */
export async function cleanupPushData(
  c: PushStoreConfig,
  now: number,
  f: Fetch = fetch,
): Promise<PushCleanupReport> {
  const report: PushCleanupReport = { invalidSubscriptions: 0, orphanUsers: 0, skipped: false };
  const subs = await getRows<PushSubscriptionRow>(
    c,
    `push_subscriptions?select=user_id,endpoint,p256dh,auth&order=created_at.asc&limit=${ROW_LIMIT}`,
    f,
  );
  // At the row limit the list may be partial, and a user missing from it would look like an orphan.
  if (subs.length >= ROW_LIMIT) return { ...report, skipped: true };

  const usable = new Set<string>();
  const invalid: PushSubscriptionRow[] = [];
  for (const s of subs) {
    if (typeof s.user_id === "string" && isWellFormedSubscription(s)) usable.add(s.user_id);
    else invalid.push(s);
  }
  let deletes = 0;
  for (const s of invalid) {
    if (deletes >= CLEANUP_MAX_DELETES) break;
    if (typeof s.user_id !== "string" || typeof s.endpoint !== "string") continue;
    deletes += 1;
    await deletePushSubscription(c, s.user_id, s.endpoint, f);
    report.invalidSubscriptions += 1;
  }

  const cutoff = new Date(now - ORPHAN_RULE_MIN_AGE_MS).toISOString();
  const old = new URLSearchParams({
    select: "user_id",
    updated_at: `lt.${cutoff}`,
    limit: String(ROW_LIMIT),
  });
  const rules = await getRows<Pick<PushRuleRow, "user_id">>(c, `push_rules?${old.toString()}`, f);
  const orphans = [
    ...new Set(
      rules.map((r) => r.user_id).filter((u): u is string => typeof u === "string" && UUID.test(u)),
    ),
  ].filter((u) => !usable.has(u));
  for (
    let i = 0;
    i < orphans.length && deletes < CLEANUP_MAX_DELETES;
    i += ORPHAN_USERS_PER_REQUEST
  ) {
    // Read again just before deleting: someone may have added a browser since the first read. The read counts toward
    // the night's request cap like a delete does.
    deletes += 1;
    const candidates = orphans.slice(i, i + ORPHAN_USERS_PER_REQUEST);
    const again = await getRows<Pick<PushSubscriptionRow, "user_id">>(
      c,
      `push_subscriptions?select=user_id&user_id=in.(${candidates.join(",")})&limit=${ROW_LIMIT}`,
      f,
    );
    const back = new Set(again.map((r) => r.user_id));
    const batch = candidates.filter((u) => !back.has(u));
    if (batch.length === 0) continue;
    deletes += 1;
    const q = new URLSearchParams({
      user_id: `in.(${batch.join(",")})`,
      updated_at: `lt.${cutoff}`,
    });
    const res = await f(`${c.url.replace(/\/$/, "")}/rest/v1/push_rules?${q.toString()}`, {
      method: "DELETE",
      headers: headers(c),
      signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`push store delete failed (${res.status})`);
    report.orphanUsers += batch.length;
  }
  return report;
}

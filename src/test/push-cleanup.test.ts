import { createECDH } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  CLEANUP_MAX_DELETES,
  ORPHAN_RULE_MIN_AGE_MS,
  cleanupPushData,
} from "@/lib/push-store.server";

/* The nightly tidy of push data (Phase 18f): only what no check could ever use is removed. */

const C = { url: "https://db.example.supabase.co", serviceKey: "service" };
const NOW = Date.parse("2026-12-14T03:43:00Z");
const browser = createECDH("prime256v1");
browser.generateKeys();
const ok = {
  endpoint: "https://fcm.googleapis.com/fcm/send/x",
  p256dh: browser.getPublicKey("base64url"),
  auth: Buffer.from("0123456789abcdef").toString("base64url"),
};
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function fakeDb(initialSubs: { user_id?: unknown; endpoint?: string }[], rules: unknown[]) {
  let subs = [...initialSubs];
  const calls: { url: URL; method: string }[] = [];
  const f = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    calls.push({ url: u, method: init.method ?? "GET" });
    if (init.method === "DELETE") {
      // Like the database: a deleted browser is gone for later reads.
      if (u.pathname.endsWith("/push_subscriptions"))
        subs = subs.filter((s) => `eq.${String(s.user_id)}` !== u.searchParams.get("user_id"));
      return new Response(null, { status: 204 });
    }
    // Like Supabase: never more than 1000 rows, whatever `limit` asks for, and nothing says the answer was cut.
    const rows = u.pathname.endsWith("/push_subscriptions") ? subs : rules;
    return Response.json(rows.slice(0, Math.min(1000, Number(u.searchParams.get("limit")))));
  };
  return { f: f as typeof fetch, calls, deletes: () => calls.filter((c) => c.method === "DELETE") };
}

describe("cleanupPushData", () => {
  it("removes rules of users with no usable browser, and only old ones", async () => {
    const db = fakeDb(
      [{ user_id: uid(1), ...ok }],
      [{ user_id: uid(1) }, { user_id: uid(2) }, { user_id: uid(2) }, { user_id: uid(3) }],
    );
    const report = await cleanupPushData(C, NOW, db.f);
    expect(report).toEqual({ invalidSubscriptions: 0, orphanUsers: 2, skipped: false });
    // The read only returns rules older than the grace period, and the delete repeats that filter.
    const cutoff = new Date(NOW - ORPHAN_RULE_MIN_AGE_MS).toISOString();
    const read = db.calls.find(
      (c) => c.url.pathname.endsWith("/push_rules") && c.method === "GET",
    )!;
    expect(read.url.searchParams.get("updated_at")).toBe(`lt.${cutoff}`);
    const [del] = db.deletes();
    expect(del!.url.searchParams.get("user_id")).toBe(`in.(${uid(2)},${uid(3)})`);
    expect(del!.url.searchParams.get("updated_at")).toBe(`lt.${cutoff}`);
  });

  it("removes saved browsers that are built wrongly, and counts their owners as having none", async () => {
    const db = fakeDb(
      [
        { user_id: uid(1), ...ok },
        { user_id: uid(2), ...ok, endpoint: "http://fcm.googleapis.com/fcm/send/x" },
      ],
      [{ user_id: uid(2) }],
    );
    const report = await cleanupPushData(C, NOW, db.f);
    expect(report).toEqual({ invalidSubscriptions: 1, orphanUsers: 1, skipped: false });
    const [sub, rules] = db.deletes();
    expect(sub!.url.pathname).toMatch(/push_subscriptions$/);
    expect(sub!.url.searchParams.get("user_id")).toBe(`eq.${uid(2)}`);
    expect(rules!.url.pathname).toMatch(/push_rules$/);
  });

  it("leaves a browser alone when only its push service host is unknown to us", async () => {
    const db = fakeDb(
      [{ user_id: uid(1), ...ok, endpoint: "https://push.new-vendor.example/send/x" }],
      [{ user_id: uid(1) }],
    );
    expect(await cleanupPushData(C, NOW, db.f)).toEqual({
      invalidSubscriptions: 0,
      orphanUsers: 0,
      skipped: false,
    });
    expect(db.deletes()).toEqual([]);
  });

  it("keeps the rules of someone who added a browser after the first read", async () => {
    let subReads = 0;
    const calls: { url: URL; method: string }[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      calls.push({ url: u, method: init.method ?? "GET" });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (u.pathname.endsWith("/push_subscriptions"))
        return Response.json(++subReads === 1 ? [] : [{ user_id: uid(1) }]);
      return Response.json([{ user_id: uid(1) }, { user_id: uid(2) }]);
    }) as typeof fetch;
    const report = await cleanupPushData(C, NOW, f);
    expect(report.orphanUsers).toBe(1);
    const [del] = calls.filter((c) => c.method === "DELETE");
    expect(del!.url.searchParams.get("user_id")).toBe(`in.(${uid(2)})`);
  });

  it("never judges from a partial list of browsers", async () => {
    // User 9 has a browser, but past the rows one answer can hold.
    const full = Array.from({ length: 1200 }, () => ({ user_id: uid(1), ...ok }));
    const db = fakeDb([...full, { user_id: uid(9), ...ok }], [{ user_id: uid(9) }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await cleanupPushData(C, NOW, db.f)).toMatchObject({ skipped: true, orphanUsers: 0 });
    expect(db.deletes()).toEqual([]);
    expect(warn.mock.calls).toEqual([
      ["[push-store] push_subscriptions: row limit reached, later rows were not read"],
    ]);
    warn.mockRestore();
  });

  it("ignores rows without a well-formed user id, so nothing odd reaches the URL", async () => {
    const db = fakeDb([], [{ user_id: "a),user_id=not.is.null" }, { user_id: 5 }, {}]);
    expect(await cleanupPushData(C, NOW, db.f)).toMatchObject({ orphanUsers: 0 });
    expect(db.deletes()).toEqual([]);
  });

  it("spends a bounded number of delete requests in one night", async () => {
    const rules = Array.from({ length: 1000 }, (_, i) => ({ user_id: uid(i + 1) }));
    const db = fakeDb([], rules);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const report = await cleanupPushData(C, NOW, db.f);
    // Deletes and the re-reads before them share the cap.
    expect(db.calls.length - 2).toBeLessThanOrEqual(CLEANUP_MAX_DELETES);
    expect(report.orphanUsers).toBe(db.deletes().length * 20);
    warn.mockRestore();
  });

  it("fails loudly when the database refuses, so the cron logs it", async () => {
    const f = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    await expect(cleanupPushData(C, NOW, f)).rejects.toThrow(/503/);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createECDH } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { Aircraft } from "@/lib/aircraft";
import { isPushEligible, newRuleState, RULE_COOLDOWN_MS, type AlertRule } from "@/lib/alert-rules";
import {
  circleFor,
  evaluatePushRules,
  MAX_PUSH_CIRCLES,
  MAX_PUSH_FEED_AGE_MS,
  MAX_PUSH_PARALLEL,
  MAX_PUSH_PER_USER,
  MAX_PUSH_SENDS,
  MAX_PUSH_SENDS_PER_USER,
  messagesByUser,
  planPushCheck,
  restoreCooldowns,
  restoreMatching,
  MATCHING_MAX_AGE_MS,
  runPushCheck,
  serializeCooldowns,
  serializeMatching,
  takeTurns,
  type PushCheckDeps,
  type PushMessage,
  type PushRuleRow,
  type PushSubscriptionRow,
} from "@/lib/push-alerts";
import { isFullError, pushRuleRows } from "@/lib/push-client";
import { deletePushSubscription, loadPushData } from "@/lib/push-store.server";
import { distanceNm } from "@/lib/route-geometry";

/* Closed-page alerts (Phase 10f): planning, matching, message building and one full check with fakes. */

function key() {
  const k = createECDH("prime256v1");
  k.generateKeys();
  return k.getPublicKey().toString("base64url");
}

function sub(user: string, n = 1): PushSubscriptionRow {
  return {
    user_id: user,
    endpoint: `https://fcm.googleapis.com/fcm/send/${user}/${n}`,
    p256dh: key(),
    auth: Buffer.from("0123456789abcdef").toString("base64url"),
  };
}

const JFK = { lat: 40.64, lon: -73.78, radiusNm: 40, label: "JFK" };

function rule(
  user: string,
  id: string,
  conditions: unknown = { kinds: ["widebody"], area: JFK },
): PushRuleRow {
  return { user_id: user, rule_id: id, name: "Heavies at JFK", conditions };
}

function plane(p: Partial<Aircraft> = {}): Aircraft {
  return {
    hex: "abc123",
    callsign: "UAL123",
    registration: "N123UA",
    type: "B77W",
    description: null,
    operator: null,
    lat: 40.7,
    lon: -73.8,
    altFt: 4000,
    onGround: false,
    gs: 200,
    track: 90,
    vRate: 0,
    squawk: "1200",
    category: "A5",
    kind: "widebody",
    kindLabel: "Heavy jet",
    seenPos: 1,
    ...p,
  };
}

describe("which rules can be checked while the page is closed", () => {
  it("needs an area no wider than the feed's largest circle", () => {
    expect(isPushEligible({ kinds: ["widebody"], area: JFK })).toBe(true);
    expect(isPushEligible({ kinds: ["widebody"] })).toBe(false);
    expect(isPushEligible({ area: { ...JFK, radiusNm: 300 } })).toBe(false);
  });

  it("keeps only eligible rules when the page saves them to the account", () => {
    const rules: AlertRule[] = [
      { id: "a", name: "A", enabled: true, createdAt: 1, conditions: { area: JFK } },
      { id: "b", name: "B", enabled: false, createdAt: 1, conditions: { military: true } },
    ];
    expect(pushRuleRows(rules)).toEqual([
      { rule_id: "a", name: "A", conditions: { area: JFK }, enabled: true },
    ]);
  });
});

describe("planning a check", () => {
  it("covers each area with a snapped feed circle", () => {
    for (const area of [
      JFK,
      { lat: 51.47, lon: -0.45, radiusNm: 7 },
      { lat: -33.9, lon: 151.2, radiusNm: 249 },
    ]) {
      const c = circleFor(area);
      // Every point of the area lies inside the circle.
      expect(distanceNm(c, area) + area.radiusNm).toBeLessThanOrEqual(c.radiusNm);
    }
  });

  it("checks only rules of users with a browser, shares circles, and cleans the stored conditions", () => {
    const plan = planPushCheck(
      [
        rule("u1", "r1"),
        rule("u2", "r1"),
        rule("u3", "r1"),
        rule("u1", "r2", { military: true }),
        rule("u1", "r3", { area: JFK, kinds: ["spaceship"] }),
        rule("u1", "r4", "not an object"),
      ],
      [sub("u1"), sub("u2"), { ...sub("u4"), endpoint: "http://insecure.example/" }],
    );
    expect(plan.rules.map((r) => r.rule.id)).toEqual(["u1:r1", "u2:r1", "u1:r3"]);
    expect(plan.rules[2]!.rule.conditions.kinds).toBeUndefined();
    expect(plan.circles).toHaveLength(1);
    expect([...plan.subscriptions.keys()]).toEqual(["u1", "u2"]);
  });

  it("caps the number of circles one check loads", () => {
    const n = MAX_PUSH_CIRCLES + 5;
    const rows = Array.from({ length: n }, (_, i) =>
      rule("u" + i, "r1", { area: { lat: 10 + i, lon: 10, radiusNm: 20, label: "x" } }),
    );
    const plan = planPushCheck(
      rows,
      rows.map((r) => sub(r.user_id)),
    );
    expect(plan.circles).toHaveLength(MAX_PUSH_CIRCLES);
    expect(plan.skipped).toBe(5);
  });
});

describe("sharing the caps between users", () => {
  it("takes every user's first rule before anyone's second", () => {
    const rows = [rule("a", "1"), rule("a", "2"), rule("a", "3"), rule("b", "1"), rule("c", "1")];
    expect(takeTurns(rows).map((r) => r.user_id + r.rule_id)).toEqual([
      "a1",
      "b1",
      "c1",
      "a2",
      "a3",
    ]);
  });

  it("does not let one account with many areas use up every circle", () => {
    const many = Array.from({ length: MAX_PUSH_CIRCLES }, (_, i) =>
      rule("greedy", "r" + i, {
        kinds: ["widebody"],
        area: { lat: 10 + i, lon: 10, radiusNm: 20, label: "x" },
      }),
    );
    const plan = planPushCheck([...many, rule("other", "r1")], [sub("greedy"), sub("other")]);
    expect(plan.circles).toHaveLength(MAX_PUSH_CIRCLES);
    expect(plan.rules.some((r) => r.userId === "other")).toBe(true);
    expect(plan.skipped).toBe(1);
  });
});

describe("matching", () => {
  const plan = planPushCheck([rule("u1", "r1")], [sub("u1")]);
  const key0 = plan.circles[0]!.key;

  it("learns on the first check, then alerts for aircraft that start matching", () => {
    let state = newRuleState();
    const first = evaluatePushRules(state, plan, new Map([[key0, [plane()]]]), 1000);
    expect(first.events).toHaveLength(0);
    state = first.state;
    const second = evaluatePushRules(
      state,
      plan,
      new Map([[key0, [plane(), plane({ hex: "def456", callsign: "BAW1" })]]]),
      2000,
    );
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({ userId: "u1", hex: "def456", lat: 40.7, lon: -73.8 });
  });

  it("keeps the previous matches when a circle failed to load, so nothing alerts twice", () => {
    const a = evaluatePushRules(newRuleState(), plan, new Map([[key0, [plane()]]]), 1000);
    const b = evaluatePushRules(a.state, plan, new Map(), 2000);
    const c = evaluatePushRules(b.state, plan, new Map([[key0, [plane()]]]), 3000);
    expect(c.events).toHaveLength(0);
  });

  it("saves and restores only the cooldowns", () => {
    const state = {
      matching: new Map([["x", new Set(["a"])]]),
      lastAlert: new Map([["u1:r1:abc123", 5]]),
    };
    const back = restoreCooldowns(JSON.parse(JSON.stringify(serializeCooldowns(state))));
    expect(back.matching.size).toBe(0);
    expect([...back.lastAlert]).toEqual([["u1:r1:abc123", 5]]);
    expect(restoreCooldowns("junk").lastAlert.size).toBe(0);
  });

  it("saves the matches too, so a check after the object was unloaded still alerts for a new aircraft", () => {
    const first = evaluatePushRules(newRuleState(), plan, new Map([[key0, [plane()]]]), 1000);
    // What a fresh object (evicted between two cron runs) reads back from storage.
    const stored = JSON.parse(
      JSON.stringify({
        cooldowns: serializeCooldowns(first.state),
        matching: serializeMatching(first.state, 1000),
      }),
    ) as { cooldowns: unknown; matching: unknown };
    const restored = {
      ...restoreCooldowns(stored.cooldowns),
      matching: restoreMatching(stored.matching, 121_000),
    };
    const second = evaluatePushRules(
      restored,
      plan,
      new Map([[key0, [plane(), plane({ hex: "def456", callsign: "BAW1" })]]]),
      121_000,
    );
    expect(second.events.map((e) => e.hex)).toEqual(["def456"]);
  });

  it("ignores saved matches that are too old or malformed", () => {
    const state = { matching: new Map([["u1:r1", new Set(["abc123"])]]), lastAlert: new Map() };
    const saved = JSON.parse(JSON.stringify(serializeMatching(state, 0))) as unknown;
    expect(restoreMatching(saved, MATCHING_MAX_AGE_MS).get("u1:r1")).toEqual(new Set(["abc123"]));
    expect(restoreMatching(saved, MATCHING_MAX_AGE_MS + 1).size).toBe(0);
    expect(restoreMatching("junk", 0).size).toBe(0);
    expect(
      restoreMatching(
        {
          at: 0,
          rules: [
            [1, 2],
            ["u1:r2", ""],
          ],
        },
        0,
      ),
    ).toEqual(new Map([["u1:r2", new Set()]]));
  });
});

describe("messages", () => {
  it("sends at most a few per user and folds the rest into the last one, with a same-site link", () => {
    const events = Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      ruleId: "u1:r1",
      hex: "abc12" + i,
      title: "Heavies at JFK: UAL" + i,
      detail: "B77W, 4,000 ft",
      userId: "u1",
      lat: 40.7,
      lon: -73.8,
    }));
    const msgs = messagesByUser(events).get("u1")!;
    expect(msgs).toHaveLength(MAX_PUSH_PER_USER);
    expect(msgs[0]).toEqual({
      title: "Heavies at JFK: UAL0",
      body: "B77W, 4,000 ft",
      tag: "rule-r1-abc120",
      url: "/?lat=40.7000&lon=-73.8000&z=9&hex=abc120",
    });
    expect(msgs[2]!.body).toMatch(/And 2 more alerts\.$/);
  });
});

describe("one check", () => {
  function deps(over: Partial<PushCheckDeps> & { aircraft?: Aircraft[] } = {}) {
    const sent: { endpoint: string; message: PushMessage }[] = [];
    const deleted: string[] = [];
    let now = 0;
    const d: PushCheckDeps = {
      loadData: async () => ({ subs: [sub("u1"), sub("u1", 2)], rules: [rule("u1", "r1")] }),
      loadFeed: async () => ({ aircraft: over.aircraft ?? [] }),
      send: async (s, message) => {
        sent.push({ endpoint: s.endpoint, message });
        return 201;
      },
      deleteSubscription: async (_u, endpoint) => void deleted.push(endpoint),
      now: () => (now += 1000),
      ...over,
    };
    return { d, sent, deleted };
  }

  it("sends a new match to every browser of the user, once", async () => {
    const quiet = deps({ aircraft: [] });
    const first = await runPushCheck(newRuleState(), quiet.d);
    expect(first.report).toMatchObject({ rules: 1, circles: 1, sent: 0 });
    const busy = deps({ aircraft: [plane()] });
    const second = await runPushCheck(first.state, busy.d);
    expect(second.report).toMatchObject({ events: 1, sent: 2, failed: 0 });
    expect(busy.sent.map((s) => s.endpoint)).toEqual([
      "https://fcm.googleapis.com/fcm/send/u1/1",
      "https://fcm.googleapis.com/fcm/send/u1/2",
    ]);
    // Same aircraft next time: no new alert.
    const third = await runPushCheck(second.state, deps({ aircraft: [plane()] }).d);
    expect(third.report.sent).toBe(0);
  });

  it("deletes a browser the push service says is gone", async () => {
    const first = await runPushCheck(newRuleState(), deps().d);
    const gone = deps({
      aircraft: [plane()],
      send: async (s) => (s.endpoint.endsWith("/1") ? 410 : 201),
    });
    const r = await runPushCheck(first.state, gone.d);
    expect(r.report).toMatchObject({ sent: 1, failed: 1, removed: 1 });
    expect(gone.deleted).toEqual(["https://fcm.googleapis.com/fcm/send/u1/1"]);
  });

  it("tries again next check when an alert reached none of the user's browsers", async () => {
    const first = await runPushCheck(newRuleState(), deps().d);
    const down = deps({ aircraft: [plane()], send: async () => 503 });
    const r = await runPushCheck(first.state, down.d);
    expect(r.report).toMatchObject({ events: 1, sent: 0, failed: 2, retried: 1 });
    const up = deps({ aircraft: [plane()] });
    const again = await runPushCheck(r.state, up.d);
    expect(again.report).toMatchObject({ events: 1, sent: 2, retried: 0 });
  });

  it("does not retry a refusal that would fail again, and caps one user's sends", async () => {
    const first = await runPushCheck(newRuleState(), deps().d);
    const refused = deps({ aircraft: [plane()], send: async () => 400 });
    const r = await runPushCheck(first.state, refused.d);
    expect(r.report).toMatchObject({ failed: 2, retried: 0 });
    const again = deps({ aircraft: [plane()] });
    await runPushCheck(r.state, again.d);
    expect(again.sent).toHaveLength(0);

    const manyBrowsers = async () => ({
      subs: [1, 2, 3, 4, 5].map((n) => sub("u1", n)),
      rules: [rule("u1", "r1")],
    });
    const learned = await runPushCheck(newRuleState(), deps({ loadData: manyBrowsers }).d);
    const many = Array.from({ length: 5 }, (_, i) => plane({ hex: "abc12" + i }));
    const capped = deps({ loadData: manyBrowsers, aircraft: many });
    await runPushCheck(learned.state, capped.d);
    // One message each fits the cap for 5 browsers: every browser gets it, with the other three events (two aircraft
    // and the rule's own "2 more aircraft" line) as a count.
    expect(new Set(capped.sent.map((s) => s.endpoint)).size).toBe(5);
    expect(capped.sent).toHaveLength(5);
    expect(capped.sent.length).toBeLessThanOrEqual(MAX_PUSH_SENDS_PER_USER);
    for (const s of capped.sent) expect(s.message.body).toMatch(/And 3 more alerts\.$/);
  });

  /** One user with this many browsers, and three new aircraft after a first check that only learned. */
  async function threeAlerts(browsers: number, send?: PushCheckDeps["send"]) {
    const subs = Array.from({ length: browsers }, (_, i) => sub("u1", i + 1));
    const loadData = async () => ({ subs, rules: [rule("u1", "r1")] });
    const learned = await runPushCheck(newRuleState(), deps({ loadData }).d);
    const aircraft = [1, 2, 3].map((n) => plane({ hex: "abc12" + n, callsign: "UAL" + n }));
    const got = new Map<string, string[]>();
    const run = deps({
      loadData,
      aircraft,
      send: async (s, m) => {
        const status = (await send?.(s, m)) ?? 201;
        const id = s.endpoint.split("/").at(-1)!;
        if (status === 201) got.set(id, [...(got.get(id) ?? []), m.title + " " + m.body]);
        return status;
      },
    });
    const { report } = await runPushCheck(learned.state, run.d);
    return { report, got, deleted: run.deleted };
  }

  it("tells every browser about every alert when messages times browsers is over the user's cap", async () => {
    const { report, got } = await threeAlerts(3);
    expect(report).toMatchObject({ events: 3, sent: 6, retried: 0 });
    expect([...got.keys()].sort()).toEqual(["1", "2", "3"]);
    for (const messages of got.values()) {
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain("UAL1");
      expect(messages[1]).toMatch(/UAL2 .*And 1 more alert\.$/);
    }
  });

  it.each([400, 401, 403, 413])(
    "still reaches a live browser behind two that refuse with %i, once each and without deleting them",
    async (status) => {
      const { report, got, deleted } = await threeAlerts(3, async (s) =>
        s.endpoint.endsWith("/3") ? 201 : status,
      );
      expect(report).toMatchObject({ sent: 2, failed: 2, removed: 0, retried: 0 });
      expect(got.get("3")).toHaveLength(2);
      expect(deleted).toEqual([]);
    },
  );

  it("sends a user all of their messages or keeps them all for the next check", async () => {
    // 3 messages for each of 7 users is 21 sends, one over the limit.
    const users = Array.from({ length: 7 }, (_, i) => "u" + i);
    const loadData = async () => ({
      subs: users.map((u) => sub(u)),
      rules: users.map((u) => rule(u, "r1")),
    });
    const learned = await runPushCheck(newRuleState(), deps({ loadData }).d);
    const aircraft = [1, 2, 3].map((n) => plane({ hex: "abc12" + n }));
    const busy = deps({ loadData, aircraft });
    const r = await runPushCheck(learned.state, busy.d);
    expect(busy.sent).toHaveLength(18);
    expect(r.report.retried).toBe(3);
    const next = deps({ loadData, aircraft });
    await runPushCheck(r.state, next.d);
    expect(next.sent.map((s) => s.endpoint.split("/").at(-2))).toEqual(["u6", "u6", "u6"]);
  });

  it("never sends more than the per-check limit", async () => {
    const users = Array.from({ length: 30 }, (_, i) => "u" + i);
    const loadData = async () => ({
      subs: users.map((u) => sub(u)),
      rules: users.map((u) => rule(u, "r1")),
    });
    const first = await runPushCheck(newRuleState(), deps({ loadData }).d);
    const many = deps({ loadData, aircraft: [plane()] });
    const r = await runPushCheck(first.state, many.d);
    expect(r.report.events).toBe(30);
    expect(many.sent).toHaveLength(MAX_PUSH_SENDS);
    // The users the budget did not reach get their alert on the next check.
    expect(r.report.retried).toBe(30 - MAX_PUSH_SENDS);
    const next = deps({ loadData, aircraft: [plane()] });
    await runPushCheck(r.state, next.d);
    expect(next.sent).toHaveLength(30 - MAX_PUSH_SENDS);
  });

  it("sends side by side, a few at a time, so a hanging push service cannot hold the check for minutes", async () => {
    const users = Array.from({ length: 25 }, (_, i) => "u" + i);
    const loadData = async () => ({
      subs: users.map((u) => sub(u)),
      rules: users.map((u) => rule(u, "r1")),
    });
    const first = await runPushCheck(newRuleState(), deps({ loadData }).d);
    vi.useFakeTimers();
    try {
      let open = 0;
      let most = 0;
      let sends = 0;
      const hang = deps({
        loadData,
        aircraft: [plane()],
        send: async () => {
          sends += 1;
          most = Math.max(most, ++open);
          await new Promise((r) => setTimeout(r, 10_000));
          open -= 1;
          throw new Error("timeout");
        },
      });
      const started = Date.now();
      const done = runPushCheck(first.state, hang.d).then((r) => ({ r, ms: Date.now() - started }));
      await vi.runAllTimersAsync();
      const { r, ms } = await done;
      expect(sends).toBe(MAX_PUSH_SENDS);
      expect(most).toBe(MAX_PUSH_PARALLEL);
      expect(ms).toBe(Math.ceil(MAX_PUSH_SENDS / MAX_PUSH_PARALLEL) * 10_000);
      expect(r.report).toMatchObject({ sent: 0, failed: MAX_PUSH_SENDS, retried: 25 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts deletes in the same limit while sending side by side", async () => {
    const users = Array.from({ length: 15 }, (_, i) => "u" + i);
    const loadData = async () => ({
      subs: users.map((u) => sub(u)),
      rules: users.map((u) => rule(u, "r1")),
    });
    const first = await runPushCheck(newRuleState(), deps({ loadData }).d);
    const gone = deps({ loadData, aircraft: [plane()], send: async () => 410 });
    const r = await runPushCheck(first.state, gone.d);
    expect(r.report).toMatchObject({ failed: 15, removed: MAX_PUSH_SENDS - 15 });
    expect(gone.deleted).toHaveLength(MAX_PUSH_SENDS - 15);
  });

  it("does nothing without rules, and treats a failed feed as not loaded", async () => {
    const empty = await runPushCheck(
      newRuleState(),
      deps({ loadData: async () => ({ subs: [], rules: [] }) }).d,
    );
    expect(empty.report.rules).toBe(0);
    const failed = await runPushCheck(
      newRuleState(),
      deps({ loadFeed: async () => ({ aircraft: [], error: "busy" }) }).d,
    );
    expect(failed.report.circlesFailed).toBe(1);
  });

  it("keeps the earlier matches when the feed only has an old copy, so nothing alerts again", async () => {
    // As the shared feed answers between paced refreshes: no error, the copy's age added to every `seenPos`.
    const copy = (ageMs: number) =>
      deps({
        loadFeed: async () => ({ aircraft: [plane({ seenPos: 1 + ageMs / 1000 })], ageMs }),
      });
    let state = (await runPushCheck(newRuleState(), deps({ aircraft: [plane()] }).d)).state;
    for (const ageMs of [MAX_PUSH_FEED_AGE_MS + 1, 29_500, 40 * 60_000]) {
      const old = await runPushCheck(state, copy(ageMs).d);
      expect(old.report).toMatchObject({ circlesFailed: 1, events: 0 });
      state = old.state;
    }
    const fresh = deps({ aircraft: [plane(), plane({ hex: "def456", callsign: "BAW1" })] });
    const r = await runPushCheck(state, fresh.d);
    // Only the aircraft that came since the last usable answer, not the one that was there all along.
    expect(r.report.events).toBe(1);
    expect(fresh.sent[0]!.message.url).toContain("hex=def456");
  });

  it("only learns when a circle's first usable answer comes after old copies", async () => {
    const old = deps({ loadFeed: async () => ({ aircraft: [plane()], ageMs: 60_000 }) });
    const first = await runPushCheck(newRuleState(), old.d);
    const r = await runPushCheck(first.state, deps({ aircraft: [plane()] }).d);
    expect(r.report).toMatchObject({ circlesFailed: 0, events: 0, sent: 0 });
  });

  it("still uses a slightly aged copy", async () => {
    const first = await runPushCheck(newRuleState(), deps().d);
    const aged = deps({
      loadFeed: async () => ({ aircraft: [plane()], ageMs: MAX_PUSH_FEED_AGE_MS }),
    });
    expect((await runPushCheck(first.state, aged.d)).report).toMatchObject({ events: 1, sent: 2 });
  });

  it("respects the cooldown when an aircraft leaves and comes back", async () => {
    let state = (await runPushCheck(newRuleState(), deps().d)).state;
    state = (await runPushCheck(state, deps({ aircraft: [plane()] }).d)).state;
    state = (await runPushCheck(state, deps({ aircraft: [] }).d)).state;
    const back = deps({ aircraft: [plane()] });
    await runPushCheck(state, back.d);
    expect(back.sent).toHaveLength(0);
    expect(RULE_COOLDOWN_MS).toBeGreaterThan(10_000);
  });
});

describe("push store (Supabase REST)", () => {
  it("reads with the service key and skips rules when nobody subscribed", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    const out = await loadPushData({ url: "https://x.supabase.co/", serviceKey: "svc" }, f);
    expect(out).toEqual({ subs: [], rules: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/^https:\/\/x\.supabase\.co\/rest\/v1\/push_subscriptions\?/);
    expect((calls[0]!.init!.headers as Record<string, string>)["apikey"]).toBe("svc");
  });

  it("reads the rules in an order that does not change between checks, and says when an answer is cut", async () => {
    const urls: URL[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = (async (url: string) => {
      const u = new URL(url);
      urls.push(u);
      return Response.json(
        u.pathname.endsWith("/push_rules")
          ? Array.from({ length: 1000 }, (_, i) => rule("u1", "r" + i))
          : [sub("u1")],
      );
    }) as typeof fetch;
    await loadPushData({ url: "https://x.supabase.co", serviceKey: "svc" }, f);
    // Rules saved together have the same updated_at; the primary key settles their order.
    expect(urls[1]!.searchParams.get("order")).toBe("updated_at.asc,user_id.asc,rule_id.asc");
    expect(warn.mock.calls).toEqual([
      ["[push-store] push_rules: row limit reached, later rows were not read"],
    ]);
    warn.mockRestore();
  });

  it("deletes one subscription by user and endpoint, and reports failures", async () => {
    let seen = "";
    const ok = (async (url: string) => {
      seen = url;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await deletePushSubscription(
      { url: "https://x.supabase.co", serviceKey: "svc" },
      "u1",
      "https://p.example/a?b=c",
      ok,
    );
    const q = new URL(seen).searchParams;
    expect(q.get("user_id")).toBe("eq.u1");
    expect(q.get("endpoint")).toBe("eq.https://p.example/a?b=c");
    const bad = (async () => new Response(null, { status: 500 })) as typeof fetch;
    await expect(
      deletePushSubscription({ url: "https://x.supabase.co", serviceKey: "svc" }, "u1", "e", bad),
    ).rejects.toThrow();
  });
});

describe("web push migration", () => {
  const sql = readFileSync(
    join(process.cwd(), "supabase", "migrations", "20261125000000_web_push.sql"),
    "utf8",
  ).toLowerCase();

  it("limits each table to the user's own rows for every action", () => {
    for (const table of ["push_subscriptions", "push_rules"]) {
      expect(sql).toContain(`alter table public.${table} enable row level security`);
      for (const action of ["select", "insert", "update", "delete"]) {
        expect(sql).toMatch(new RegExp(`on public\\.${table}\\s+for ${action}`));
      }
      expect(sql).toMatch(new RegExp(`create table public\\.${table} \\([^;]*on delete cascade`));
    }
    expect(sql).not.toContain("security definer");
  });
});

describe("web push limits migration", () => {
  const sql = readFileSync(
    join(process.cwd(), "supabase", "migrations", "20261125010000_web_push_limits.sql"),
    "utf8",
  ).toLowerCase();

  it("moves the limits out of the insert policies, into triggers that also set the timestamps", () => {
    for (const table of ["push_subscriptions", "push_rules"]) {
      // A policy that counts rows of its own table makes Postgres refuse every insert (infinite recursion).
      const policy = sql.match(new RegExp(`create policy "${table}_insert_own"[^;]*;`))?.[0] ?? "";
      expect(policy).toContain("auth.uid()");
      expect(policy).not.toContain("count(");
      expect(sql).toMatch(new RegExp(`before insert or update on public\\.${table}`));
    }
    expect(sql).toContain(">= 5");
    expect(sql).toContain(">= 20");
    expect(sql).toContain("new.created_at := now()");
    expect(sql).toContain("new.created_at := old.created_at");
    expect(sql).toContain("new.updated_at := now()");
    expect(sql).toContain("set search_path = ''");
    expect(sql).not.toContain("security definer");
  });

  it("is read by the page as a full account only for the limit error", () => {
    expect(
      isFullError({ code: "23514", message: "push subscriptions are full (5 browsers)" }),
    ).toBe(true);
    expect(
      isFullError({
        code: "23514",
        message: 'violates check constraint "push_subscriptions_endpoint_check"',
      }),
    ).toBe(false);
    expect(isFullError({ code: "42501", message: "row-level security" })).toBe(false);
  });
});

describe("quiet hours for closed-page alerts", () => {
  const quiet = { from: 22 * 60, to: 7 * 60, tz: "UTC" };
  const night = Date.UTC(2026, 0, 15, 23, 0);
  const morning = Date.UTC(2026, 0, 16, 7, 0);
  const quietRule = rule("u1", "r1", { kinds: ["widebody"], area: JFK, quiet });

  it("travel with every copied rule while they are on", () => {
    const r: AlertRule = {
      id: "a",
      name: "A",
      enabled: true,
      createdAt: 0,
      conditions: { area: JFK },
    };
    expect(pushRuleRows([r], quiet)[0]!.conditions).toEqual({ area: JFK, quiet });
    expect(pushRuleRows([r])[0]!.conditions).toEqual({ area: JFK });
  });

  it("send nothing at night, learn what is there, and alert again in the morning", () => {
    const plan = planPushCheck([quietRule], [sub("u1")]);
    expect(plan.rules[0]!.quiet).toEqual(quiet);
    const key = plan.circles[0]!.key;
    const feed = (...a: Aircraft[]) => new Map([[key, a]]);
    const start = evaluatePushRules(newRuleState(), plan, feed(), night);
    const held = evaluatePushRules(start.state, plan, feed(plane()), night + 120_000);
    expect(held.events).toEqual([]);
    expect(held.held).toBe(1);
    // Still there when the night ends: known already, so no burst.
    const after = evaluatePushRules(held.state, plan, feed(plane()), morning);
    expect(after.events).toEqual([]);
    // It left and came back: nobody was told about it before, so no cooldown applies.
    const gone = evaluatePushRules(held.state, plan, feed(), morning);
    const back = evaluatePushRules(gone.state, plan, feed(plane()), morning + 120_000);
    expect(back.events).toHaveLength(1);
    expect(back.held).toBe(0);
  });

  it.each([
    ["7500", "Hijack"],
    ["7600", "Radio failure"],
    ["7700", "General emergency"],
  ])("let an aircraft squawking %s through and say why", (squawk, meaning) => {
    const plan = planPushCheck([quietRule], [sub("u1")]);
    const key = plan.circles[0]!.key;
    const start = evaluatePushRules(newRuleState(), plan, new Map([[key, []]]), night);
    const feed = new Map([[key, [plane({ hex: "aaaaaa" }), plane({ hex: "bbbbbb", squawk })]]]);
    const r = evaluatePushRules(start.state, plan, feed, night + 120_000);
    expect(r.held).toBe(1); // the ordinary one
    expect(r.events.map((e) => e.hex)).toEqual(["bbbbbb"]);
    expect(r.events[0]!.detail).toContain(`Squawk ${squawk}, ${meaning}`);
    // Told once: the next check does not repeat it.
    expect(evaluatePushRules(r.state, plan, feed, night + 240_000).events).toEqual([]);
  });

  it("do not lose an emergency among more new matches than one rule may show", () => {
    const plan = planPushCheck([quietRule], [sub("u1")]);
    const key = plan.circles[0]!.key;
    const start = evaluatePushRules(newRuleState(), plan, new Map([[key, []]]), night);
    const many = Array.from({ length: 12 }, (_, i) => plane({ hex: "a0000" + i.toString(16) }));
    many.push(plane({ hex: "bbbbbb", squawk: "7700" }));
    const r = evaluatePushRules(start.state, plan, new Map([[key, many]]), night + 120_000);
    expect(r.events.map((e) => e.hex)).toEqual(["bbbbbb"]);
  });

  it("ignore a broken window instead of silencing the rule", () => {
    const bad = rule("u1", "r1", { area: JFK, quiet: { from: 0, to: 1439, tz: 5 } });
    expect(planPushCheck([bad], [sub("u1")]).rules[0]!.quiet).toBeNull();
  });
});

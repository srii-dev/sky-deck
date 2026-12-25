import { snapFeedCircle } from "./adsb-sources";
import { EMERGENCY_SQUAWKS, isEmergency, type Aircraft } from "./aircraft";
import {
  cleanConditions,
  evaluateRules,
  isPushEligible,
  MAX_ALERT_RULES,
  MAX_RULE_NAME,
  RULE_COOLDOWN_MS,
  RULE_MAX_SEEN_POS_S,
  type AlertRule,
  type RuleAircraft,
  type RuleEvent,
  type RuleState,
} from "./alert-rules";
import { cleanQuietWindow, isQuietInZone, type QuietWindow } from "./quiet-hours";
import { isGoneStatus, isValidSubscription, type PushSubscriptionKeys } from "./web-push";

/*
 * The closed-page alert check (Phase 10f), as pure functions. Server only (it uses the feed's circle snapping). The scheduled job (src/server/push-hub.ts) loads the
 * rules and browsers people saved for push, asks the shared feed for the areas those rules watch, runs the same rule
 * matching the page uses (alert-rules.ts) and turns new matches into notifications.
 * Only rules with an area are checked: a rule such as "any military aircraft" would need the whole world's feed.
 * Everything is capped so one check stays inside the Workers free plan (50 outside requests per run).
 */

/** Distinct feed circles one check may load; rules beyond this wait (oldest rules first). */
export const MAX_PUSH_CIRCLES = 20;
/** Rules one check evaluates. */
export const MAX_PUSH_RULES = 300;
/** Pushes one check may send in total, and per user. */
export const MAX_PUSH_SENDS = 20;
export const MAX_PUSH_PER_USER = 3;
/** Pushes one user's alerts may use in one check, over all their browsers. */
export const MAX_PUSH_SENDS_PER_USER = 6;
/**
 * Browsers served at the same time: one after another, a push service that hangs (10 s each) could hold the check past
 * the next cron run. Workers allow 6 open connections at once; more would wait while their time already runs.
 */
export const MAX_PUSH_PARALLEL = 6;
/** Subscriptions per user (the database allows the same). Not above MAX_PUSH_SENDS_PER_USER: each gets a message. */
export const MAX_PUSH_SUBSCRIPTIONS = 5;
/** How long a push service may hold an alert for a device that is offline: older news is no use. */
export const PUSH_TTL_S = 15 * 60;
/**
 * A feed answer older than this counts as not loaded. The shared feed may answer with a saved copy (up to an hour old
 * with the provider key), and the copy's age is part of every `seenPos`: near the rules' age limit no aircraft matches
 * any more, which would look as if all of them had left. A third of that limit leaves room for the reports' own age.
 */
export const MAX_PUSH_FEED_AGE_MS = (RULE_MAX_SEEN_POS_S * 1000) / 3;
/** Extra margin around an area before the circle is snapped, so the snapped centre still covers its edge. */
const CIRCLE_MARGIN_NM = 3;

export interface PushRuleRow {
  user_id: string;
  rule_id: string;
  name: string;
  conditions: unknown;
}

export interface PushSubscriptionRow extends PushSubscriptionKeys {
  user_id: string;
}

export interface PushCircle {
  key: string;
  lat: number;
  lon: number;
  radiusNm: number;
}

export interface PlannedRule {
  userId: string;
  /** user id + ":" + rule id, so rules of different users never share state. */
  rule: AlertRule;
  circleKey: string;
  /** Quiet hours of the browser that saved the rule: matches are learned, but only emergency squawks are sent. */
  quiet: QuietWindow | null;
}

export interface PushPlan {
  circles: PushCircle[];
  rules: PlannedRule[];
  subscriptions: Map<string, PushSubscriptionKeys[]>;
  /** Rules left out because of the caps (reported in the log as a count only). */
  skipped: number;
}

export function circleFor(area: { lat: number; lon: number; radiusNm: number }): PushCircle {
  const c = snapFeedCircle(area.lat, area.lon, area.radiusNm + CIRCLE_MARGIN_NM);
  return { ...c, key: `${c.lat},${c.lon},${c.radiusNm}` };
}

export function pushRuleKey(userId: string, ruleId: string): string {
  return userId + ":" + ruleId;
}

/**
 * The rows in turns: every user's first rule, then every user's second, and so on (users and their rules keep the
 * database's oldest-first order). The caps then cut the last turns, so one account with many rules in different
 * areas cannot use up every circle while other people's first rules wait.
 */
export function takeTurns(rows: readonly PushRuleRow[]): PushRuleRow[] {
  const byUser = new Map<unknown, PushRuleRow[]>();
  for (const row of rows) {
    const list = byUser.get(row.user_id) ?? [];
    list.push(row);
    byUser.set(row.user_id, list);
  }
  const out: PushRuleRow[] = [];
  const lists = [...byUser.values()];
  for (let turn = 0; out.length < rows.length; turn++) {
    for (const list of lists) if (turn < list.length) out.push(list[turn]!);
  }
  return out;
}

/** Which circles to load and which rules to check, from the rows the database returned. */
export function planPushCheck(
  ruleRows: readonly PushRuleRow[],
  subRows: readonly PushSubscriptionRow[],
): PushPlan {
  const subscriptions = new Map<string, PushSubscriptionKeys[]>();
  for (const s of subRows) {
    if (typeof s.user_id !== "string" || !isValidSubscription(s)) continue;
    const list = subscriptions.get(s.user_id) ?? [];
    if (list.length >= MAX_PUSH_SUBSCRIPTIONS) continue;
    list.push({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth });
    subscriptions.set(s.user_id, list);
  }

  const circles = new Map<string, PushCircle>();
  const rules: PlannedRule[] = [];
  const perUser = new Map<string, number>();
  let skipped = 0;
  for (const row of takeTurns(ruleRows)) {
    if (typeof row.user_id !== "string" || !subscriptions.has(row.user_id)) continue;
    const ruleId = typeof row.rule_id === "string" ? row.rule_id.slice(0, 40) : "";
    const conditions = cleanConditions(row.conditions);
    if (!ruleId || !isPushEligible(conditions) || !conditions.area) continue;
    const n = perUser.get(row.user_id) ?? 0;
    if (n >= MAX_ALERT_RULES) continue;
    const circle = circleFor(conditions.area);
    if (
      rules.length >= MAX_PUSH_RULES ||
      (!circles.has(circle.key) && circles.size >= MAX_PUSH_CIRCLES)
    ) {
      skipped += 1;
      continue;
    }
    perUser.set(row.user_id, n + 1);
    circles.set(circle.key, circle);
    const name = typeof row.name === "string" ? row.name.replace(/\s+/g, " ").trim() : "";
    rules.push({
      userId: row.user_id,
      circleKey: circle.key,
      quiet: cleanQuietWindow((row.conditions as { quiet?: unknown }).quiet),
      rule: {
        id: pushRuleKey(row.user_id, ruleId),
        name: name.slice(0, MAX_RULE_NAME) || "Alert rule",
        enabled: true,
        createdAt: 0,
        conditions,
      },
    });
  }
  return { circles: [...circles.values()], rules, subscriptions, skipped };
}

function toRuleAircraft(a: Aircraft): RuleAircraft {
  return {
    hex: a.hex,
    callsign: a.callsign,
    registration: a.registration,
    type: a.type,
    kind: a.kind,
    lat: a.lat,
    lon: a.lon,
    altFt: a.altFt,
    onGround: a.onGround,
    gs: a.gs,
    track: a.track,
    squawk: a.squawk,
    military: a.military,
    seenPos: a.seenPos,
  };
}

export interface PushEvent extends RuleEvent {
  userId: string;
  lat: number | null;
  lon: number | null;
}

/**
 * Run the rules over the loaded circles. A circle that failed to load (absent from `feeds`) keeps its rules'
 * previous matches, so a provider hiccup neither alerts again for every aircraft nor forgets them. A rule whose
 * circle has not loaded yet has no matches, so its first loaded check only learns.
 * In a rule's quiet hours its matches are learned but raise nothing, so the end of the night sends no burst. An
 * aircraft with an emergency squawk (7500, 7600, 7700) gets through, and its message says so, day or night.
 */
export function evaluatePushRules(
  state: RuleState,
  plan: Pick<PushPlan, "rules">,
  feeds: ReadonlyMap<string, readonly Aircraft[]>,
  now: number,
): { events: PushEvent[]; state: RuleState; held: number } {
  const matching = new Map<string, Set<string>>();
  let lastAlert = state.lastAlert;
  const events: PushEvent[] = [];
  let held = 0;
  const byCircle = new Map<string, PlannedRule[]>();
  for (const r of plan.rules) {
    const list = byCircle.get(r.circleKey) ?? [];
    list.push(r);
    byCircle.set(r.circleKey, list);
  }
  for (const [key, planned] of byCircle) {
    const feed = feeds.get(key);
    if (!feed) {
      for (const p of planned) {
        const prev = state.matching.get(p.rule.id);
        if (prev) matching.set(p.rule.id, prev);
      }
      continue;
    }
    const aircraft = feed.map(toRuleAircraft);
    const where = new Map(aircraft.map((a) => [a.hex, a]));
    const r = evaluateRules(
      { matching: state.matching, lastAlert },
      planned.map((p) => p.rule),
      aircraft,
      now,
    );
    lastAlert = r.state.lastAlert;
    for (const [id, set] of r.state.matching) matching.set(id, set);
    const byId = new Map(planned.map((p) => [p.rule.id, p]));
    for (const e of r.events) {
      const a = e.hex ? where.get(e.hex) : undefined;
      const emergency = a && isEmergency(a.squawk) ? a.squawk : null;
      const quiet = byId.get(e.ruleId)?.quiet;
      if (!emergency && quiet && isQuietInZone(quiet, now)) {
        held += 1;
        // Nobody was told, so the aircraft may alert when it comes back after the quiet hours.
        if (e.hex) lastAlert.delete(e.ruleId + ":" + e.hex);
        continue;
      }
      events.push({
        ...e,
        detail: emergency
          ? [`Squawk ${emergency}, ${EMERGENCY_SQUAWKS[emergency]}`, e.detail]
              .filter(Boolean)
              .join(". ")
          : e.detail,
        userId: byId.get(e.ruleId)?.userId ?? "",
        lat: a ? a.lat : null,
        lon: a ? a.lon : null,
      });
    }
  }
  return { events, state: { matching, lastAlert }, held };
}

export interface PushMessage {
  title: string;
  body: string;
  /** Same tag replaces an older notification on the device instead of stacking. */
  tag: string;
  /** A same-site path the notification opens. */
  url: string;
}

function eventUrl(e: PushEvent): string {
  const p = new URLSearchParams();
  if (e.lat != null && e.lon != null) {
    p.set("lat", e.lat.toFixed(4));
    p.set("lon", e.lon.toFixed(4));
    p.set("z", "9");
  }
  if (/^[0-9a-f]{6}$/.test(e.hex)) p.set("hex", e.hex);
  const q = p.toString();
  return q ? "/?" + q : "/";
}

/**
 * Notifications per user: at most MAX_PUSH_PER_USER, and no more than all of the user's browsers can get inside
 * MAX_PUSH_SENDS_PER_USER; the rest is folded into one "and N more" line. So every browser hears about everything.
 */
export function messagesByUser(
  events: readonly PushEvent[],
  subscriptions: PushPlan["subscriptions"] = new Map(),
): Map<string, PushMessage[]> {
  const grouped = new Map<string, PushEvent[]>();
  for (const e of events) {
    if (!e.userId) continue;
    const list = grouped.get(e.userId) ?? [];
    list.push(e);
    grouped.set(e.userId, list);
  }
  const out = new Map<string, PushMessage[]>();
  for (const [user, list] of grouped) {
    const browsers = subscriptions.get(user)?.length || 1;
    const max = Math.min(MAX_PUSH_PER_USER, Math.floor(MAX_PUSH_SENDS_PER_USER / browsers));
    const msgs: PushMessage[] = list.slice(0, max).map((e) => ({
      title: e.title.slice(0, 80),
      body: e.detail.slice(0, 120),
      tag: "rule-" + e.ruleId.slice(e.ruleId.indexOf(":") + 1) + (e.hex ? "-" + e.hex : ""),
      url: eventUrl(e),
    }));
    const extra = list.length - msgs.length;
    if (extra > 0 && msgs.length > 0) {
      const last = msgs[msgs.length - 1]!;
      last.body =
        (last.body ? last.body + ". " : "") + `And ${extra} more alert${extra === 1 ? "" : "s"}.`;
    }
    out.set(user, msgs);
  }
  return out;
}

// ---------- state kept between checks ----------

/*
 * Both halves of the rule state are saved to the object's storage after every check. The cron runs every two minutes
 * and an idle Durable Object is evicted after 70 to 140 seconds, so memory alone would usually be empty again at the
 * next check: every check would then only learn which aircraft match (evaluateRules treats a rule without previous
 * matches as new) and never alert. Saved matches older than MATCHING_MAX_AGE_MS are ignored, so a check after a long
 * pause (no subscribers for a while, a stopped cron) learns again instead of alerting for every aircraft at once.
 */

/** Saved matches older than this are not used: the next check only learns, as on a first start. */
export const MATCHING_MAX_AGE_MS = 10 * 60 * 1000;
/** Upper bound on the saved matches (characters of aircraft codes); rules past it only learn again next check. */
export const MAX_SAVED_MATCH_CHARS = 1_000_000;

export interface SavedMatching {
  at: number;
  /** Rule key ("user:rule") and its matching aircraft codes, joined by commas. */
  rules: [string, string][];
}

export function serializeCooldowns(state: RuleState): [string, number][] {
  return [...state.lastAlert];
}

export function serializeMatching(state: RuleState, now: number): SavedMatching {
  const rules: [string, string][] = [];
  let chars = 0;
  for (const [ruleId, hexes] of state.matching) {
    const joined = [...hexes].join(",");
    chars += ruleId.length + joined.length;
    if (chars > MAX_SAVED_MATCH_CHARS) break;
    rules.push([ruleId, joined]);
  }
  return { at: now, rules };
}

/** The saved matches, or an empty map when they are missing, malformed or too old. */
export function restoreMatching(saved: unknown, now: number): Map<string, Set<string>> {
  const matching = new Map<string, Set<string>>();
  const s = saved as Partial<SavedMatching> | null | undefined;
  if (!s || typeof s.at !== "number" || !Array.isArray(s.rules)) return matching;
  if (!(now - s.at >= 0 && now - s.at <= MATCHING_MAX_AGE_MS)) return matching;
  for (const item of s.rules) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "string")
      continue;
    matching.set(item[0], new Set(item[1] ? item[1].split(",") : []));
  }
  return matching;
}

export function restoreCooldowns(saved: unknown): RuleState {
  const lastAlert = new Map<string, number>();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      if (
        Array.isArray(item) &&
        typeof item[0] === "string" &&
        typeof item[1] === "number" &&
        Number.isFinite(item[1])
      )
        lastAlert.set(item[0], item[1]);
    }
  }
  return { matching: new Map(), lastAlert };
}

// ---------- one check ----------

export interface PushCheckDeps {
  loadData(): Promise<{ subs: PushSubscriptionRow[]; rules: PushRuleRow[] }>;
  /** The shared feed for one circle; an answer with `error`, or older than MAX_PUSH_FEED_AGE_MS, counts as not loaded. */
  loadFeed(
    circle: PushCircle,
  ): Promise<{ aircraft: Aircraft[]; error?: string | undefined; ageMs?: number | undefined }>;
  /** Encrypt and send one push; returns the push service's HTTP status. */
  send(sub: PushSubscriptionKeys, message: PushMessage): Promise<number>;
  deleteSubscription(userId: string, endpoint: string): Promise<void>;
  now(): number;
}

export interface PushCheckReport {
  rules: number;
  circles: number;
  /** Circles not judged: the feed gave an error or only a copy too old to use. */
  circlesFailed: number;
  skipped: number;
  events: number;
  /** Alerts not sent because of quiet hours. */
  held: number;
  sent: number;
  failed: number;
  removed: number;
  /** Alerts kept for the next check because they reached none of the user's browsers. */
  retried: number;
}

/** Run one check. Counts only in the report: no ids, addresses or flights, so it can be logged. */
export async function runPushCheck(
  state: RuleState,
  deps: PushCheckDeps,
): Promise<{ state: RuleState; report: PushCheckReport }> {
  const { subs, rules } = await deps.loadData();
  const plan = planPushCheck(rules, subs);
  const report: PushCheckReport = {
    rules: plan.rules.length,
    circles: plan.circles.length,
    circlesFailed: 0,
    skipped: plan.skipped,
    events: 0,
    held: 0,
    sent: 0,
    failed: 0,
    removed: 0,
    retried: 0,
  };
  if (plan.rules.length === 0) {
    // Nothing to check: still drop cooldowns old enough to have no effect.
    const now = deps.now();
    const lastAlert = new Map(
      [...state.lastAlert].filter(([, at]) => now - at <= RULE_COOLDOWN_MS),
    );
    return { state: { matching: new Map(), lastAlert }, report };
  }

  const feeds = new Map<string, Aircraft[]>();
  await Promise.all(
    plan.circles.map(async (c) => {
      try {
        const r = await deps.loadFeed(c);
        if (r.error || (r.ageMs ?? 0) > MAX_PUSH_FEED_AGE_MS) report.circlesFailed += 1;
        else feeds.set(c.key, r.aircraft);
      } catch {
        report.circlesFailed += 1;
      }
    }),
  );

  const result = evaluatePushRules(state, plan, feeds, deps.now());
  report.events = result.events.length;
  report.held = result.held;
  let budget = MAX_PUSH_SENDS;
  const retry = new Set<string>();
  const delivered = new Set<string>();
  // Worth trying again next check: a push service had a passing problem (5xx, 429, network). Other refusals
  // (400, 401, 403, 413) would fail the same way again.
  const transient = new Set<string>();

  /** One browser's messages, one after another. Their sends are already taken from the budget. */
  const sendAll = async (userId: string, sub: PushSubscriptionKeys, messages: PushMessage[]) => {
    let gone = false;
    let left = messages.length;
    for (const m of messages) {
      left -= 1;
      try {
        const status = await deps.send(sub, m);
        if (status >= 200 && status < 300) {
          report.sent += 1;
          delivered.add(userId);
          continue;
        }
        report.failed += 1;
        if (status === 429 || status >= 500) {
          transient.add(userId);
          continue;
        }
        // Refused for good: this browser's other messages would be too. It is only deleted when the push service
        // says it is gone; a 403 can also mean our own keys are wrong, and would delete everyone's browsers.
        gone = isGoneStatus(status);
        break;
      } catch {
        report.failed += 1;
        transient.add(userId);
      }
    }
    budget += left;
    if (gone && budget > 0) {
      budget -= 1;
      try {
        await deps.deleteSubscription(userId, sub.endpoint);
        report.removed += 1;
      } catch {
        /* tried again after the next failed push */
      }
    }
  };

  const jobs: (() => Promise<void>)[] = [];
  for (const [userId, messages] of messagesByUser(result.events, plan.subscriptions)) {
    const targets = plan.subscriptions.get(userId) ?? [];
    // All of a user's sends or none: a part would count as delivered and the rest would be lost. Never more than
    // MAX_PUSH_SENDS_PER_USER, so one user (many browsers, or broken ones) can never use up the whole check.
    const sends = targets.length * messages.length;
    if (sends > budget) {
      retry.add(userId);
      continue;
    }
    budget -= sends;
    for (const sub of targets) jobs.push(() => sendAll(userId, sub, messages));
  }
  const runJobs = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job();
  };
  await Promise.all(Array.from({ length: MAX_PUSH_PARALLEL }, runJobs));
  for (const userId of transient) if (!delivered.has(userId)) retry.add(userId);
  // A user whose alerts were not sent, or reached none of their browsers for a passing reason, gets them again next
  // check: their matches and cooldowns are taken back, so the aircraft count as new.
  for (const e of result.events) {
    if (!retry.has(e.userId) || !e.hex) continue;
    result.state.matching.get(e.ruleId)?.delete(e.hex);
    result.state.lastAlert.delete(e.ruleId + ":" + e.hex);
    report.retried += 1;
  }
  return { state: result.state, report };
}

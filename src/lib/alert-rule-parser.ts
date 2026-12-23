import type { AircraftKind } from "./aircraft-kind";
import {
  DEFAULT_APPROACH,
  describeConditions,
  hasConditions,
  MAX_AREA_NM,
  overheadConditions,
  type RuleConditions,
} from "./alert-rules";

/*
 * Plain-English alert rules (Phase 10e): "tell me about a heavy jet below 5,000 ft within 40 nm of JFK" becomes a
 * rule the visitor can check and save. This is a small keyword parser, not AI: it understands a fixed set of
 * phrases and says what it understood and what it did not, so nothing is guessed silently. An AI version could
 * sit behind the same result shape later (Phase 18g).
 */

export interface PlaceMatch {
  lat: number;
  lon: number;
  label: string;
}

export type PlaceResolver = (text: string) => PlaceMatch | null;

export interface ParsedRule {
  conditions: RuleConditions;
  name: string;
  /** What was understood, for the visitor to check, for example "below 5,000 ft". */
  understood: string[];
  /** Words that were not understood. */
  ignored: string[];
  /** Problems that stop the rule from being created. */
  errors: string[];
  ok: boolean;
}

export const DEFAULT_AREA_NM = 25;
/** The highest altitude a saved rule can hold (cleanConditions in alert-rules.ts). */
const MAX_ALTITUDE_FT = 60000;
const NM_PER_MILE = 0.868976;
const NM_PER_KM = 0.539957;

const STOP = new Set([
  "alert",
  "alerts",
  "me",
  "tell",
  "notify",
  "when",
  "whenever",
  "if",
  "a",
  "an",
  "any",
  "the",
  "is",
  "are",
  "there",
  "that",
  "which",
  "i",
  "want",
  "to",
  "know",
  "about",
  "show",
  "of",
  "in",
  "at",
  "for",
  "with",
  "and",
  "or",
  "on",
  "aircraft",
  "plane",
  "planes",
  "flight",
  "flights",
  "jet",
  "jets",
  "appears",
  "appear",
  "comes",
  "come",
  "gets",
  "get",
  "goes",
  "go",
  "near",
  "within",
  "around",
  "than",
  "less",
  "more",
  "ft",
  "feet",
  "foot",
  "nm",
  "miles",
  "mile",
  "mi",
  "km",
  "starting",
  "starts",
  "begins",
  "beginning",
  "callsign",
  "number",
  "my",
  "area",
  "from",
  "up",
  "please",
  "new",
  "any",
  "anything",
  "something",
]);

const KIND_WORDS: Record<string, AircraftKind> = {
  heavy: "widebody",
  heavies: "widebody",
  widebody: "widebody",
  widebodies: "widebody",
  "wide-body": "widebody",
  narrowbody: "narrowbody",
  narrowbodies: "narrowbody",
  "narrow-body": "narrowbody",
  bizjet: "bizjet",
  bizjets: "bizjet",
  helicopter: "helicopter",
  helicopters: "helicopter",
  heli: "helicopter",
  helis: "helicopter",
  chopper: "helicopter",
  choppers: "helicopter",
  glider: "glider",
  gliders: "glider",
  balloon: "balloon",
  balloons: "balloon",
  drone: "drone",
  drones: "drone",
};

const FEET = new Set(["ft", "feet", "foot"]);

/** After a number, these say that it is not a height in feet: "under 10 miles from JFK", "over 500 knots". */
const NOT_FEET = new Set([
  "nm",
  "nmi",
  "nautical",
  "mi",
  "mile",
  "miles",
  "km",
  "kilometer",
  "kilometers",
  "kilometre",
  "kilometres",
  "m",
  "meter",
  "meters",
  "metre",
  "metres",
  "kt",
  "kts",
  "knots",
  "mph",
  "kph",
  "k",
  "thousand",
]);

const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";

/** Drop punctuation, but keep a decimal point: "2.5k" is not "25k". A leading ".5" becomes "0.5". */
function clean(token: string): string {
  let out = "";
  for (let i = 0; i < token.length; i++) {
    const ch = token[i] ?? "";
    if (ch === "." && isDigit(token[i + 1]) && (out === "" || isDigit(token[i - 1]))) {
      out += out === "" ? "0." : ".";
      continue;
    }
    // A decimal comma ("12,5 km"): one or two digits follow, while a thousands comma has three.
    if (ch === "," && isDigit(token[i - 1]) && /^\d{1,2}(?![\d,])/.test(token.slice(i + 1))) {
      out += ".";
      continue;
    }
    if (
      ch === "." ||
      ch === "," ||
      ch === ";" ||
      ch === ":" ||
      ch === "!" ||
      ch === "?" ||
      ch === '"' ||
      ch === "'"
    )
      continue;
    out += ch;
  }
  return out;
}

/** A number joined to its unit as two words: "5000ft" is "5000" and "ft". Other words stay whole. */
function splitUnit(token: string): string[] {
  const m = /^(\d[\d.]*k?)-?(ft|feet|foot|nmi?|mi|miles?|km)$/.exec(token);
  return m ? [m[1] ?? "", m[2] ?? ""] : [token];
}

/** "5000", "5,000", "5k", "2.5k" or "fl350" in feet; null when it is not a number. */
export function parseAltitudeFt(token: string): number | null {
  const t = clean(token).toLowerCase();
  if (t.startsWith("fl") && t.length > 2) {
    const n = Number(t.slice(2));
    return Number.isFinite(n) && n >= 0 && n <= 600 ? n * 100 : null;
  }
  let mult = 1;
  let body = t;
  if (body.endsWith("k")) {
    mult = 1000;
    body = body.slice(0, -1);
  }
  body = body.split(",").join("");
  // "10.000 ft" is ten thousand written the European way; nobody gives an altitude to a thousandth of a foot.
  if (mult === 1 && /^[1-9]\d{0,2}\.\d{3}$/.test(body)) body = body.replace(".", "");
  if (body === "" || !(body[0] && body[0] >= "0" && body[0] <= "9")) return null;
  const n = Number(body);
  return Number.isFinite(n) ? Math.round(n * mult) : null;
}

function numberToken(token: string | undefined): number | null {
  if (!token) return null;
  const t = clean(token).split(",").join("");
  if (t === "" || !(t[0] && t[0] >= "0" && t[0] <= "9")) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function parseRuleText(text: string, resolve: PlaceResolver): ParsedRule {
  const tokens = text
    .toLowerCase()
    .split(" ")
    .map(clean)
    .flatMap(splitUnit)
    .filter((t) => t !== "");
  const c: RuleConditions = {};
  const understood: string[] = [];
  const errors: string[] = [];
  const used = new Array<boolean>(tokens.length).fill(false);
  const mark = (...idx: number[]) => idx.forEach((i) => (used[i] = true));
  const altitudeAt = (i: number): number | null =>
    NOT_FEET.has(tokens[i + 1] ?? "") ? null : parseAltitudeFt(tokens[i] ?? "");

  // A rule holds one squawk, one callsign, one area and one of air or ground. A second, different one is left
  // unused, so it is listed as not understood instead of quietly replacing the first.
  const free = <T>(have: T | undefined, want: T) => have === undefined || have === want;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    const next = tokens[i + 1];
    const next2 = tokens[i + 2];

    if (t === "military" || t === "mil" || t === "government" || t === "gov") {
      c.military = true;
      understood.push("military aircraft");
      mark(i);
      continue;
    }
    const kind = KIND_WORDS[t];
    if (kind) {
      c.kinds = [...new Set([...(c.kinds ?? []), kind])];
      understood.push(t);
      mark(i);
      continue;
    }
    // Two-word kinds.
    if (
      (t === "business" || t === "private") &&
      (next === "jet" || next === "jets" || next === "plane" || next === "planes")
    ) {
      c.kinds = [...new Set([...(c.kinds ?? []), "bizjet" as AircraftKind])];
      understood.push("business jet");
      mark(i, i + 1);
      i += 1;
      continue;
    }
    if (
      (t === "light" || t === "small" || t === "general") &&
      (next === "aircraft" || next === "plane" || next === "planes" || next === "aviation")
    ) {
      c.kinds = [...new Set([...(c.kinds ?? []), "light" as AircraftKind])];
      understood.push("light aircraft");
      mark(i, i + 1);
      i += 1;
      continue;
    }
    if (t === "ga" || t === "cessna") {
      c.kinds = [...new Set([...(c.kinds ?? []), "light" as AircraftKind])];
      understood.push("light aircraft");
      mark(i);
      continue;
    }
    if (t === "airliner" || t === "airliners") {
      c.kinds = [
        ...new Set([...(c.kinds ?? []), "narrowbody" as AircraftKind, "widebody" as AircraftKind]),
      ];
      understood.push("airliners");
      mark(i);
      continue;
    }

    // Altitude.
    if (t === "below" || t === "under" || t === "lower") {
      const a = altitudeAt(next === "than" ? i + 2 : i + 1);
      if (a != null) {
        c.altMaxFt = a;
        understood.push("below " + a.toLocaleString("en-US") + " ft");
        const skip = next === "than" ? 2 : 1;
        for (let k = 0; k <= skip; k++) mark(i + k);
        i += skip;
        continue;
      }
    }
    if (t === "above" || t === "over" || t === "higher") {
      const a = altitudeAt(next === "than" ? i + 2 : i + 1);
      if (a != null) {
        c.altMinFt = a;
        understood.push("above " + a.toLocaleString("en-US") + " ft");
        const skip = next === "than" ? 2 : 1;
        for (let k = 0; k <= skip; k++) mark(i + k);
        i += skip;
        continue;
      }
    }
    if (t === "between") {
      const lo = altitudeAt(i + 1);
      // "between 5,000 ft and 10,000 ft": the first number may have its own unit.
      const joinAt = FEET.has(next2 ?? "") ? i + 3 : i + 2;
      const join = tokens[joinAt];
      const hi = join === "and" || join === "to" ? altitudeAt(joinAt + 1) : null;
      if (lo != null && hi != null) {
        c.altMinFt = Math.min(lo, hi);
        c.altMaxFt = Math.max(lo, hi);
        understood.push(
          "between " +
            c.altMinFt.toLocaleString("en-US") +
            " and " +
            c.altMaxFt.toLocaleString("en-US") +
            " ft",
        );
        for (let k = i; k <= joinAt + 1; k++) mark(k);
        i = joinAt + 1;
        continue;
      }
    }

    // Callsign.
    if ((t === "callsign" || t === "flight") && next !== undefined) {
      let j = i + 1;
      // "callsign starting with UAL": skip the filler words.
      while (
        j < tokens.length &&
        ["starting", "starts", "begins", "beginning", "with", "number", "prefix", "is"].includes(
          tokens[j] ?? "",
        )
      )
        j++;
      const word = tokens[j] ?? "";
      const v = word.toUpperCase();
      // "flight" is also an ordinary noun ("any flight landing at JFK", "a flight 5 miles away"), so after it only
      // an airline code (up to three letters) or letters with a number count. "callsign" takes any other word.
      const looksRight =
        t === "callsign" ||
        (parseAltitudeFt(word) === null && (word.length <= 3 || /\d/.test(word)));
      if (
        v.length >= 1 &&
        v.length <= 8 &&
        isAlnum(v) &&
        looksRight &&
        !isRuleWord(word) &&
        free(c.callsignPrefix, v)
      ) {
        c.callsignPrefix = v;
        understood.push("flight " + v + "…");
        for (let k = i; k <= j; k++) mark(k);
        i = j;
        continue;
      }
    }

    // Squawk and emergencies.
    if (
      (t === "squawk" || t === "squawking") &&
      next !== undefined &&
      isSquawk(next) &&
      free(c.squawk, next)
    ) {
      c.squawk = next;
      understood.push("squawk " + next);
      mark(i, i + 1);
      i += 1;
      continue;
    }
    if ((t === "emergency" || t === "mayday") && free(c.squawk, "7700")) {
      c.squawk = "7700";
      understood.push("emergency squawk 7700");
      mark(i);
      continue;
    }
    if ((t === "hijack" || t === "hijacking") && free(c.squawk, "7500")) {
      c.squawk = "7500";
      understood.push("hijack squawk 7500");
      mark(i);
      continue;
    }

    // In the air or on the ground.
    if ((t === "airborne" || t === "flying") && free(c.airborne, true)) {
      c.airborne = true;
      understood.push("in the air");
      mark(i);
      continue;
    }
    if ((t === "taxiing" || t === "parked") && free(c.airborne, false)) {
      c.airborne = false;
      understood.push("on the ground");
      mark(i);
      continue;
    }
    if (t === "on" && next === "the" && next2 === "ground" && free(c.airborne, false)) {
      c.airborne = false;
      understood.push("on the ground");
      mark(i, i + 1, i + 2);
      i += 2;
      continue;
    }
    if (t === "in" && next === "the" && next2 === "air" && free(c.airborne, true)) {
      c.airborne = true;
      understood.push("in the air");
      mark(i, i + 1, i + 2);
      i += 2;
      continue;
    }

    // About to pass over a place: "passing over JFK", "overhead heathrow".
    if (t === "overhead" || (t === "passing" && (next === "over" || next === "overhead"))) {
      const from = t === "overhead" ? i + 1 : i + 2;
      const words: string[] = [];
      let k = from;
      while (k < tokens.length && !isConditionStart(tokens[k] ?? "")) {
        words.push(tokens[k] ?? "");
        k += 1;
      }
      const place = words.length > 0 ? resolve(words.join(" ")) : null;
      if (place) {
        Object.assign(c, overheadConditions(place, DEFAULT_APPROACH));
        understood.push("about to pass over " + place.label);
      } else {
        errors.push(
          words.length > 0
            ? 'I could not find the place "' +
                words.join(" ") +
                '". Try an airport code such as JFK.'
            : "Say which place, for example passing over JFK, or use Planes over my home below.",
        );
      }
      for (let m = i; m < k; m++) mark(m);
      i = k - 1;
      continue;
    }

    // Area: "within 40 nm of JFK", "within 40 miles of new york", "near JFK".
    if ((t === "within" || t === "near" || t === "around" || t === "over") && !c.area) {
      let j = i + 1;
      let radius: number | null = null;
      if (t === "within") {
        const n = numberToken(tokens[j]);
        if (n != null) {
          radius = n;
          j += 1;
          const unit = tokens[j];
          if (unit === "mi" || unit === "mile" || unit === "miles") {
            radius = n * NM_PER_MILE;
            j += 1;
          } else if (unit === "km") {
            radius = n * NM_PER_KM;
            j += 1;
          } else if (unit === "nm" || unit === "nmi") {
            j += 1;
          }
        }
      }
      if (t === "over" && !isPlaceStart(tokens, i + 1, resolve)) continue;
      if (tokens[j] === "of") j += 1;
      // The place is the rest of the words up to a stop word that starts another condition.
      const words: string[] = [];
      let k = j;
      while (k < tokens.length && !isConditionStart(tokens[k] ?? "")) {
        words.push(tokens[k] ?? "");
        k += 1;
      }
      if (words.length === 0) continue;
      const place = resolve(words.join(" "));
      if (!place) {
        errors.push(
          'I could not find the place "' + words.join(" ") + '". Try an airport code such as JFK.',
        );
        for (let m = i; m < k; m++) mark(m);
        i = k - 1;
        continue;
      }
      const r = radius ?? DEFAULT_AREA_NM;
      if (!(r >= 1 && r <= MAX_AREA_NM)) {
        errors.push("The radius must be between 1 and " + MAX_AREA_NM + " nm.");
      } else {
        c.area = {
          lat: place.lat,
          lon: place.lon,
          radiusNm: Math.round(r * 10) / 10,
          label: place.label,
        };
        understood.push(
          "within " +
            c.area.radiusNm +
            " nm of " +
            place.label +
            (radius == null ? " (default radius)" : ""),
        );
      }
      for (let m = i; m < k; m++) mark(m);
      i = k - 1;
      continue;
    }
  }

  // Numbers are listed too: a number nobody used is a condition the visitor thinks they set.
  const ignored = tokens.filter((t, i) => !used[i] && !STOP.has(t));
  if (!hasConditions(c) && errors.length === 0) {
    errors.push(
      'I did not find anything to look for. Try something like "military aircraft within 50 nm of JFK".',
    );
  }
  const lo = c.altMinFt;
  const hi = c.altMaxFt;
  // cleanConditions drops a higher altitude when the rule is saved, which would leave a wider rule than was asked for.
  if (Math.max(lo ?? 0, hi ?? 0) > MAX_ALTITUDE_FT)
    errors.push("The altitude must be at most " + MAX_ALTITUDE_FT.toLocaleString("en-US") + " ft.");
  if (lo !== undefined && hi !== undefined && lo > hi)
    errors.push("The lowest altitude is above the highest.");
  return {
    conditions: c,
    name: hasConditions(c) ? describeConditions(c) : "",
    understood,
    ignored,
    errors,
    ok: errors.length === 0 && hasConditions(c),
  };
}

function isAlnum(s: string): boolean {
  for (const ch of s) {
    const ok = (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");
    if (!ok) return false;
  }
  return s.length > 0;
}

function isSquawk(s: string): boolean {
  if (s.length !== 4) return false;
  for (const ch of s) if (ch < "0" || ch > "7") return false;
  return true;
}

const CONDITION_STARTS = new Set([
  "below",
  "under",
  "above",
  "over",
  "between",
  "callsign",
  "squawk",
  "squawking",
  "military",
  "heavy",
  "heavies",
  "airborne",
  "taxiing",
  "and",
  "that",
  "which",
  "when",
  "with",
]);

function isConditionStart(t: string): boolean {
  return CONDITION_STARTS.has(t) || KIND_WORDS[t] !== undefined;
}

/** Words with their own meaning in a rule, and small words, that can follow "flight" but are never a callsign. */
const NOT_A_CALLSIGN = new Set([
  "lower",
  "higher",
  "low",
  "high",
  "mil",
  "government",
  "gov",
  "business",
  "private",
  "light",
  "small",
  "general",
  "cessna",
  "airliner",
  "airliners",
  "emergency",
  "mayday",
  "hijack",
  "hijacking",
  "flying",
  "parked",
  "contains",
  "like",
  "by",
  "off",
  "out",
  "via",
  "not",
  "no",
  "it",
  "has",
]);

function isRuleWord(t: string): boolean {
  return STOP.has(t) || isConditionStart(t) || NOT_A_CALLSIGN.has(t);
}

function isPlaceStart(tokens: string[], i: number, resolve: PlaceResolver): boolean {
  const w: string[] = [];
  for (let k = i; k < tokens.length && !isConditionStart(tokens[k] ?? ""); k++)
    w.push(tokens[k] ?? "");
  return w.length > 0 && resolve(w.join(" ")) !== null;
}

import { useMemo, useState } from "react";
import { Home, Loader2, MapPin, Trash2, Wand2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { toRuleAircraft } from "@/hooks/use-alert-rules";
import type { PushAlertsApi } from "@/hooks/use-push-alerts";
import type { Aircraft } from "@/lib/aircraft";
import type { AircraftKind } from "@/lib/aircraft-kind";
import { KIND_LABELS } from "@/lib/aircraft-kind";
import { parseRuleText, type PlaceResolver } from "@/lib/alert-rule-parser";
import type { RuleDraft } from "@/lib/alert-rule-draft";
import {
  countMatches,
  DEFAULT_APPROACH,
  describeConditions,
  hasConditions,
  isPushEligible,
  MAX_ALERT_RULES,
  overheadConditions,
  PUSH_MAX_AREA_NM,
  type AlertRule,
  type RuleConditions,
} from "@/lib/alert-rules";
import { locate } from "@/lib/geolocate";
import { returnFocus } from "@/lib/return-focus";

/* Alert rules (Phase 10b to 10e): a plain-English box, hand-set conditions, an area drawn on the map, and the list. */

const BIZ_KINDS: AircraftKind[] = ["widebody", "narrowbody", "bizjet", "light", "helicopter"];

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rules: readonly AlertRule[];
  aircraft: readonly Aircraft[];
  draft: RuleDraft;
  onDraft: (d: RuleDraft) => void;
  resolvePlace: PlaceResolver;
  onSave: () => void;
  onRemove: (id: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onDrawArea: () => void;
  alertsOn: boolean;
  parseNote: string[] | null;
  onParseNote: (notes: string[] | null) => void;
  push: PushAlertsApi;
  /** The middle of the map, or null before the map exists: a place for an overhead rule without sharing a location. */
  mapCentre: { lat: number; lon: number } | null;
}

const PUSH_NOTES: Record<PushAlertsApi["status"], string> = {
  loading: "Checking…",
  unsupported: "This browser cannot show notifications while the site is closed.",
  unavailable: "Not available on this site yet.",
  "signed-out": "Sign in (Settings, Account) to get alerts while SkyDeck is closed.",
  off: "Off for this browser.",
  on: "On for this browser. Rules with an area are checked every few minutes.",
  working: "Working…",
  denied: "Notifications are blocked for this site in the browser's settings.",
};

function PushSection({ push }: { push: PushAlertsApi }) {
  const canToggle = push.status === "on" || push.status === "off";
  return (
    <section
      className="space-y-1 rounded-md border border-border/60 p-2"
      aria-label="Alerts while SkyDeck is closed"
    >
      <div className="flex items-center gap-2">
        <Label htmlFor="push-switch" className="flex-1">
          Also alert me when SkyDeck is closed
        </Label>
        <Switch
          id="push-switch"
          checked={push.status === "on"}
          disabled={!canToggle}
          onCheckedChange={(v) => void (v ? push.enable() : push.disable())}
        />
      </div>
      <p className="text-xs text-muted-foreground" aria-live="polite">
        {PUSH_NOTES[push.status]} Only rules with an area up to {PUSH_MAX_AREA_NM} nm are checked
        while the page is closed; your rules are then saved to your account. Alerts for a quiet area
        can come up to an hour late, because free flight data is limited.
      </p>
      {push.error && (
        <p role="alert" className="text-xs text-warning">
          {push.error}
        </p>
      )}
    </section>
  );
}

/** How close "overhead" is. At cruise height 2 nm away is still high in the sky. */
const OVERHEAD_NM = [1, 2, 5];

/** Fills the draft with a "planes about to pass over this place" rule (Phase 24r). */
function OverheadSection({
  mapCentre,
  onConditions,
}: {
  mapCentre: Props["mapCentre"];
  onConditions: (c: RuleConditions) => void;
}) {
  const [withinNm, setWithinNm] = useState(DEFAULT_APPROACH.withinNm);
  const [heavyOnly, setHeavyOnly] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fill = (place: { lat: number; lon: number }, label: string) => {
    setError(null);
    // Three decimals is about 100 m: close enough for this, and no more exact than it needs to be.
    const round = (v: number) => Math.round(v * 1000) / 1000;
    const c = overheadConditions(
      { lat: round(place.lat), lon: round(place.lon), label },
      { ...DEFAULT_APPROACH, withinNm },
    );
    onConditions(heavyOnly ? { ...c, kinds: ["widebody"] } : c);
  };
  const fillMyLocation = async () => {
    setLocating(true);
    try {
      fill(await locate(), "my home");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not get your location.");
    } finally {
      setLocating(false);
    }
  };

  return (
    <section
      className="space-y-2 rounded-md border border-border/60 p-3"
      aria-label="Planes over my home"
    >
      <h3 className="hud-label">Planes over my home</h3>
      <p className="text-xs text-muted-foreground">
        A message a few minutes before an aircraft passes over, worked out from its present track
        and speed. It is an estimate: an aircraft that turns can miss you.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <div className="flex items-center gap-2">
          <span aria-hidden>Within</span>
          <ToggleGroup
            type="single"
            variant="outline"
            value={String(withinNm)}
            onValueChange={(v) => v && setWithinNm(Number(v))}
            aria-label="How close they pass"
            className="gap-1"
          >
            {OVERHEAD_NM.map((n) => (
              <ToggleGroupItem key={n} value={String(n)} className="h-9 px-3">
                {n} nm
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <label className="flex min-h-6 items-center gap-2">
          <Checkbox checked={heavyOnly} onCheckedChange={(v) => setHeavyOnly(v === true)} />
          Heavy jets only
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={locating}
          onClick={() => void fillMyLocation()}
        >
          {locating ? <Loader2 className="animate-spin" /> : <Home />} Use my location
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!mapCentre}
          onClick={() => mapCentre && fill(mapCentre, "this place")}
        >
          <MapPin /> Use the middle of the map
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-warning">
          {error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        This fills in the conditions below; press Create rule to keep it. The place, rounded to
        about 100 m, is kept with the rule in this browser, and in your account only if alerts while
        SkyDeck is closed are on.
      </p>
    </section>
  );
}

function numberOrUndefined(v: string): number | undefined {
  const t = v.trim();
  if (t === "") return undefined;
  const n = Number(t.split(",").join(""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

export function AlertRulesDialog(p: Props) {
  const c = p.draft.conditions;
  const set = (patch: Partial<RuleConditions>) => {
    const next: RuleConditions = { ...c, ...patch };
    // Passing overhead only means something with a place.
    if (!next.area) delete next.approach;
    // Remove keys that were cleared.
    for (const k of Object.keys(next) as (keyof RuleConditions)[]) {
      if (next[k] === undefined || (Array.isArray(next[k]) && (next[k] as unknown[]).length === 0))
        delete next[k];
    }
    p.onDraft({ ...p.draft, conditions: next });
  };
  const rows = useMemo(() => p.aircraft.map(toRuleAircraft), [p.aircraft]);
  const lo = c.altMinFt;
  const hi = c.altMaxFt;
  const rangeBad = lo !== undefined && hi !== undefined && lo > hi;
  const canSave = hasConditions(c) && !rangeBad && p.rules.length < MAX_ALERT_RULES;

  const understand = () => {
    const parsed = parseRuleText(p.draft.text, p.resolvePlace);
    p.onParseNote(
      parsed.errors.length > 0
        ? parsed.errors
        : [
            "Understood: " + parsed.understood.join("; ") + ".",
            ...(parsed.ignored.length
              ? ["Not understood (ignored): " + parsed.ignored.join(", ") + "."]
              : []),
          ],
    );
    if (parsed.ok) p.onDraft({ ...p.draft, conditions: parsed.conditions, name: parsed.name });
  };

  return (
    <Dialog open={p.open} onOpenChange={p.onOpenChange}>
      <DialogContent {...returnFocus} className="max-h-[88dvh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Alert rules</DialogTitle>
          <DialogDescription>
            Get a message when an aircraft starts matching a rule. They are checked while this page
            is open, and only for aircraft the map has loaded.
          </DialogDescription>
        </DialogHeader>

        <PushSection push={p.push} />

        <section className="space-y-2" aria-label="Describe a rule">
          <Label htmlFor="rule-text">Describe it in plain English</Label>
          <div className="flex gap-2">
            <Input
              id="rule-text"
              value={p.draft.text}
              placeholder="heavy jet below 5,000 ft within 40 nm of JFK"
              onChange={(e) => p.onDraft({ ...p.draft, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter") understand();
              }}
            />
            <Button variant="outline" onClick={understand} disabled={p.draft.text.trim() === ""}>
              <Wand2 /> Understand
            </Button>
          </div>
          {p.parseNote && (
            <ul className="space-y-0.5 text-xs text-muted-foreground" aria-live="polite">
              {p.parseNote.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </section>

        <OverheadSection
          mapCentre={p.mapCentre}
          onConditions={(conditions) => {
            p.onParseNote(null);
            p.onDraft({ ...p.draft, name: "", conditions });
          }}
        />

        <section
          className="space-y-3 rounded-md border border-border/60 p-3"
          aria-label="Rule conditions"
        >
          <h3 className="hud-label">Conditions (all must match)</h3>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {BIZ_KINDS.map((k) => (
              <label key={k} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={c.kinds?.includes(k) ?? false}
                  onCheckedChange={(v) => {
                    const cur = c.kinds ?? [];
                    set({ kinds: v === true ? [...cur, k] : cur.filter((x) => x !== k) });
                  }}
                />
                {KIND_LABELS[k]}
              </label>
            ))}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={c.airborne === true}
                onCheckedChange={(v) => set({ airborne: v === true ? true : undefined })}
              />
              Only in the air
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={c.military === true}
                onCheckedChange={(v) => set({ military: v === true ? true : undefined })}
              />
              Military
            </label>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="rule-cs" className="text-xs">
                Flight starts with
              </Label>
              <Input
                id="rule-cs"
                value={c.callsignPrefix ?? ""}
                maxLength={8}
                onChange={(e) =>
                  set({ callsignPrefix: e.target.value.toUpperCase().trim() || undefined })
                }
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rule-min" className="text-xs">
                Above (ft)
              </Label>
              <Input
                id="rule-min"
                inputMode="numeric"
                value={c.altMinFt ?? ""}
                onChange={(e) => set({ altMinFt: numberOrUndefined(e.target.value) })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="rule-max" className="text-xs">
                Below (ft)
              </Label>
              <Input
                id="rule-max"
                inputMode="numeric"
                value={c.altMaxFt ?? ""}
                onChange={(e) => set({ altMaxFt: numberOrUndefined(e.target.value) })}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Aircraft on the ground count as 0 ft, so "below" rules include them unless you tick
            "Only in the air". Categories come from the aircraft's own data and can be wrong.
          </p>
          {rangeBad && (
            <p role="alert" className="text-xs text-destructive-text">
              The lowest altitude is above the highest.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <MapPin className="size-4 text-muted-foreground" aria-hidden />
            {c.area ? (
              <>
                <span>
                  {c.approach
                    ? `About to pass within ${c.approach.withinNm} nm of ${c.area.label} (next ${c.approach.minutes} min)`
                    : `Within ${c.area.radiusNm} nm of ${c.area.label}`}
                </span>
                <Button variant="ghost" size="sm" onClick={() => set({ area: undefined })}>
                  Remove area
                </Button>
              </>
            ) : (
              <span className="text-muted-foreground">Anywhere the map is loaded</span>
            )}
            <Button variant="outline" size="sm" onClick={p.onDrawArea}>
              Draw an area on the map
            </Button>
          </div>
          <div className="flex items-end gap-2">
            <div className="flex-1 space-y-1">
              <Label htmlFor="rule-name" className="text-xs">
                Name (optional)
              </Label>
              <Input
                id="rule-name"
                value={p.draft.name}
                maxLength={50}
                placeholder={hasConditions(c) ? describeConditions(c) : ""}
                onChange={(e) => p.onDraft({ ...p.draft, name: e.target.value })}
              />
            </div>
            <Button onClick={p.onSave} disabled={!canSave}>
              Create rule
            </Button>
          </div>
          {hasConditions(c) && (
            <p className="text-xs text-muted-foreground">
              {countMatches(c, rows)} aircraft match this right now.
            </p>
          )}
        </section>

        <section className="space-y-2" aria-label="Your rules">
          <h3 className="hud-label">
            Your rules ({p.rules.length} of {MAX_ALERT_RULES})
          </h3>
          {!p.alertsOn && (
            <p className="text-xs text-warning">Alerts are switched off in the Watchlist dialog.</p>
          )}
          {p.rules.length === 0 ? (
            <p className="text-sm text-muted-foreground">No rules yet.</p>
          ) : (
            <ul className="space-y-1">
              {p.rules.map((r) => (
                <li
                  key={r.id}
                  className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="data-value truncate text-sm">{r.name}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {describeConditions(r.conditions)} · {countMatches(r.conditions, rows)}{" "}
                      matching now
                      {p.push.status === "on" &&
                        (isPushEligible(r.conditions)
                          ? " · also when closed"
                          : " · only while open")}
                    </div>
                  </div>
                  <Switch
                    checked={r.enabled}
                    aria-label={(r.enabled ? "Switch off " : "Switch on ") + r.name}
                    onCheckedChange={(v) => p.onToggle(r.id, v)}
                  />
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-9"
                    aria-label={"Delete rule " + r.name}
                    onClick={() => p.onRemove(r.id)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </DialogContent>
    </Dialog>
  );
}

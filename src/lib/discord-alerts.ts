/*
 * Alerts to the visitor's own Discord channel (Phase 24u). Off until the visitor pastes a webhook address in Settings.
 * That address works like a password for the channel, so it stays in this browser: messages go straight from the page
 * to Discord, never through our server, and the address is not logged, exported or put in a link. Pure functions,
 * a small queue, and a storage layer that never throws.
 */

import { APP_NAME } from "@/config/brand";

export const DISCORD_KEY = "skydeck:discord";
/** Every accepted address is rewritten to this origin; csp.ts allows it. */
export const DISCORD_ORIGIN = "https://discord.com";

export interface DiscordPrefs {
  on: boolean;
  /** The webhook address, or null when none is set up. */
  url: string | null;
}

export const NO_DISCORD: DiscordPrefs = { on: false, url: null };

const HOSTS = new Set([
  "discord.com",
  "ptb.discord.com",
  "canary.discord.com",
  "discordapp.com",
  "ptb.discordapp.com",
  "canary.discordapp.com",
]);

/** A pasted Discord webhook address in its plain form, or null for anything else. */
export function parseWebhook(text: string): string | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.search || u.hash)
    return null;
  if (!HOSTS.has(u.hostname)) return null;
  const m = /^\/api\/(?:v\d{1,2}\/)?webhooks\/(\d{15,22})\/([\w-]{40,120})\/?$/.exec(u.pathname);
  return m ? `${DISCORD_ORIGIN}/api/webhooks/${m[1]}/${m[2]}` : null;
}

/** The last digits of the webhook's id, to tell two apart. The id is not secret; the part after it is. */
export function webhookHint(url: string): string {
  return /webhooks\/\d*(\d{4})\//.exec(url)?.[1] ?? "";
}

export function sanitizeDiscord(raw: unknown): DiscordPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...NO_DISCORD };
  const r = raw as Record<string, unknown>;
  const url = typeof r["url"] === "string" ? parseWebhook(r["url"]) : null;
  return { on: url !== null && r["on"] === true, url };
}

export function loadDiscord(): DiscordPrefs {
  try {
    return sanitizeDiscord(JSON.parse(localStorage.getItem(DISCORD_KEY) ?? "null"));
  } catch {
    return { ...NO_DISCORD };
  }
}

export function storeDiscord(p: DiscordPrefs): void {
  try {
    if (p.url) localStorage.setItem(DISCORD_KEY, JSON.stringify(p));
    else localStorage.removeItem(DISCORD_KEY);
  } catch {
    /* storage blocked or full: the choice lasts until the page closes */
  }
}

/** One alert, as the page shows it. */
export interface PageAlert {
  title: string;
  detail: string;
  /** The aircraft, or "" when the alert is about several. */
  hex: string;
}

export interface DiscordMessage {
  username: string;
  content: string;
  allowed_mentions: { parse: never[] };
  flags: number;
}

/** Discord shows no preview card for the links. */
const SUPPRESS_EMBEDS = 4;
/** With the lengths below, a full message of nothing but escaped characters stays under Discord's 2000 characters. */
export const ALERTS_PER_MESSAGE = 5;

/** Callsigns come from the aircraft and rule names from the visitor: shown as they are, never as formatting. */
const plain = (s: string, max: number) =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .replace(/[\\*_~`|>#[\]()<@:-]/g, "\\$&");

const message = (content: string): DiscordMessage => ({
  username: APP_NAME,
  content,
  allowed_mentions: { parse: [] },
  flags: SUPPRESS_EMBEDS,
});

/** `skipped` counts alerts that did not fit in the queue. `origin` is this site's address, for the links. */
export function alertMessage(
  alerts: readonly PageAlert[],
  skipped: number,
  origin: string,
): DiscordMessage {
  const lines = alerts.map((a) => {
    const link = /^[0-9a-f]{6}$/i.test(a.hex)
      ? ` [Open](<${origin}/aircraft/${a.hex.toLowerCase()}>)`
      : "";
    const detail = plain(a.detail, 90);
    return `**${plain(a.title, 60)}**${detail ? " " + detail : ""}${link}`;
  });
  if (skipped > 0) lines.push(`and ${skipped} more`);
  return message(lines.join("\n"));
}

export const testMessage = (): DiscordMessage =>
  message(`${APP_NAME} is connected. Your alerts will appear here while the map is open.`);

/** `gone`: the webhook was deleted, so it must not be used again. `retry`: Discord asked to wait this long. */
export type SendResult = "sent" | "gone" | "failed" | { retryMs: number };

/** Sends one message from this browser. Never throws, and no result carries the address. */
export async function sendToDiscord(
  url: string,
  body: DiscordMessage,
  fetchImpl: typeof fetch = fetch,
): Promise<SendResult> {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return "sent";
    if (res.status === 401 || res.status === 404) return "gone";
    if (res.status === 429) {
      const wait = ((await res.json().catch(() => null)) as { retry_after?: unknown } | null)
        ?.retry_after;
      return { retryMs: typeof wait === "number" && wait > 0 ? Math.ceil(wait * 1000) : 5000 };
    }
  } catch {
    /* offline, blocked or timed out */
  }
  return "failed";
}

/** Alerts of one map update arrive together; this long lets them share a message, and spaces the messages. */
export const GATHER_MS = 2000;
export const MAX_WAITING = 25;
const MAX_WAITS = 3;
const MAX_RETRY_MS = 5 * 60_000;

/** Collects alerts and sends them a few at a time, one message after another. */
export function createDiscordQueue(opts: {
  send: (alerts: readonly PageAlert[], skipped: number) => Promise<SendResult>;
  onGone: () => void;
  onFailed: () => void;
}) {
  let waiting: PageAlert[] = [];
  let skipped = 0;
  let waits = 0;
  let busy = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const plan = (ms: number) => {
    timer ??= setTimeout(() => void flush(), ms);
  };
  const flush = async () => {
    timer = undefined;
    busy = true;
    const batch = waiting.splice(0, ALERTS_PER_MESSAGE);
    // Said once, in the last message.
    const more = waiting.length === 0 ? skipped : 0;
    const result = await opts.send(batch, more);
    busy = false;
    if (stopped) return;
    if (result === "gone") {
      waiting = [];
      skipped = 0;
      return opts.onGone();
    }
    if (typeof result === "object" && waits < MAX_WAITS) {
      waits += 1;
      waiting.unshift(...batch);
      return plan(Math.min(Math.max(result.retryMs, GATHER_MS), MAX_RETRY_MS));
    }
    waits = 0;
    skipped -= more;
    if (result !== "sent") opts.onFailed();
    if (waiting.length > 0) plan(GATHER_MS);
  };

  return {
    push(alert: PageAlert) {
      if (stopped) return;
      if (waiting.length >= MAX_WAITING) skipped += 1;
      else waiting.push(alert);
      if (!busy) plan(GATHER_MS);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

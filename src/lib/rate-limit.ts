/*
 * Per-visitor rate limiting (Phase 18e). Every write endpoint asks `allow(visitorKey)` before doing work.
 * The counters live in memory of one server instance, like the provider pacing: a shared limit across
 * instances needs the shared store of Phase 18f / 19h. This is the first line of defence, not the last.
 * Pure and clock-injected so it can be tested.
 */

export interface LimitResult {
  ok: boolean;
  /** When not ok: how long until the visitor may try again, ms. */
  retryAfterMs: number;
}

export interface KeyedLimiterOptions {
  /** Requests allowed per window per visitor. */
  max: number;
  windowMs: number;
  /** Most visitors remembered at once; the one idle longest is forgotten first, so memory stays bounded. */
  maxKeys?: number;
}

export function createKeyedLimiter(opts: KeyedLimiterOptions) {
  const maxKeys = opts.maxKeys ?? 5000;
  // Kept in the order of each visitor's last allowed request, so expired entries are always at the front.
  const hits = new Map<string, number[]>();

  return {
    allow(key: string, now: number): LimitResult {
      if (hits.size >= maxKeys && !hits.has(key)) {
        // Make room by forgetting the front entry: an expired one if there is any, else the one idle longest. No
        // scan, so a flood of new addresses stays cheap.
        const first = hits.keys().next().value;
        if (first !== undefined) hits.delete(first);
      }
      const recent = (hits.get(key) ?? []).filter((t) => now - t < opts.windowMs);
      if (recent.length >= opts.max) {
        hits.set(key, recent);
        const oldest = recent[0] ?? now;
        return { ok: false, retryAfterMs: Math.max(0, opts.windowMs - (now - oldest)) };
      }
      recent.push(now);
      // Re-added at the end, which keeps the map in order.
      hits.delete(key);
      hits.set(key, recent);
      return { ok: true, retryAfterMs: 0 };
    },
    size(): number {
      return hits.size;
    },
    reset() {
      hits.clear();
    },
  };
}

/**
 * One key per visitor from an address, or null when the text is not an address. An IPv6 connection gets a whole /64
 * and can use any address in it, so only those first four groups count.
 */
function addressKey(raw: string | undefined | null): string | null {
  // A proxy may add a port ("1.2.3.4:80", "[2001:db8::1]:80"); a zone id ("%eth0") says nothing about the visitor.
  const s = (raw ?? "")
    .trim()
    .replace(/^\[(.*)\](:\d+)?$/, "$1")
    .replace(/%.*$/, "");
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(s)?.[1];
  if (v4) return v4.split(".").every((n) => Number(n) <= 255) ? v4 : null;
  if (!/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(s)) return null;
  let host: string;
  try {
    // The URL parser checks the address and writes it one way: lower case, no leading zeros, IPv4 tail as hex.
    host = new URL("http://[" + s + "]/").hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head = "", tail] = host.split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const groups = [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end];
  // IPv4-mapped (::ffff:1.2.3.4) is an IPv4 visitor.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups
      .slice(6)
      .map((g) => parseInt(g, 16))
      .map((n) => (n >> 8) + "." + (n & 255))
      .join(".");
  }
  return groups.slice(0, 4).join(":") + "::/64";
}

type HeaderGetter = (name: string) => string | undefined | null;

/**
 * A key for "this visitor" from request headers: the connecting address given by the hosting platform
 * (Cloudflare sets cf-connecting-ip), else the first address of x-forwarded-for. The address is used only as an
 * in-memory counter key: it is never logged or stored. Visitors we cannot tell apart, and those with a header that is
 * not an address, share the key "unknown".
 */
export function visitorKey(get: HeaderGetter): string {
  return (
    addressKey(get("cf-connecting-ip")) ??
    addressKey(get("x-forwarded-for")?.split(",")[0]) ??
    addressKey(get("x-real-ip")) ??
    "unknown"
  );
}

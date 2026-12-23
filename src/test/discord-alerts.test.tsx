import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { useAlertRules } from "@/hooks/use-alert-rules";
import { useDiscordAlerts } from "@/hooks/use-discord-alerts";
import { useWatchAlerts } from "@/hooks/use-watch-alerts";
import type { Aircraft } from "@/lib/aircraft";
import { storeRules } from "@/lib/alert-rules";
import { buildCsp } from "@/lib/csp";
import { buildLocalExport } from "@/lib/data-export";
import {
  alertMessage,
  ALERTS_PER_MESSAGE,
  createDiscordQueue,
  DISCORD_KEY,
  GATHER_MS,
  loadDiscord,
  MAX_WAITING,
  parseWebhook,
  sendToDiscord,
  testMessage,
  webhookHint,
  type PageAlert,
  type SendResult,
} from "@/lib/discord-alerts";
import { clearLocalData } from "@/lib/local-settings";

/* Discord alerts (Phase 24u). Every request goes to a fake fetch; the token is invented. */

const TOKEN = "invented-token_".repeat(5);
const HOOK = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`;
const alert = (n = 1): PageAlert => ({ title: "Rule: BAW" + n, detail: "B77W", hex: "a1b2c3" });

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the webhook address", () => {
  it("accepts the forms Discord hands out and always uses discord.com", () => {
    expect(parseWebhook(`  ${HOOK} `)).toBe(HOOK);
    for (const host of ["discordapp.com", "ptb.discord.com", "canary.discord.com"])
      expect(parseWebhook(HOOK.replace("discord.com", host))).toBe(HOOK);
    expect(parseWebhook(HOOK.replace("/api/", "/api/v10/"))).toBe(HOOK);
    expect(webhookHint(HOOK)).toBe("5678");
  });

  it.each([
    "",
    "not an address",
    HOOK.replace("https", "http"),
    HOOK.replace("discord.com", "discord.com.evil.test"),
    HOOK.replace("discord.com", "evil.test"),
    HOOK.replace("discord.com", "user:pw@discord.com"),
    HOOK.replace("discord.com", "discord.com:8443"),
    HOOK.replace("discord.com/", "evil.test/discord.com/"),
    HOOK + "/../../../users/@me",
    HOOK + "?thread_id=1",
    HOOK + "#x",
    "https://discord.com/api/webhooks/123456789012345678/short",
    "https://discord.com/channels/1/2",
  ])("refuses %s", (text) => {
    expect(parseWebhook(text)).toBeNull();
  });

  it("is on the content policy's list, so a violation report never carries it to our log", () => {
    const connect = buildCsp()
      .split("; ")
      .find((d) => d.startsWith("connect-src"));
    expect(connect!.split(" ")).toContain(new URL(HOOK).origin);
  });

  it("is ignored when the stored value was tampered with, deleted with the saved data and never exported", () => {
    localStorage.setItem(DISCORD_KEY, JSON.stringify({ on: true, url: "https://evil.test/x" }));
    expect(loadDiscord()).toEqual({ on: false, url: null });
    localStorage.setItem(DISCORD_KEY, "{broken");
    expect(loadDiscord()).toEqual({ on: false, url: null });
    localStorage.setItem(DISCORD_KEY, JSON.stringify({ on: true, url: HOOK }));
    expect(loadDiscord()).toEqual({ on: true, url: HOOK });
    expect(JSON.stringify(buildLocalExport(localStorage, new Date()))).not.toContain(TOKEN);
    clearLocalData();
    expect(localStorage.getItem(DISCORD_KEY)).toBeNull();
  });
});

describe("the message", () => {
  it("links each aircraft's page and pings nobody", () => {
    const m = alertMessage([alert()], 0, "https://sky.test");
    expect(m.content).toBe("**Rule\\: BAW1** B77W [Open](<https://sky.test/aircraft/a1b2c3>)");
    expect(m.allowed_mentions).toEqual({ parse: [] });
    expect(alertMessage([{ ...alert(), hex: "" }], 3, "https://sky.test").content).toBe(
      "**Rule\\: BAW1** B77W\nand 3 more",
    );
  });

  it("shows formatting and links in a callsign as plain text", () => {
    const { content } = alertMessage(
      [{ title: "**x**\n# [a](https://evil.test)", detail: "@everyone <@1>", hex: "" }],
      0,
      "https://sky.test",
    );
    expect(content).toBe(
      "**\\*\\*x\\*\\* \\# \\[a\\]\\(https\\://evil.test\\)** \\@everyone \\<\\@1\\>",
    );
  });

  it("stays under Discord's 2000 characters at its longest", () => {
    const worst = { title: "*".repeat(300), detail: "_".repeat(300), hex: "a1b2c3" };
    const { content } = alertMessage(
      Array.from({ length: ALERTS_PER_MESSAGE }, () => worst),
      9999,
      "https://a-rather-long-host-name.example.test",
    );
    expect(content.length).toBeLessThanOrEqual(2000);
  });
});

describe("sending", () => {
  const answer = (status: number, body?: unknown) =>
    vi.fn<typeof fetch>(async () => new Response(body ? JSON.stringify(body) : null, { status }));

  it("posts straight to the webhook, without cookies or a referrer", async () => {
    const f = answer(204);
    expect(await sendToDiscord(HOOK, testMessage(), f)).toBe("sent");
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe(HOOK);
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  });

  it("tells a deleted webhook, a rate limit and a failure apart", async () => {
    expect(await sendToDiscord(HOOK, testMessage(), answer(404))).toBe("gone");
    expect(await sendToDiscord(HOOK, testMessage(), answer(401))).toBe("gone");
    expect(await sendToDiscord(HOOK, testMessage(), answer(429, { retry_after: 1.25 }))).toEqual({
      retryMs: 1250,
    });
    expect(await sendToDiscord(HOOK, testMessage(), answer(429))).toEqual({ retryMs: 5000 });
    expect(await sendToDiscord(HOOK, testMessage(), answer(500))).toBe("failed");
    const offline = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await sendToDiscord(HOOK, testMessage(), offline)).toBe("failed");
  });
});

describe("the queue", () => {
  const setup = (...results: SendResult[]) => {
    vi.useFakeTimers();
    const send = vi.fn(
      async (_alerts: readonly PageAlert[], _skipped: number): Promise<SendResult> =>
        results.shift() ?? "sent",
    );
    const onGone = vi.fn();
    const onFailed = vi.fn();
    return { q: createDiscordQueue({ send, onGone, onFailed }), send, onGone, onFailed };
  };

  it("gathers alerts into few messages, one after another", async () => {
    const { q, send } = setup();
    for (let i = 0; i < 7; i++) q.push(alert(i));
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toHaveLength(ALERTS_PER_MESSAGE);
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(send.mock.calls[1]![0]).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("counts what does not fit, and says it once", async () => {
    const { q, send } = setup();
    for (let i = 0; i < MAX_WAITING + 4; i++) q.push(alert(i));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send.mock.calls.map((c) => c[1])).toEqual([0, 0, 0, 0, 4]);
    q.push(alert());
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(send.mock.calls.at(-1)![1]).toBe(0);
  });

  it("waits as long as Discord asks and sends the same alerts again", async () => {
    const { q, send, onFailed } = setup({ retryMs: 30_000 });
    q.push(alert(1));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(send.mock.calls[1]![0]).toEqual([alert(1)]);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it("gives up after a few waits, and after a deleted webhook at once", async () => {
    const wait = { retryMs: 1000 };
    const a = setup(wait, wait, wait, wait);
    a.q.push(alert());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.send).toHaveBeenCalledTimes(4);
    expect(a.onFailed).toHaveBeenCalledTimes(1);
    const b = setup("gone");
    for (let i = 0; i < 9; i++) b.q.push(alert(i));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.send).toHaveBeenCalledTimes(1);
    expect(b.onGone).toHaveBeenCalledTimes(1);
  });

  it("sends nothing after it was stopped", async () => {
    const { q, send } = setup();
    q.push(alert());
    q.stop();
    q.push(alert());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("in the page", () => {
  const stubFetch = (status = 204) => {
    const f = vi.fn<typeof fetch>(async () => new Response(null, { status }));
    vi.stubGlobal("fetch", f);
    return f;
  };

  it("is off until a webhook is set up", async () => {
    vi.useFakeTimers();
    const f = stubFetch();
    const { result } = renderHook(() => useDiscordAlerts());
    expect(result.current.discord).toMatchObject({ on: false, hint: null });
    act(() => result.current.notify(alert()));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(f).not.toHaveBeenCalled();
  });

  it("keeps an address only after Discord took the test, then sends, pauses and forgets it", async () => {
    vi.useFakeTimers();
    const bad = stubFetch(404);
    const { result } = renderHook(() => useDiscordAlerts());
    expect(await result.current.discord.connect("https://evil.test/")).toBe("invalid");
    expect(bad).not.toHaveBeenCalled();
    await act(async () => expect(await result.current.discord.connect(HOOK)).toBe("gone"));
    expect(localStorage.getItem(DISCORD_KEY)).toBeNull();

    const good = stubFetch();
    await act(async () => expect(await result.current.discord.connect(HOOK)).toBe("sent"));
    expect(result.current.discord).toMatchObject({ on: true, hint: "5678" });
    expect(JSON.stringify(result.current.discord)).not.toContain(TOKEN);
    act(() => result.current.notify(alert()));
    await act(() => vi.advanceTimersByTimeAsync(GATHER_MS));
    expect(good).toHaveBeenCalledTimes(2);

    act(() => result.current.discord.setOn(false));
    act(() => result.current.notify(alert()));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(good).toHaveBeenCalledTimes(2);
    act(() => result.current.discord.remove());
    expect(localStorage.getItem(DISCORD_KEY)).toBeNull();
  });

  it("switches itself off when the webhook was deleted in Discord", async () => {
    vi.useFakeTimers();
    localStorage.setItem(DISCORD_KEY, JSON.stringify({ on: true, url: HOOK }));
    stubFetch(404);
    const { result } = renderHook(() => useDiscordAlerts());
    act(() => result.current.notify(alert()));
    await act(() => vi.advanceTimersByTimeAsync(GATHER_MS));
    expect(result.current.discord).toMatchObject({ on: false, hint: null });
    expect(toast.error).toHaveBeenCalledWith("Discord alerts are off", expect.anything());
  });

  const plane = (p: Partial<Aircraft> = {}) =>
    ({
      hex: "abc123",
      callsign: "UAL1",
      lat: 40,
      lon: -73,
      altFt: 9000,
      seenPos: 1,
      ...p,
    }) as Aircraft;

  it("gets the rule alerts the page shows, and none that quiet hours hold back", () => {
    storeRules([
      {
        id: "r1",
        name: "Any UAL",
        enabled: true,
        createdAt: 1,
        conditions: { callsignPrefix: "UAL" },
      },
    ] as never);
    const notify = vi.fn();
    let quiet = true;
    const { rerender } = renderHook(
      ({ aircraft }) =>
        useAlertRules({ aircraft, enabled: true, onShow: () => {}, hold: () => quiet, notify }),
      { initialProps: { aircraft: [] as Aircraft[] } },
    );
    rerender({ aircraft: [] });
    rerender({ aircraft: [plane()] });
    expect(toast).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    quiet = false;
    rerender({ aircraft: [plane(), plane({ hex: "abc124", callsign: "UAL2" })] });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatchObject({ hex: "abc124" });
  });

  it("gets an emergency of a watched aircraft in quiet hours too", () => {
    const notify = vi.fn();
    const watch = [{ kind: "aircraft", key: "abc123", label: "N1", addedAt: 1 }] as never;
    const { rerender } = renderHook(
      ({ aircraft }) =>
        useWatchAlerts({
          aircraft,
          watch,
          enabled: true,
          onShow: () => {},
          hold: () => true,
          notify,
        }),
      { initialProps: { aircraft: [plane({ squawk: "1200" })] } },
    );
    rerender({ aircraft: [plane({ squawk: "7700" })] });
    rerender({ aircraft: [plane({ squawk: "7700" })] });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import type { FeedResponse } from "@/lib/aircraft";
import { feedPushOff, loadFeedShared, openFeedStream, searchShared } from "@/lib/feed-hub.server";

const g = globalThis as { __env__?: unknown };
const answer = (tag: string) => ({ aircraft: [], tag }) as unknown as FeedResponse;

describe("loadFeedShared", () => {
  afterEach(() => {
    delete g.__env__;
  });

  it("loads locally when there is no FEED_HUB binding", async () => {
    const local = vi.fn(async () => answer("local"));
    expect(await loadFeedShared(1, 2, 75, local)).toEqual(answer("local"));
    expect(local).toHaveBeenCalledWith(1, 2, 75);
  });

  it("asks the one shared object and does not load locally", async () => {
    const load = vi.fn(async () => answer("hub"));
    const idFromName = vi.fn((n: string) => "id:" + n);
    const get = vi.fn(() => ({ load }));
    g.__env__ = { FEED_HUB: { idFromName, get } };
    const local = vi.fn(async () => answer("local"));
    expect(await loadFeedShared(1, 2, 75, local)).toEqual(answer("hub"));
    expect(idFromName).toHaveBeenCalledWith("global");
    expect(get).toHaveBeenCalledWith("id:global");
    expect(load).toHaveBeenCalledWith(1, 2, 75);
    expect(local).not.toHaveBeenCalled();
  });

  it("falls back to a local load when the shared object fails", async () => {
    g.__env__ = {
      FEED_HUB: {
        idFromName: () => "id",
        get: () => ({
          load: async () => {
            throw new Error("down");
          },
        }),
      },
    };
    const local = vi.fn(async () => answer("local"));
    expect(await loadFeedShared(1, 2, 75, local)).toEqual(answer("local"));
  });
});

describe("searchShared", () => {
  afterEach(() => {
    delete g.__env__;
  });
  const local = vi.fn(async () => ({ aircraft: [], source: "local" }));

  it("searches locally only when there is no shared object", async () => {
    expect(await searchShared("UAL1", "search", local)).toEqual({ aircraft: [], source: "local" });
    expect(local).toHaveBeenCalledWith("UAL1", "search");
  });

  it("asks the shared object, and never spends the key locally when that fails", async () => {
    local.mockClear();
    const search = vi.fn(async () => ({ aircraft: [], source: "hub" }));
    g.__env__ = { FEED_HUB: { idFromName: () => "id", get: () => ({ search }) } };
    expect(await searchShared("ABC123", "follow", local)).toEqual({ aircraft: [], source: "hub" });
    expect(search).toHaveBeenCalledWith("ABC123", "follow");
    search.mockRejectedValue(new Error("down"));
    expect(await searchShared("ABC123", "follow", local)).toMatchObject({
      busy: true,
      error: "Search unavailable right now",
    });
    expect(local).not.toHaveBeenCalled();
  });
});

describe("openFeedStream", () => {
  const req = (query: string) => new Request(`https://skydeck.test/api/feed-stream?${query}`);

  afterEach(() => {
    delete g.__env__;
  });

  it("answers 400 for a malformed query without touching the hub", async () => {
    const fetchHub = vi.fn();
    g.__env__ = { FEED_HUB: { idFromName: () => "id", get: () => ({ fetch: fetchHub }) } };
    expect((await openFeedStream(req("c=nope"))).status).toBe(400);
    expect((await openFeedStream(req(""))).status).toBe(400);
    expect(fetchHub).not.toHaveBeenCalled();
  });

  it("passes the query to the shared object and returns its stream", async () => {
    const stream = new Response("hi", { headers: { "Content-Type": "text/event-stream" } });
    const fetchHub = vi.fn(async (_r: Request) => stream);
    g.__env__ = { FEED_HUB: { idFromName: () => "id", get: () => ({ fetch: fetchHub }) } };
    const res = await openFeedStream(req("c=40.7,-74,100&p=41.5,-74,100"));
    expect(res).toBe(stream);
    const sent = fetchHub.mock.calls[0]![0];
    expect(new URL(sent.url).pathname).toBe("/stream");
    expect(new URL(sent.url).searchParams.getAll("c")).toEqual(["40.7,-74,100"]);
    expect(new URL(sent.url).searchParams.getAll("p")).toEqual(["41.5,-74,100"]);
  });

  it("sends the object only the checked tiles and the visitor key the route made", async () => {
    const fetchHub = vi.fn(async (_r: Request) => new Response("hi"));
    g.__env__ = { FEED_HUB: { idFromName: () => "id", get: () => ({ fetch: fetchHub }) } };
    await openFeedStream(req("c=40.7,-74,100&o=forged&evil=1"), "203.0.113.9");
    const sent = new URL(fetchHub.mock.calls[0]![0].url);
    expect([...sent.searchParams.keys()].sort()).toEqual(["c", "o"]);
    expect(sent.searchParams.get("o")).toBe("203.0.113.9");
  });

  it("passes a full object's 503 on, so the browser polls", async () => {
    const full = new Response(null, { status: 503 });
    g.__env__ = { FEED_HUB: { idFromName: () => "id", get: () => ({ fetch: async () => full }) } };
    expect((await openFeedStream(req("c=40.7,-74,100"))).status).toBe(503);
  });

  it("falls back to this instance's own stream when there is no shared object or it fails", async () => {
    const none = await openFeedStream(req("c=40.7,-74,100"));
    expect(none.status).toBe(200);
    expect(none.headers.get("Content-Type")).toContain("text/event-stream");
    await none.body!.cancel();
    g.__env__ = {
      FEED_HUB: {
        idFromName: () => "id",
        get: () => ({
          fetch: async () => {
            throw new Error("down");
          },
        }),
      },
    };
    const broken = await openFeedStream(req("c=40.7,-74,100"));
    expect(broken.status).toBe(200);
    await broken.body!.cancel();
  });
});

describe("feedPushOff", () => {
  it("is off only when FEED_PUSH says so", () => {
    expect(feedPushOff({})).toBe(false);
    expect(feedPushOff({ FEED_PUSH: "on" })).toBe(false);
    expect(feedPushOff({ FEED_PUSH: " OFF " })).toBe(true);
  });
});

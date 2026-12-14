import { beforeEach, describe, expect, it, vi } from "vitest";

const openFeedStream = vi.fn(async (_r: Request, _owner?: string) => new Response("stream"));
vi.mock("@/lib/feed-hub.server", async (orig) => ({
  ...(await orig<typeof import("@/lib/feed-hub.server")>()),
  openFeedStream: (r: Request, owner?: string) => openFeedStream(r, owner),
}));

import { Route } from "@/routes/api.feed-stream";

type Handler = (ctx: { request: Request }) => Promise<Response>;
const get = (Route as unknown as { options: { server: { handlers: { GET: Handler } } } }).options
  .server.handlers.GET;
const call = (ip: string) =>
  get({
    request: new Request("https://skydeck.test/api/feed-stream?c=40.7,-74,100", {
      headers: { "cf-connecting-ip": ip },
    }),
  });

describe("GET /api/feed-stream", () => {
  beforeEach(() => {
    openFeedStream.mockClear();
    delete process.env["FEED_PUSH"];
  });

  it("gives the hub the visitor's key so its per-visitor stream limit can apply", async () => {
    const res = await call("203.0.113.7");
    expect(await res.text()).toBe("stream");
    expect(openFeedStream.mock.calls[0]![1]).toBe("203.0.113.7");
  });

  it("answers 429 after 20 opens a minute from one visitor", async () => {
    for (let i = 0; i < 20; i++) expect((await call("198.51.100.4")).status).toBe(200);
    expect((await call("198.51.100.4")).status).toBe(429);
    expect((await call("198.51.100.5")).status).toBe(200);
  });

  it("answers 404 when FEED_PUSH is off, so browsers poll", async () => {
    process.env["FEED_PUSH"] = "off";
    const res = await call("192.0.2.1");
    expect(res.status).toBe(404);
    expect(openFeedStream).not.toHaveBeenCalled();
  });
});

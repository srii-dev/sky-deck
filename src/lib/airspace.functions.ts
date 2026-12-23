import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { loadAirspace, type AirspaceResult } from "./airspace-sources";
import { createKeyedLimiter, visitorKey } from "./rate-limit";

// Per Worker instance (shortcut: move to a Durable Object when abuse appears).
const limiter = createKeyedLimiter({ max: 60, windowMs: 60_000 });

/*
 * Server proxy for the airspace map layers (Phase 8d): the browser asks us, we ask the FAA once per rounded
 * box and keep the answer for 12 hours.
 */

const input = z.object({
  layer: z.enum(["class", "special"]),
  south: z.number().min(-90).max(90),
  west: z.number().min(-180).max(180),
  north: z.number().min(-90).max(90),
  east: z.number().min(-180).max(180),
});

export const getAirspace = createServerFn({ method: "GET" })
  .validator((d: unknown) => input.parse(d))
  .handler(async ({ data }): Promise<AirspaceResult | null> => {
    if (!limiter.allow(visitorKey(getRequestHeader), Date.now()).ok) {
      setResponseHeader("Cache-Control", "no-store");
      return null;
    }
    const { layer, ...box } = data;
    const result = await loadAirspace(layer, box);
    // Set only after the load: a failed server function is answered with status 200 and the headers set so far.
    setResponseHeader("Cache-Control", "public, max-age=3600");
    return result;
  });

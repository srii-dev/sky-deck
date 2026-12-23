import type { Map as MLMap } from "maplibre-gl";

/** Nothing was drawn in this time: the page is hidden or the map lost its graphics context. */
const CAPTURE_TIMEOUT_MS = 4000;

/**
 * A copy of what the map shows (Phase 24e). WebGL only keeps the drawn pixels until the browser shows the frame, so the
 * copy is made inside the map's own render event instead of keeping every frame for everybody (preserveDrawingBuffer).
 */
export function captureMap(map: MLMap): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      map.off("render", copy);
      reject(new Error("The map is not ready yet. Try again in a moment."));
    }, CAPTURE_TIMEOUT_MS);
    const copy = () => {
      window.clearTimeout(timer);
      const from = map.getCanvas();
      const to = document.createElement("canvas");
      to.width = from.width;
      to.height = from.height;
      const ctx = to.getContext("2d");
      if (!ctx) {
        reject(new Error("This browser could not make the picture."));
        return;
      }
      ctx.drawImage(from, 0, 0);
      resolve(to);
    };
    map.once("render", copy);
    map.triggerRepaint();
  });
}

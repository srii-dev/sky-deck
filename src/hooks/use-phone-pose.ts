import { useCallback, useEffect, useRef, useState } from "react";

import { compassTurn, devicePose, type Pose } from "@/lib/look-up";

/** What the sensors have given so far. */
export type PoseState = "off" | "waiting" | "lay-flat" | "on" | "refused" | "missing";

type IosEvent = DeviceOrientationEvent & { webkitCompassHeading?: number };
type IosPermission = { requestPermission?: () => Promise<"granted" | "denied"> };

/** No reading after this long means the device has no usable motion sensors (most computers). */
const NO_READING_MS = 2500;

/**
 * How the phone is held, for the Look up page. Nothing is asked for until `start`, which must be called from a tap
 * (iPhones ask for permission then). The readings stay in the page. `adjust` corrects a compass that is off.
 */
export function usePhonePose(adjust: number) {
  const [state, setState] = useState<PoseState>("off");
  const [angles, setAngles] = useState<{ a: number; b: number; g: number; turn: number } | null>(
    null,
  );
  const active = state === "waiting" || state === "lay-flat" || state === "on";
  const turnRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active) return;
    // Chrome gives compass directions in their own event; iPhones add the compass to the plain one.
    const name =
      "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
    let frame = 0;
    let latest: IosEvent | null = null;
    const read = () => {
      frame = 0;
      const e = latest;
      if (!e || e.alpha == null || e.beta == null || e.gamma == null) return;
      const compass = e.webkitCompassHeading;
      if (compass != null && compass >= 0) {
        turnRef.current = compassTurn(e.alpha, e.beta, e.gamma, compass) ?? turnRef.current;
      } else if (compass == null) {
        // Without a compass the angles count from wherever the phone started, so any direction would be made up.
        if (name === "deviceorientation" && !e.absolute) {
          setState("missing");
          return;
        }
        turnRef.current = 0;
      }
      if (turnRef.current == null) {
        setState("lay-flat");
        return;
      }
      setState("on");
      setAngles({ a: e.alpha, b: e.beta, g: e.gamma, turn: turnRef.current });
    };
    const onReading = (e: Event) => {
      latest = e as IosEvent;
      frame ||= requestAnimationFrame(read);
    };
    window.addEventListener(name, onReading);
    const timer = setTimeout(
      () => setState((s) => (s === "waiting" ? "missing" : s)),
      NO_READING_MS,
    );
    return () => {
      window.removeEventListener(name, onReading);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [active]);

  const start = useCallback(async () => {
    if (typeof DeviceOrientationEvent === "undefined") {
      setState("missing");
      return;
    }
    const ask = (DeviceOrientationEvent as unknown as IosPermission).requestPermission;
    try {
      if (ask && (await ask.call(DeviceOrientationEvent)) !== "granted") {
        setState("refused");
        return;
      }
    } catch {
      setState("refused");
      return;
    }
    turnRef.current = null;
    setState("waiting");
  }, []);

  const stop = useCallback(() => {
    setState("off");
    setAngles(null);
  }, []);

  const pose: Pose | null =
    state === "on" && angles
      ? devicePose(
          angles.a,
          angles.b,
          angles.g,
          angles.turn + adjust,
          window.screen.orientation?.angle ?? 0,
        )
      : null;
  return { state, pose, start, stop };
}

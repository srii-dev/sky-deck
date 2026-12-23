import { Camera, CameraOff, RotateCcw, RotateCw, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PoseState } from "@/hooks/use-phone-pose";
import {
  directionWord,
  howToTurn,
  onScreen,
  type Pose,
  poseDirection,
  type SkyAircraft,
  skyName,
} from "@/lib/look-up";

/*
 * "Point my phone" (Phase 24q): names of aircraft over the part of the sky the back of the phone points at, with the
 * camera picture behind them if wanted. The picture is only shown on this screen: never recorded, stored or sent.
 */

const MESSAGES: Partial<Record<PoseState, string>> = {
  waiting: "Reading the motion sensors…",
  "lay-flat": "Hold the phone flat for a moment, like a compass, so it can find north.",
  refused:
    "Motion access was refused. Use the chart and the list, or allow motion for this site in your browser and try again.",
  missing:
    "This device gave no compass direction to this page. Use the chart and the list, which work without them.",
};

const ADJUST_STEP = 5;

interface Props {
  state: PoseState;
  pose: Pose | null;
  sky: readonly SkyAircraft[];
  adjust: number;
  onAdjust: (deg: number) => void;
  onStart: () => void;
  onStop: () => void;
}

export function PointPhone({ state, pose, sky, adjust, onAdjust, onStart, onStop }: Props) {
  const [camera, setCamera] = useState<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState(false);
  const [asking, setAsking] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const running = state === "waiting" || state === "lay-flat" || state === "on";
  const runningRef = useRef(running);
  runningRef.current = running;

  useEffect(() => {
    if (video.current) video.current.srcObject = camera;
    return () => camera?.getTracks().forEach((t) => t.stop());
  }, [camera]);
  useEffect(() => {
    if (!running) setCamera(null);
  }, [running]);
  // Leaving the page while the browser still asks about the camera must not leave it on.
  useEffect(
    () => () => {
      runningRef.current = false;
    },
    [],
  );

  const toggleCamera = async () => {
    if (camera) return setCamera(null);
    setCameraError(false);
    setAsking(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      if (runningRef.current) setCamera(stream);
      else stream.getTracks().forEach((t) => t.stop());
    } catch {
      setCameraError(true);
    } finally {
      setAsking(false);
    }
  };

  const message = MESSAGES[state];
  const aim = pose && poseDirection(pose);
  return (
    <section aria-label="Point my phone" className="space-y-2">
      {!running && (
        <Button variant="outline" onClick={onStart}>
          <Smartphone />
          Point my phone at the sky
        </Button>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
      {running && (
        <>
          {/* The list says the same in words, so the picture is hidden from screen readers. */}
          <div
            aria-hidden
            className="relative mx-auto aspect-[3/4] w-full max-w-sm overflow-hidden rounded-md border border-border bg-linear-to-b from-sky-950 to-sky-800 text-white landscape:aspect-[4/3]"
          >
            {camera && (
              <video
                ref={video}
                autoPlay
                playsInline
                muted
                className="absolute inset-0 size-full object-cover"
              />
            )}
            <span className="absolute left-1/2 top-1/2 size-10 -translate-1/2 rounded-full border border-white/60" />
            {pose && <Labels pose={pose} sky={sky} />}
          </div>
          {aim && (
            <p className="text-center text-sm">
              Pointing {directionWord(aim.bearing)}, {Math.round(aim.elevation)}°{" "}
              {aim.elevation < 0 ? "(below the horizon)" : "up"}
              {pose && sky[0] && (
                <span className="block text-xs text-muted-foreground">
                  The highest one, {skyName(sky[0].aircraft)}, is {howToTurn(pose, sky[0])}.
                </span>
              )}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {/* Off while the browser asks for permission, so a second tap cannot open a second camera. */}
            <Button
              variant="outline"
              size="sm"
              disabled={asking}
              onClick={() => void toggleCamera()}
            >
              {camera ? <CameraOff /> : <Camera />}
              {camera ? "Turn the camera off" : "Show the camera"}
            </Button>
            <Button variant="outline" size="sm" onClick={() => onAdjust(adjust - ADJUST_STEP)}>
              <RotateCcw />
              Names right
            </Button>
            <Button variant="outline" size="sm" onClick={() => onAdjust(adjust + ADJUST_STEP)}>
              <RotateCw />
              Names left
            </Button>
            <Button variant="ghost" size="sm" onClick={onStop}>
              <X />
              Stop
            </Button>
          </div>
          {cameraError && (
            <p role="alert" className="text-center text-sm text-destructive-text">
              The camera could not be opened. The names work without it.
            </p>
          )}
          <p className="text-center text-xs text-muted-foreground">
            Names beside the real aircraft? A phone compass is often 10 to 20 degrees off. Move them
            with the two buttons{adjust ? ` (moved ${adjust}° so far)` : ""}. The camera picture
            stays on this screen.
          </p>
        </>
      )}
    </section>
  );
}

/** Half the long side of the box is one unit, so positions scale with it in both orientations. */
function Labels({ pose, sky }: { pose: Pose; sky: readonly SkyAircraft[] }) {
  return (
    <div className="absolute left-1/2 top-1/2 aspect-square -translate-1/2 portrait:h-full landscape:w-full">
      {sky.map((s) => {
        const p = onScreen(pose, s.bearing, s.elevation);
        if (!p || Math.abs(p.x) > 1.1 || Math.abs(p.y) > 1.1) return null;
        return (
          <span
            key={s.aircraft.hex}
            className="absolute flex -translate-1/2 flex-col items-center whitespace-nowrap rounded bg-black/70 px-1.5 py-0.5 text-xs"
            style={{ left: `${50 + p.x * 50}%`, top: `${50 + p.y * 50}%` }}
          >
            <b>{skyName(s.aircraft)}</b>
            {s.aircraft.type}
          </span>
        );
      })}
    </div>
  );
}

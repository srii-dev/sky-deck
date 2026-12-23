import { altitudeColor } from "@/lib/aircraft";
import { domePoint, type Pose, poseDirection, type SkyAircraft, skyName } from "@/lib/look-up";

/* The whole sky as a round chart (Phase 24q): straight up in the middle, the horizon at the edge, north at the top. */

/** Names are drawn for the highest few only, so they do not cover each other. */
const LABELS = 6;

export function SkyDome({ sky, pose }: { sky: readonly SkyAircraft[]; pose: Pose | null }) {
  const aim = pose && poseDirection(pose);
  const aimAt = aim && domePoint(aim.bearing, aim.elevation);
  return (
    <svg
      viewBox="-1.16 -1.16 2.32 2.32"
      role="img"
      aria-label={`Chart of the sky with ${sky.length} aircraft. The list next to it says where each one is.`}
      className="mx-auto block w-full max-w-md text-muted-foreground"
    >
      <circle r="1" className="fill-card/60 stroke-border" strokeWidth="0.008" />
      {[30, 60].map((e) => (
        <circle
          key={e}
          r={1 - e / 90}
          className="fill-none stroke-border"
          strokeWidth="0.005"
          strokeDasharray="0.02 0.02"
        />
      ))}
      <path d="M-1 0H1M0 -1V1" className="stroke-border" strokeWidth="0.005" />
      {(
        [
          ["N", 0, -1.07],
          ["E", 1.08, 0],
          ["S", 0, 1.08],
          ["W", -1.08, 0],
        ] as const
      ).map(([t, x, y]) => (
        <text
          key={t}
          x={x}
          y={y}
          fontSize="0.1"
          textAnchor="middle"
          dominantBaseline="central"
          className="fill-foreground font-bold"
        >
          {t}
        </text>
      ))}
      {[30, 60].map((e) => (
        <text key={e} x="0.015" y={-(1 - e / 90) + 0.055} fontSize="0.05" className="fill-current">
          {e}° up
        </text>
      ))}
      {aimAt && (
        <g transform={`translate(${aimAt.x} ${aimAt.y})`} className="stroke-primary">
          <circle r="0.1" className="fill-primary/15" strokeWidth="0.012" />
          <path d="M-0.03 0H0.03M0 -0.03V0.03" strokeWidth="0.01" />
        </g>
      )}
      {/* Lowest first, so the nearest aircraft are drawn on top. */}
      {[...sky].reverse().map((s) => {
        const p = domePoint(s.bearing, s.elevation);
        return (
          <path
            key={s.aircraft.hex}
            d="M0 -0.045L0.03 0.035L0 0.018L-0.03 0.035Z"
            transform={`translate(${p.x} ${p.y}) rotate(${s.aircraft.track ?? 0})`}
            fill={altitudeColor(s.aircraft.altFt)}
            className="stroke-foreground"
            strokeWidth="0.006"
          />
        );
      })}
      {sky.slice(0, LABELS).map((s) => {
        const p = domePoint(s.bearing, s.elevation);
        const left = p.x > 0.55;
        return (
          <text
            key={s.aircraft.hex}
            x={p.x + (left ? -0.065 : 0.065)}
            y={p.y}
            fontSize="0.06"
            textAnchor={left ? "end" : "start"}
            dominantBaseline="central"
            className="fill-foreground"
          >
            {skyName(s.aircraft)}
          </text>
        );
      })}
    </svg>
  );
}

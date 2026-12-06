import { useEffect, useMemo, useRef, useState } from "react";
import type { DecisionArea, GuideDoc } from "./systemGuide";

const DAY_MS = 86_400_000;
const LABEL_WIDTH = 168;
const MIN_DAY_WIDTH = 24;
const MAX_DAY_WIDTH = 72;
/** Below this chart width, lane labels sit above their dots instead of in a left column. */
const NARROW_WIDTH = 560;
const NARROW_LABEL_HEIGHT = 20;
const AXIS_HEIGHT = 30;
const TOOLTIP_HEIGHT = 64;
const DOT_RADIUS = 10;
const STACK_GAP = 24;
const LANE_PADDING = 10;
const RIGHT_PADDING = 18;

export interface TimelineDot {
  doc: GuideDoc;
  /** Whole days after the first plan. */
  day: number;
  /** Position within plans of the same area added on the same day (0 = top). */
  stack: number;
}

export interface TimelineLane {
  area: DecisionArea;
  dots: TimelineDot[];
  /** Tallest same-day stack in this lane, at least 1. */
  depth: number;
}

export interface TimelineLayout {
  start: number;
  days: number;
  lanes: TimelineLane[];
}

function dayNumber(isoDate: string): number {
  return Math.floor(Date.parse(`${isoDate}T00:00:00Z`) / DAY_MS);
}

export function formatDay(day: number): string {
  return new Date(day * DAY_MS).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC"
  });
}

/**
 * One lane per area, plans placed on the day they were added. Plans of the same area added on the
 * same day stack vertically so dots never overlap. Plans without a date or a known area are left
 * out (the list view still shows them).
 */
export function layoutTimeline(docs: readonly GuideDoc[], areas: readonly DecisionArea[]): TimelineLayout {
  const dated = docs.filter(
    (doc): doc is GuideDoc & { added: string; area: string } =>
      Boolean(doc.added && doc.area && areas.some((area) => area.id === doc.area)) &&
      Number.isFinite(dayNumber(doc.added ?? ""))
  );
  const dayValues = dated.map((doc) => dayNumber(doc.added));
  const start = dayValues.length > 0 ? Math.min(...dayValues) : 0;
  const end = dayValues.length > 0 ? Math.max(...dayValues) : 0;

  const lanes = areas.map((area): TimelineLane => {
    const perDay = new Map<number, number>();
    const dots = dated
      .filter((doc) => doc.area === area.id)
      .map((doc) => {
        const day = dayNumber(doc.added) - start;
        const stack = perDay.get(day) ?? 0;
        perDay.set(day, stack + 1);
        return { doc, day, stack };
      });
    return { area, dots, depth: Math.max(1, ...perDay.values()) };
  });

  return { start, days: end - start + 1, lanes };
}

function laneHeight(lane: TimelineLane, narrow: boolean): number {
  return LANE_PADDING * 2 + lane.depth * STACK_GAP + (narrow ? NARROW_LABEL_HEIGHT : 0);
}

/** Width of the element, following resizes (iPad rotation, split view). */
function useElementWidth(fallback: number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

export interface DecisionTimelineProps {
  docs: readonly GuideDoc[];
  areas: readonly DecisionArea[];
  onOpen: (path: string) => void;
}

/**
 * The Decisions index: every plan as a dot on a date × area chart, with a list view of the same
 * data. A lane's position already says which area a plan belongs to, so all dots share one colour.
 */
export function DecisionTimeline({ docs, areas, onOpen }: DecisionTimelineProps) {
  const [view, setView] = useState<"chart" | "list">("chart");
  const [hovered, setHovered] = useState<TimelineDot | null>(null);
  const layout = useMemo(() => layoutTimeline(docs, areas), [docs, areas]);
  const areaLabels = useMemo(() => new Map(areas.map((area) => [area.id, area.label])), [areas]);
  const { ref: frameRef, width: frameWidth } = useElementWidth(800);

  // Day columns stretch to fill the frame. On a phone the labels move above each lane so the
  // whole range fits without scrolling sideways; the frame only scrolls if even that doesn't fit.
  const narrow = frameWidth < NARROW_WIDTH;
  const labelWidth = narrow ? 8 : LABEL_WIDTH;
  const dayWidth = Math.min(
    MAX_DAY_WIDTH,
    Math.max(MIN_DAY_WIDTH, (frameWidth - labelWidth - RIGHT_PADDING) / layout.days)
  );
  const laneTops: number[] = [];
  let y = AXIS_HEIGHT;
  for (const lane of layout.lanes) {
    laneTops.push(y);
    y += laneHeight(lane, narrow);
  }
  const height = y + 4;
  const width = Math.max(frameWidth, labelWidth + layout.days * dayWidth + RIGHT_PADDING);
  const dayX = (day: number) => labelWidth + day * dayWidth + dayWidth / 2;
  const dotY = (laneIndex: number, stack: number) =>
    (laneTops[laneIndex] ?? 0) +
    (narrow ? NARROW_LABEL_HEIGHT : 0) +
    LANE_PADDING +
    stack * STACK_GAP +
    STACK_GAP / 2;
  const labelEvery = Math.max(1, Math.ceil(48 / dayWidth));

  const firstDay = formatDay(layout.start);
  const lastDay = formatDay(layout.start + layout.days - 1);

  return (
    <section aria-labelledby="decision-timeline-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 id="decision-timeline-title" className="text-lg font-semibold text-zinc-50">
            Decisions over time
          </h1>
          <p className="text-xs text-zinc-400">
            {docs.length} plans · {firstDay} – {lastDay} · tap a plan to read it
          </p>
        </div>
        <div role="tablist" aria-label="Timeline view" className="inline-flex rounded-xl border border-zinc-800 bg-zinc-950 p-0.5">
          {(["chart", "list"] as const).map((option) => (
            <button
              key={option}
              type="button"
              role="tab"
              aria-selected={view === option}
              onClick={() => setView(option)}
              className={`min-h-8 rounded-lg px-2.5 text-xs font-medium capitalize transition ${
                view === option ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {option}
            </button>
          ))}
        </div>
      </div>

      {view === "chart" ? (
        <div ref={frameRef} className="relative overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950/60">
          <div className="relative" style={{ width, height }}>
            <svg
              width={width}
              height={height}
              role="group"
              aria-label={`Decision timeline, ${docs.length} plans from ${firstDay} to ${lastDay}`}
              className="block font-sans"
            >
              {/* Day axis: a tick per day, a label every `labelEvery` days. */}
              {Array.from({ length: layout.days }, (_, day) => (
                <g key={day}>
                  <line
                    x1={dayX(day)}
                    x2={dayX(day)}
                    y1={AXIS_HEIGHT - 6}
                    y2={height}
                    className="stroke-zinc-800/70"
                    strokeWidth={1}
                  />
                  {day % labelEvery === 0 && (
                    <text
                      x={dayX(day)}
                      y={AXIS_HEIGHT - 12}
                      textAnchor="middle"
                      className="fill-zinc-500 text-[10px] tabular-nums"
                    >
                      {formatDay(layout.start + day)}
                    </text>
                  )}
                </g>
              ))}

              {layout.lanes.map((lane, laneIndex) => {
                const top = laneTops[laneIndex] ?? 0;
                return (
                  <g key={lane.area.id}>
                    <line x1={0} x2={width} y1={top} y2={top} className="stroke-zinc-800" strokeWidth={1} />
                    <text
                      x={12}
                      y={narrow ? top + 16 : top + LANE_PADDING + STACK_GAP / 2 + 4}
                      className="fill-zinc-300 text-[12px]"
                    >
                      {lane.area.label}
                      <tspan className="fill-zinc-500"> · {lane.dots.length}</tspan>
                    </text>
                    {lane.dots.map((dot) => {
                      const cx = dayX(dot.day);
                      const cy = dotY(laneIndex, dot.stack);
                      const active = hovered?.doc.path === dot.doc.path;
                      const label = `Plan ${dot.doc.number}: ${dot.doc.title}, ${lane.area.label}, added ${formatDay(layout.start + dot.day)}`;
                      return (
                        <g
                          key={dot.doc.path}
                          role="button"
                          tabIndex={0}
                          aria-label={label}
                          className="cursor-pointer outline-none"
                          onClick={() => onOpen(dot.doc.path)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onOpen(dot.doc.path);
                            }
                          }}
                          onPointerEnter={() => setHovered(dot)}
                          onPointerLeave={() => setHovered((current) => (current === dot ? null : current))}
                          onFocus={() => setHovered(dot)}
                          onBlur={() => setHovered((current) => (current === dot ? null : current))}
                        >
                          {/* Hit target bigger than the mark. */}
                          <circle cx={cx} cy={cy} r={DOT_RADIUS + 4} fill="transparent" />
                          <circle
                            cx={cx}
                            cy={cy}
                            r={DOT_RADIUS}
                            strokeWidth={active ? 2 : 1.5}
                            className={active ? "fill-sky-400 stroke-sky-200" : "fill-sky-950 stroke-sky-400"}
                          />
                          <text
                            x={cx}
                            y={cy + 3.5}
                            textAnchor="middle"
                            className={`pointer-events-none text-[10px] font-semibold tabular-nums ${
                              active ? "fill-zinc-950" : "fill-zinc-100"
                            }`}
                          >
                            {dot.doc.number}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </svg>

            {hovered && (
              <TimelineTooltip
                dot={hovered}
                areaLabel={areaLabels.get(hovered.doc.area ?? "") ?? ""}
                dateLabel={formatDay(layout.start + hovered.day)}
                x={dayX(hovered.day)}
                y={dotY(
                  layout.lanes.findIndex((lane) => lane.area.id === hovered.doc.area),
                  hovered.stack
                )}
                chartWidth={width}
                chartHeight={height}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-zinc-800">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="border-b border-zinc-800 bg-zinc-900/90 text-zinc-300">
              <tr>
                <th className="px-3 py-2 font-semibold">#</th>
                <th className="px-3 py-2 font-semibold">Plan</th>
                <th className="px-3 py-2 font-semibold">Area</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">Added</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {docs.map((doc) => (
                <tr key={doc.path} className="hover:bg-zinc-800/30">
                  <td className="px-3 py-2 font-mono tabular-nums text-zinc-500">{doc.number}</td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => onOpen(doc.path)}
                      className="text-left text-sky-400 underline decoration-sky-400/50 underline-offset-2 hover:text-sky-300"
                    >
                      {doc.title}
                    </button>
                  </td>
                  <td className="px-3 py-2 text-zinc-300">{areaLabels.get(doc.area ?? "") ?? "—"}</td>
                  <td className="whitespace-nowrap px-3 py-2 tabular-nums text-zinc-400">
                    {doc.added ? formatDay(dayNumber(doc.added)) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function TimelineTooltip({
  dot,
  areaLabel,
  dateLabel,
  x,
  y,
  chartWidth,
  chartHeight
}: {
  dot: TimelineDot;
  areaLabel: string;
  dateLabel: string;
  x: number;
  y: number;
  chartWidth: number;
  chartHeight: number;
}) {
  const tooltipWidth = Math.min(240, chartWidth - 8);
  const left = Math.min(Math.max(x - tooltipWidth / 2, 4), chartWidth - tooltipWidth - 4);
  // Below the dot, unless that would run past the bottom of the frame (which clips it).
  const below = y + DOT_RADIUS + 8 + TOOLTIP_HEIGHT <= chartHeight;
  const position = below
    ? { top: y + DOT_RADIUS + 8 }
    : { bottom: chartHeight - (y - DOT_RADIUS - 8) };
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-10 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs shadow-lg"
      style={{ left, width: tooltipWidth, ...position }}
    >
      <p className="font-semibold text-zinc-50">
        <span className="font-mono tabular-nums text-zinc-400">{dot.doc.number}</span> {dot.doc.title}
      </p>
      <p className="mt-0.5 text-zinc-400">
        {areaLabel} · {dateLabel}
      </p>
    </div>
  );
}

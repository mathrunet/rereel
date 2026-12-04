/**
 * `rereel patch <dir> snap-to-beat`: moves cut / overlay / caption / SFX boundaries onto the
 * nearest beat, half beat, or downbeat of the beat track in props.json.
 *
 * Snapping is a monotonic function of time, so boundaries shared by adjacent cuts stay shared.
 * Items whose length would collapse to zero are left untouched and reported. Time 0 and the
 * video end are never moved. All files are written atomically.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bundleJson, writeBundleFiles } from "../bundle/writeBundleFiles.js";
import { DEFAULT_BEATS_PROPS_KEY } from "../beat/beats.js";
import { type BeatGrid, type BeatTrack, type SnapGrid, beatMotionEnabled, buildBeatGrid, snapToBeat } from "../beat/runtime.js";
import { inferDurationSec } from "../render/builder.js";
import type { MixPlan, RereelSpec } from "../types.js";
import { EXIT_USAGE, RereelError, formatSrt, parseSrt, readJsonFile } from "../utils.js";

export type SnapTarget = "cuts" | "overlays" | "captions" | "sfx";
export const SNAP_TARGETS: readonly SnapTarget[] = ["cuts", "overlays", "captions", "sfx"];

export interface SnapToBeatOptions {
  reelDir: string;
  /** What to snap (default ["cuts"]). "all" expands to every target. */
  targets?: Array<SnapTarget | "all">;
  /** Extra dot paths to timed arrays in props.json (e.g. "timeline.clips"). */
  paths?: string[];
  grid?: SnapGrid;
  /** Maximum move per boundary in seconds (default 0.15). */
  maxShiftSec?: number;
  dryRun?: boolean;
  /** Snap even when the beat track is gated off (confidence below 0.5). */
  force?: boolean;
}

export interface SnapMove {
  file: string;
  path: string;
  field: string;
  from: number;
  to: number;
  deltaSec: number;
}

export interface SnapToBeatResult {
  status: "patched" | "dry_run" | "unchanged";
  grid: SnapGrid;
  maxShiftSec: number;
  moved: SnapMove[];
  skipped: Array<{ file: string; path: string; reason: string }>;
  filesUpdated: string[];
}

const DEFAULT_MAX_SHIFT_SEC = 0.15;
const round4 = (v: number) => Math.round(v * 10000) / 10000;

interface Snapper {
  grid: BeatGrid;
  kind: SnapGrid;
  maxShiftSec: number;
  fps: number;
  durationSec: number | null;
}

/** Snaps one boundary in seconds; 0 and the video end are fixed. */
function snapSec(s: Snapper, sec: number): number {
  if (sec <= 1e-6) return sec;
  if (s.durationSec !== null && Math.abs(sec - s.durationSec) < 0.5 / s.fps) return sec;
  const snapped = snapToBeat(sec, s.grid, { grid: s.kind, maxShiftSec: s.maxShiftSec, fps: s.fps });
  return snapped === sec ? sec : round4(snapped);
}

function snapFrame(s: Snapper, frame: number): number {
  const sec = snapSec(s, frame / s.fps);
  return Math.abs(sec - frame / s.fps) < 1e-9 ? frame : Math.round(sec * s.fps);
}

type Item = Record<string, unknown>;
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

interface Ctx {
  s: Snapper;
  file: string;
  moved: SnapMove[];
  skipped: SnapToBeatResult["skipped"];
}

function record(ctx: Ctx, path: string, field: string, from: number, to: number, isFrame: boolean) {
  if (from === to) return;
  ctx.moved.push({ file: ctx.file, path, field, from, to, deltaSec: round4(isFrame ? (to - from) / ctx.s.fps : to - from) });
}

/** Snaps the boundaries of one timed item in place. Returns false when the item was skipped. */
function snapItem(ctx: Ctx, item: Item, path: string): void {
  const { s } = ctx;
  // [startKey, endKey | null, durationKey | null, isFrame]
  const layouts: Array<[string, string | null, string | null, boolean]> = [
    ["start_sec", "end_sec", "duration_sec", false],
    ["startSec", "endSec", "durationSec", false],
    ["startFrame", "endFrame", "durationInFrames", true],
    ["fromFrame", null, "durationInFrames", true],
    ["atFrame", null, "durationInFrames", true],
    ["at_sec", null, null, false],
  ];
  for (const [startKey, endKey, durKey, isFrame] of layouts) {
    if (!num(item[startKey])) continue;
    const start = item[startKey] as number;
    const end = endKey && num(item[endKey]) ? (item[endKey] as number) : durKey && num(item[durKey]) ? start + (item[durKey] as number) : null;
    const snap = (v: number) => (isFrame ? snapFrame(s, v) : snapSec(s, v));
    const nextStart = snap(start);
    const nextEnd = end === null ? null : snap(end);
    if (nextEnd !== null && nextEnd <= nextStart) {
      ctx.skipped.push({ file: ctx.file, path, reason: "would_collapse" });
      return;
    }
    item[startKey] = nextStart;
    record(ctx, path, startKey, start, nextStart, isFrame);
    if (end !== null && nextEnd !== null) {
      if (endKey && num(item[endKey])) {
        item[endKey] = nextEnd;
        record(ctx, path, endKey, end, nextEnd, isFrame);
      } else if (durKey) {
        const dur = item[durKey] as number;
        const nextDur = isFrame ? nextEnd - nextStart : round4(nextEnd - nextStart);
        item[durKey] = nextDur;
        record(ctx, path, durKey, dur, nextDur, isFrame);
      }
    }
    return;
  }
}

/** Snaps an array of timed items; arrays of duration-only items are treated as back-to-back. */
function snapArray(ctx: Ctx, items: unknown, path: string): boolean {
  if (!Array.isArray(items)) return false;
  const sequential = items.length > 0 && items.every((it) => it && typeof it === "object" && num((it as Item).duration_sec)
    && !num((it as Item).start_sec) && !num((it as Item).startSec) && !num((it as Item).startFrame) && !num((it as Item).fromFrame));
  if (sequential) {
    let cursor = 0;
    let snappedCursor = 0;
    items.forEach((raw, i) => {
      const item = raw as Item;
      const dur = item.duration_sec as number;
      const end = cursor + dur;
      const nextEnd = snapSec(ctx.s, end);
      if (nextEnd <= snappedCursor) {
        ctx.skipped.push({ file: ctx.file, path: `${path}[${i}]`, reason: "would_collapse" });
        cursor = end;
        snappedCursor = snappedCursor + dur;
        return;
      }
      const nextDur = round4(nextEnd - snappedCursor);
      item.duration_sec = nextDur;
      record(ctx, `${path}[${i}]`, "duration_sec", dur, nextDur, false);
      cursor = end;
      snappedCursor = nextEnd;
    });
    return true;
  }
  items.forEach((raw, i) => {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) snapItem(ctx, raw as Item, `${path}[${i}]`);
  });
  return true;
}

function getAt(obj: Item, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Item)[part];
  }
  return cur;
}

const CUT_PATHS = ["cuts", "edit.cuts", "scenes", "scenes.scenes", "images.shots", "shots", "clips"];
const CUT_OBJECTS = ["hook", "cta"];
const OVERLAY_PATHS = ["overlays", "edit.overlays"];

/** Snaps cuts, overlays, captions, and SFX of a bundle onto the beat grid stored in props.json. */
export function snapToBeatReel(options: SnapToBeatOptions): SnapToBeatResult {
  const reelDir = resolve(options.reelDir);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const propsFile = spec.propsFile ?? "props.json";
  const propsPath = join(reelDir, propsFile);
  const props = readJsonFile<Item>(propsPath);
  const key = spec.beatsPropsKey ?? DEFAULT_BEATS_PROPS_KEY;
  const track = props[key] as BeatTrack | undefined;
  if (!track || typeof track !== "object") {
    throw new RereelError(`No beat track at props.${key}; run \`rereel beats import\` or \`rereel beats detect\` first`, EXIT_USAGE);
  }
  const grid = buildBeatGrid(track);
  if (grid.source === "fallback") throw new RereelError(`props.${key} has no beats or bpm`, EXIT_USAGE);
  if (!options.force && !beatMotionEnabled(grid)) {
    throw new RereelError(`Beat track confidence is ${String(grid.confidence)} (gated off); re-check the beats or pass --force`, EXIT_USAGE, {
      reasons: track.gate?.reasons ?? [],
    });
  }
  const fps = spec.video.fps || 30;
  let durationSec: number | null = null;
  try {
    durationSec = inferDurationSec(props, join(reelDir, spec.timingFile ?? "timing.json"));
  } catch {
    durationSec = null;
  }
  const s: Snapper = { grid, kind: options.grid ?? "beat", maxShiftSec: options.maxShiftSec ?? DEFAULT_MAX_SHIFT_SEC, fps, durationSec };
  const requested = options.targets && options.targets.length ? options.targets : ["cuts" as const];
  const targets = new Set<SnapTarget>(requested.includes("all") ? SNAP_TARGETS : (requested as SnapTarget[]));
  for (const t of targets) {
    if (!SNAP_TARGETS.includes(t)) throw new RereelError(`Unknown snap target: ${t} (use ${SNAP_TARGETS.join(", ")}, all)`, EXIT_USAGE);
  }

  const moved: SnapMove[] = [];
  const skipped: SnapToBeatResult["skipped"] = [];
  const files = new Map<string, string>();

  const propsCtx: Ctx = { s, file: propsFile, moved, skipped };
  const before = moved.length;
  const arrayPaths = [
    ...(targets.has("cuts") ? CUT_PATHS : []),
    ...(targets.has("overlays") ? OVERLAY_PATHS : []),
    ...(options.paths ?? []),
  ];
  for (const path of arrayPaths) {
    const value = getAt(props, path);
    if (Array.isArray(value)) snapArray(propsCtx, value, path);
    else if (options.paths?.includes(path)) skipped.push({ file: propsFile, path, reason: "not_an_array" });
  }
  if (targets.has("cuts")) {
    for (const name of CUT_OBJECTS) {
      const value = props[name];
      if (value && typeof value === "object" && !Array.isArray(value)) snapItem(propsCtx, value as Item, name);
    }
  }
  if (moved.length !== before) files.set(propsPath, bundleJson(props));

  if (targets.has("sfx")) {
    const mixFile = spec.mixPlanFile ?? "mix_plan.json";
    const mixPath = join(reelDir, mixFile);
    if (existsSync(mixPath)) {
      const mix = readJsonFile<MixPlan>(mixPath);
      const mixBefore = moved.length;
      snapArray({ s, file: mixFile, moved, skipped }, mix.sfx, "sfx");
      if (moved.length !== mixBefore) files.set(mixPath, bundleJson(mix));
    }
  }

  if (targets.has("captions")) {
    const srtFile = spec.captionsFile ?? "captions.srt";
    const srtPath = join(reelDir, srtFile);
    if (existsSync(srtPath)) {
      const cues = parseSrt(readFileSync(srtPath, "utf8"));
      const srtBefore = moved.length;
      const ctx: Ctx = { s, file: srtFile, moved, skipped };
      const next = cues.map((cue, i) => {
        const start = snapSec(s, cue.startSec);
        const end = snapSec(s, cue.endSec);
        if (end <= start) {
          skipped.push({ file: srtFile, path: `cue[${i + 1}]`, reason: "would_collapse" });
          return cue;
        }
        record(ctx, `cue[${i + 1}]`, "start", cue.startSec, start, false);
        record(ctx, `cue[${i + 1}]`, "end", cue.endSec, end, false);
        return { ...cue, startSec: start, endSec: end };
      });
      if (moved.length !== srtBefore) files.set(srtPath, formatSrt(next));
    }
  }

  if (!options.dryRun && files.size) writeBundleFiles(files);
  const filesUpdated = [...new Set(moved.map((m) => m.file))];
  return {
    status: moved.length === 0 ? "unchanged" : options.dryRun ? "dry_run" : "patched",
    grid: s.kind,
    maxShiftSec: s.maxShiftSec,
    moved,
    skipped,
    filesUpdated: options.dryRun ? [] : filesUpdated,
  };
}

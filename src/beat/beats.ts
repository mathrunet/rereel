/**
 * `rereel beats` commands: import / detect / check a beat track and store it in `props.json`.
 *
 * The beat track lives in `props.json` under `spec.beatsPropsKey` (default "beats") so that every
 * Remotion template, Remotion Studio, and slice hashing see it without extra plumbing. Times are
 * video-timeline seconds; `timelineOffsetSec` maps them back to the audio file.
 */
import { existsSync, readFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { bundleJson, writeBundleFiles } from "../bundle/writeBundleFiles.js";
import { deriveMixPlanFromProps, inferDurationSec } from "../render/builder.js";
import type { BgmCue, MixPlan, RereelSpec } from "../types.js";
import { EXIT_USAGE, RereelError, readJsonFile, sha256File } from "../utils.js";
import { type AudioEnvelopes, readAudioEnvelopes } from "./audio.js";
import { type CheckOptions, type CheckResult, checkBeatTrack } from "./check.js";
import { type DetectOptions, type DetectResult, detectBeatsFromEnvelopes } from "./detect.js";
import {
  BEAT_TRACK_FORMAT,
  type BeatTrack,
  type MoodLike,
  beatTrackFromMood,
  bpmFromBeats,
  roundBpm,
  roundTime,
  sanitizeBeats,
} from "./runtime.js";

export const DEFAULT_BEATS_PROPS_KEY = "beats";

interface ReelContext {
  reelDir: string;
  spec: RereelSpec;
  propsPath: string;
  props: Record<string, unknown>;
  key: string;
  durationSec: number | null;
}

function loadReel(reelDirInput: string): ReelContext {
  const reelDir = resolve(reelDirInput);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  const props = readJsonFile<Record<string, unknown>>(propsPath);
  let durationSec: number | null = null;
  try {
    durationSec = inferDurationSec(props, join(reelDir, spec.timingFile ?? "timing.json"));
  } catch {
    durationSec = null;
  }
  return { reelDir, spec, propsPath, props, key: spec.beatsPropsKey ?? DEFAULT_BEATS_PROPS_KEY, durationSec };
}

/** Reads the beat track from props.json (null when absent). */
export function readBeatTrack(reelDirInput: string): BeatTrack | null {
  const ctx = loadReel(reelDirInput);
  const value = ctx.props[ctx.key];
  return value && typeof value === "object" && !Array.isArray(value) ? (value as BeatTrack) : null;
}

function writeTrack(ctx: ReelContext, track: BeatTrack): void {
  const props = { ...ctx.props, [ctx.key]: track };
  writeBundleFiles(new Map([[ctx.propsPath, bundleJson(props)]]));
}

interface AudioCue {
  /** Audio reference as written in the bundle (or the path passed with --audio). */
  ref: string | null;
  /** Absolute path when the file exists on disk. */
  absPath: string | null;
  timelineOffsetSec: number;
  windowStartSec: number;
  windowEndSec: number | null;
  warnings: string[];
}

function bundleMixPlan(ctx: ReelContext): MixPlan | null {
  const mixPath = join(ctx.reelDir, ctx.spec.mixPlanFile ?? "mix_plan.json");
  if (existsSync(mixPath)) return readJsonFile<MixPlan>(mixPath);
  return ctx.durationSec !== null ? deriveMixPlanFromProps(ctx.props, ctx.durationSec) : null;
}

function cueOffset(cue: BgmCue): number {
  return cue.start_sec - (cue.src_start_sec ?? 0);
}

/**
 * Finds the music the beats belong to: `--audio` when given, otherwise the first BGM cue of
 * mix_plan.json (or the plan derived from standard template props, e.g. lyrics_pv `audio_path` + `clip`).
 */
function resolveAudioCue(ctx: ReelContext, audioOverride?: string, offsetOverride?: number): AudioCue {
  const warnings: string[] = [];
  const bgm = bundleMixPlan(ctx)?.bgm ?? [];
  const cue = audioOverride ? bgm.find((c) => c.path === audioOverride) : bgm[0];
  if (cue?.loop) warnings.push("bgm_loop: beats cover only the first pass of a looped BGM cue");
  if (!audioOverride && bgm.length > 1) warnings.push(`multiple_bgm_cues: using the first cue (${bgm[0].path}); pass --audio to choose`);
  const ref = audioOverride ?? cue?.path ?? null;
  let absPath: string | null = null;
  if (ref) {
    for (const candidate of [resolve(ctx.reelDir, ref), resolve(ref)]) {
      if (existsSync(candidate)) {
        absPath = candidate;
        break;
      }
    }
  }
  return {
    ref,
    absPath,
    timelineOffsetSec: offsetOverride ?? (cue ? cueOffset(cue) : 0),
    windowStartSec: cue ? cue.start_sec : 0,
    windowEndSec: cue?.end_sec ?? ctx.durationSec,
    warnings,
  };
}

function requireAudio(cue: AudioCue): string {
  if (!cue.ref) throw new RereelError("No BGM found in mix_plan.json or props.json; pass --audio <file>", EXIT_USAGE);
  if (!cue.absPath) throw new RereelError(`Audio not found on disk: ${cue.ref} (run \`rereel hydrate\` first or pass --audio)`, EXIT_USAGE);
  return cue.absPath;
}

/** Keeps beats inside the cue window on the video timeline (a little slack before the window). */
function clipToWindow(track: BeatTrack, cue: AudioCue): BeatTrack {
  const lo = Math.max(0, cue.windowStartSec) - 1e-6;
  const hi = cue.windowEndSec ?? Infinity;
  const inside = (t: number) => t >= lo && t <= hi;
  const beats = track.beats.filter(inside);
  const downbeats = track.downbeats ? track.downbeats.filter(inside) : null;
  return { ...track, beats, downbeats: downbeats && downbeats.length ? downbeats : null, bpm: beats.length >= 2 ? roundBpm(bpmFromBeats(beats)) : track.bpm };
}

/** Records the source audio. Only bundle-relative paths are stored (absolute paths break `validate`). */
function withAudio(track: BeatTrack, cue: AudioCue, reelDir: string): BeatTrack {
  if (!cue.ref) return track;
  const rel = cue.absPath ? relative(reelDir, cue.absPath) : cue.ref;
  const inBundle = !isAbsolute(rel) && !rel.startsWith("..");
  const path = inBundle ? (cue.absPath ? rel.split("\\").join("/") : cue.ref) : undefined;
  return { ...track, audio: { ...(path ? { path } : {}), ...(cue.absPath ? { sha256: sha256File(cue.absPath) } : {}) } };
}

export type BeatImportFormat = "auto" | "samurai-rhythm" | "mood" | "rereel" | "json" | "text";

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Parses one line per beat: `<time>[ <position>]`, where position 1 marks a downbeat (madmom style). */
function parseTextBeats(content: string): { beats: number[]; downbeats: number[]; beatsPerBar: number | null } {
  const beats: number[] = [];
  const downbeats: number[] = [];
  let maxPosition = 0;
  for (const line of content.split(/\r?\n/)) {
    const fields = line.trim().split(/[\s,;]+/).filter(Boolean);
    if (!fields.length || !Number.isFinite(Number(fields[0]))) continue;
    const t = Number(fields[0]);
    beats.push(t);
    const pos = fields.length > 1 ? Number(fields[1]) : NaN;
    if (Number.isInteger(pos)) {
      maxPosition = Math.max(maxPosition, pos);
      if (pos === 1) downbeats.push(t);
    }
  }
  return { beats, downbeats, beatsPerBar: maxPosition > 1 ? maxPosition : null };
}

function timesOf(list: unknown, scale = 1): number[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((v) => (isNum(v) ? v : v && typeof v === "object" ? (v as Record<string, unknown>).time ?? (v as Record<string, unknown>).time_sec ?? (v as Record<string, unknown>).sec : NaN))
    .filter(isNum)
    .map((t) => t * scale);
}

interface ParsedBeats {
  source: string;
  /** Audio-relative beat track (timelineOffsetSec not applied yet) — or a ready track for rereel format. */
  mood?: MoodLike;
  ready?: BeatTrack;
}

/** Normalizes supported beat files into a mood-like structure (audio seconds). */
export function parseBeatFile(filePath: string, format: BeatImportFormat = "auto"): ParsedBeats {
  const ext = extname(filePath).toLowerCase();
  const isText = format === "text" || (format === "auto" && [".txt", ".csv", ".tsv", ".lab", ".beats"].includes(ext));
  if (isText) {
    const parsed = parseTextBeats(readFileSync(filePath, "utf8"));
    return {
      source: "import:text",
      mood: {
        beats: parsed.beats,
        downbeats: parsed.downbeats.length ? parsed.downbeats : null,
        time_signature: parsed.beatsPerBar ? `${parsed.beatsPerBar}/4` : null,
      },
    };
  }
  const data = readJsonFile<unknown>(filePath);
  const obj = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;

  if ((format === "auto" || format === "samurai-rhythm") && obj?.format === "samurai.rhythm") {
    const beatTimes = Array.isArray(obj.beat_times) ? (obj.beat_times as Array<Record<string, unknown>>) : [];
    const bars = Array.isArray(obj.bars) ? (obj.bars as Array<Record<string, unknown>>) : [];
    const meter = (obj.meter ?? {}) as Record<string, unknown>;
    const confidence = (obj.confidence ?? {}) as Record<string, unknown>;
    const tempo = (obj.tempo ?? {}) as Record<string, unknown>;
    const downbeats = bars.length
      ? bars.map((b) => b.start_ms).filter(isNum).map((ms) => ms / 1000)
      : beatTimes.filter((b) => b.position === 1).map((b) => b.time_ms).filter(isNum).map((ms) => ms / 1000);
    return {
      source: "import:samurai.rhythm",
      mood: {
        beats: beatTimes.map((b) => b.time_ms).filter(isNum).map((ms) => ms / 1000),
        downbeats,
        bpm_measured: isNum(tempo.global_bpm) ? tempo.global_bpm : null,
        time_signature: isNum(meter.beats_per_bar) ? `${meter.beats_per_bar}/${isNum(meter.beat_unit) ? meter.beat_unit : 4}` : null,
        beat_confidence: isNum(confidence.overall) ? confidence.overall : null,
      },
    };
  }
  if ((format === "auto" || format === "rereel") && obj?.format === BEAT_TRACK_FORMAT) {
    return { source: String(obj.source ?? "import:rereel"), ready: obj as unknown as BeatTrack };
  }
  if (format === "auto" || format === "mood") {
    const structure = obj?.structure && typeof obj.structure === "object" ? (obj.structure as Record<string, unknown>) : null;
    const mood = (obj?.mood ?? structure?.mood) as MoodLike | undefined;
    if (mood && typeof mood === "object") return { source: "import:mood", mood };
    if (format === "mood" && obj && (Array.isArray(obj.beats) || isNum(obj.bpm_measured))) return { source: "import:mood", mood: obj as MoodLike };
  }
  if (format === "auto" || format === "json") {
    if (Array.isArray(data)) return { source: "import:json", mood: { beats: timesOf(data) } };
    if (obj) {
      const scale = obj.unit === "ms" ? 1 / 1000 : 1;
      const beats = timesOf(obj.beats ?? obj.beat_times, scale);
      if (beats.length) {
        const bpm = isNum(obj.bpm) ? obj.bpm : isNum(obj.tempo) ? obj.tempo : null;
        const perBar = isNum(obj.beats_per_bar) ? obj.beats_per_bar : isNum(obj.beatsPerBar) ? obj.beatsPerBar : null;
        return {
          source: "import:json",
          mood: {
            beats,
            downbeats: timesOf(obj.downbeats, scale),
            bpm_measured: bpm,
            time_signature: perBar ? `${perBar}/4` : typeof obj.time_signature === "string" ? obj.time_signature : null,
            beat_confidence: isNum(obj.confidence) ? obj.confidence : isNum(obj.beat_confidence) ? obj.beat_confidence : null,
          },
        };
      }
    }
  }
  throw new RereelError(`Unrecognized beat file: ${filePath} (supported: samurai.rhythm, rereel.beats, lyrics structure/mood, {beats:[...]}, JSON array, text)`, EXIT_USAGE);
}

export interface BeatsCommandResult {
  status: "written" | "dry_run";
  key: string;
  source: string;
  bpm: number;
  beatCount: number;
  downbeatCount: number;
  beatsPerBar: number;
  confidence: number | null;
  timelineOffsetSec: number;
  firstBeatSec: number | null;
  lastBeatSec: number | null;
  audio: string | null;
  warnings: string[];
}

function summarize(ctx: ReelContext, track: BeatTrack, cue: AudioCue, dryRun: boolean, extraWarnings: string[] = []): BeatsCommandResult {
  const warnings = [...cue.warnings, ...extraWarnings];
  if (track.beats.length < 2) warnings.push("too_few_beats: fewer than 2 beats inside the video; templates will fall back to idle");
  return {
    status: dryRun ? "dry_run" : "written",
    key: ctx.key,
    source: track.source,
    bpm: track.bpm,
    beatCount: track.beats.length,
    downbeatCount: track.downbeats?.length ?? 0,
    beatsPerBar: track.beatsPerBar ?? 4,
    confidence: track.confidence ?? null,
    timelineOffsetSec: track.timelineOffsetSec ?? 0,
    firstBeatSec: track.beats[0] ?? null,
    lastBeatSec: track.beats[track.beats.length - 1] ?? null,
    audio: cue.ref,
    warnings,
  };
}

export interface ImportBeatsOptions {
  reelDir: string;
  from: string;
  format?: BeatImportFormat;
  /** Audio the beats belong to (defaults to the first BGM cue). */
  audio?: string;
  /** Override the audio->timeline offset (timeline = audio + offset). */
  offsetSec?: number;
  dryRun?: boolean;
}

/** Imports beats from an external analyzer into props.json. */
export function importBeats(options: ImportBeatsOptions): BeatsCommandResult {
  const ctx = loadReel(options.reelDir);
  const parsed = parseBeatFile(resolve(options.from), options.format ?? "auto");
  const cue = resolveAudioCue(ctx, options.audio, options.offsetSec);
  let track: BeatTrack;
  if (parsed.ready) {
    track = { ...parsed.ready, beats: sanitizeBeats(parsed.ready.beats) ?? [], timelineOffsetSec: parsed.ready.timelineOffsetSec ?? 0 };
    if (options.offsetSec !== undefined) {
      const delta = options.offsetSec - (track.timelineOffsetSec ?? 0);
      track = {
        ...track,
        beats: track.beats.map((t) => roundTime(t + delta)),
        downbeats: track.downbeats ? track.downbeats.map((t) => roundTime(t + delta)) : null,
        timelineOffsetSec: options.offsetSec,
      };
    }
  } else {
    track = beatTrackFromMood(parsed.mood ?? {}, cue.timelineOffsetSec, parsed.source);
  }
  track = withAudio(clipToWindow(track, cue), cue, ctx.reelDir);
  if (!options.dryRun) writeTrack(ctx, track);
  return summarize(ctx, track, cue, options.dryRun ?? false);
}

export interface DetectBeatsOptions extends DetectOptions {
  reelDir: string;
  audio?: string;
  offsetSec?: number;
  dryRun?: boolean;
  /** Injected for tests. */
  loadEnvelopes?: (absPath: string) => AudioEnvelopes;
}

/** Detects beats from the BGM with the built-in tracker and stores them in props.json. */
export function detectBeats(options: DetectBeatsOptions): BeatsCommandResult & { detection: DetectResult["diagnostics"] } {
  const ctx = loadReel(options.reelDir);
  const cue = resolveAudioCue(ctx, options.audio, options.offsetSec);
  const envelopes = (options.loadEnvelopes ?? readAudioEnvelopes)(requireAudio(cue));
  const detected = detectBeatsFromEnvelopes(envelopes, options);
  const shift = (list: number[]) => list.map((t) => roundTime(t + cue.timelineOffsetSec));
  let track: BeatTrack = {
    format: BEAT_TRACK_FORMAT,
    version: 1,
    source: "detect",
    bpm: detected.bpm,
    beats: shift(detected.beats),
    downbeats: detected.downbeats ? shift(detected.downbeats) : null,
    beatsPerBar: detected.beatsPerBar,
    confidence: detected.confidence,
    timelineOffsetSec: cue.timelineOffsetSec,
  };
  track = withAudio(clipToWindow(track, cue), cue, ctx.reelDir);
  if (!options.dryRun) writeTrack(ctx, track);
  const warnings: string[] = [];
  if (detected.confidence < 0.5) warnings.push("low_confidence: built-in detection is unsure; consider `rereel beats import` from a dedicated analyzer");
  const down = detected.diagnostics.downbeat;
  if (down && (down.contrast === null || down.contrast < 1.3 || down.breaks > 2)) {
    warnings.push("downbeats_uncertain: built-in downbeats come from the low band only; import beats from a dedicated analyzer before snapping with --grid bar");
  }
  const [best, ...rest] = detected.diagnostics.tempoCandidates;
  const rival = best && rest.find((c) => c.score >= 0.6 && [2, 0.5].some((f) => Math.abs(c.bpm / best.bpm - f) < 0.04 * f));
  if (rival && !options.bpmHint) {
    warnings.push(`tempo_ambiguous: ${rival.bpm} BPM scored ${rival.score} against ${best.bpm}; if the felt tempo is ${rival.bpm}, re-run with --bpm-hint ${Math.round(rival.bpm)}`);
  }
  return { ...summarize(ctx, track, cue, options.dryRun ?? false, warnings), detection: detected.diagnostics };
}

export interface CheckBeatsOptions extends CheckOptions {
  reelDir: string;
  audio?: string;
  dryRun?: boolean;
  loadEnvelopes?: (absPath: string) => AudioEnvelopes;
}

/** Verifies the stored beat track against the audio; with `fix`, repairs it and gates beat motion. */
export function checkBeats(options: CheckBeatsOptions): Omit<CheckResult, "track"> & { key: string; audio: string; written: boolean } {
  const ctx = loadReel(options.reelDir);
  const value = ctx.props[ctx.key];
  if (!value || typeof value !== "object") throw new RereelError(`No beat track at props.${ctx.key}; run \`rereel beats import\` or \`rereel beats detect\` first`, EXIT_USAGE);
  const track = value as BeatTrack;
  const cue = resolveAudioCue(ctx, options.audio ?? track.audio?.path, track.timelineOffsetSec);
  const absPath = requireAudio(cue);
  const result = checkBeatTrack(track, (options.loadEnvelopes ?? readAudioEnvelopes)(absPath), options);
  const written = Boolean(options.fix && result.track && !options.dryRun);
  if (written) writeTrack(ctx, result.track!);
  const { track: _ignored, ...rest } = result;
  return { ...rest, warnings: [...cue.warnings, ...rest.warnings], key: ctx.key, audio: cue.ref!, written };
}

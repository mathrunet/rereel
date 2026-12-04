/**
 * Beat-sync runtime for Remotion templates (`@mathrunet/rereel/beat`).
 *
 * Dependency-free and browser-safe: import it from a Remotion composition and drive
 * flashes, scale pulses, or cut switches from the beat track stored in `props.beats`.
 *
 * ```ts
 * import { buildBeatGrid, beatStateAt } from "@mathrunet/rereel/beat";
 * const grid = buildBeatGrid(props.beats);
 * const frame = useCurrentFrame(); // top-level frame, NOT inside a <Sequence>
 * const { env, barPhase } = beatStateAt(frame / fps, grid, { fps });
 * ```
 *
 * All times are seconds on the video timeline (frame / fps). Inside a `<Sequence from={n}>`,
 * `useCurrentFrame()` is relative to the sequence, so add the sequence offset back before
 * calling these helpers; otherwise the beat phase resets at every cut.
 */

/** Format identifier written to `props.beats.format`. */
export const BEAT_TRACK_FORMAT = "rereel.beats";

/** Beat track stored in `props.json` (default key `beats`). Times are video-timeline seconds. */
export interface BeatTrack {
  format: typeof BEAT_TRACK_FORMAT;
  version: 1;
  /** Where the beats came from, e.g. "detect", "import:samurai.rhythm", "import:mood", "import:json", "import:text". */
  source: string;
  /** Tempo in beats per minute (median inter-beat interval when beats are present). */
  bpm: number;
  /** Beat times in ascending order (video-timeline seconds). */
  beats: number[];
  /** Bar starts (downbeats) in ascending order. Null when unknown. */
  downbeats?: number[] | null;
  /** Beats per bar (time-signature numerator). Defaults to 4. */
  beatsPerBar?: number;
  /** Beat-tracking confidence 0..1. Templates should disable beat motion below ~0.5. */
  confidence?: number | null;
  /** Video timeline seconds = audio seconds + timelineOffsetSec. */
  timelineOffsetSec?: number;
  /** Audio the beats were measured from (bundle-relative path + SHA-256). */
  audio?: { path?: string; sha256?: string } | null;
  /** Result of `rereel beats check --fix` (why beat motion was enabled or disabled). */
  gate?: BeatGate | null;
}

export interface BeatGate {
  enabled: boolean;
  reasons: string[];
  specBpm?: number | null;
  measuredBpm?: number | null;
  /** Confidence before the gate disabled beat motion. */
  confidenceRaw?: number | null;
}

export type BeatSource = "beats" | "bpm" | "fallback";

/** Beat grid used by every helper. Build it once per composition with {@link buildBeatGrid}. */
export interface BeatGrid {
  source: BeatSource;
  /** Beats per minute (median IBI when `beats` is present). */
  bpm: number;
  /** First beat time (origin of the evenly spaced grid). */
  offsetSec: number;
  /** All beat times, or null for an evenly spaced grid. */
  beats: number[] | null;
  /** First downbeat, or null when unknown (the first beat is then treated as a downbeat). */
  downbeatOffsetSec: number | null;
  beatsPerBar: number;
  confidence: number | null;
}

/** Beat state at one instant. Effects only need this. */
export interface BeatState {
  /** Jumps to 1 on each beat and decays exponentially (0..1). */
  env: number;
  /** Phase within the beat, 0 at the beat (0..1). */
  phase: number;
  /** Index of the most recent beat (negative before the first beat). */
  index: number;
  /** Phase within the bar, 0 at the downbeat (0..1). */
  barPhase: number;
  /** Bar counter (use it as a seed for per-bar variations). */
  bar: number;
  beatsPerBar: number;
}

export interface BeatEnvelopeOptions {
  /** Seconds before each beat at which the envelope already reads 1 (default half a frame). */
  attackSec?: number;
  /** Frame rate used for the default attack (default 30). */
  fps?: number;
  /** Exponential decay time constant (default 0.18, capped at 0.6 × IBI). */
  decaySec?: number;
}

export type SnapGrid = "beat" | "half" | "bar";

export interface SnapOptions {
  grid?: SnapGrid;
  /** Do not move further than this (default Infinity). */
  maxShiftSec?: number;
  /** When set, the snapped time is rounded to the nearest frame. */
  fps?: number;
}

const DEFAULT_BEATS_PER_BAR = 4;
const DEFAULT_ENVELOPE_FPS = 30;
/** Below this confidence, {@link beatMotionEnabled} returns false. */
export const BEAT_MOTION_MIN_CONFIDENCE = 0.5;

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Sorted, finite, de-duplicated beat list; null when fewer than 2 beats. */
export function sanitizeBeats(beats: unknown): number[] | null {
  if (!Array.isArray(beats)) return null;
  const list = beats.filter(isFiniteNumber).sort((a, b) => a - b);
  const unique: number[] = [];
  for (const b of list) {
    if (unique.length === 0 || b - unique[unique.length - 1] > 1e-6) unique.push(b);
  }
  return unique.length >= 2 ? unique : null;
}

export function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Tempo (BPM) from the median inter-beat interval. */
export function bpmFromBeats(beats: number[]): number {
  const intervals: number[] = [];
  for (let i = 1; i < beats.length; i++) intervals.push(beats[i] - beats[i - 1]);
  const ibi = medianOf(intervals);
  return ibi > 0 ? 60 / ibi : 0;
}

/** Parses a time signature ("3/4" -> 3). Falls back to 4. */
export function parseBeatsPerBar(timeSignature: string | null | undefined): number {
  const m = timeSignature ? /^\s*(\d+)\s*\/\s*\d+\s*$/u.exec(timeSignature) : null;
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_BEATS_PER_BAR;
}

/**
 * Builds a beat grid from a beat track. Accepts `props.beats` as-is (null/undefined allowed).
 * Priority: beats (2+) -> bpm (+ first beat) -> fallbackBpm.
 */
export function buildBeatGrid(track: Partial<BeatTrack> | null | undefined, fallbackBpm = 120): BeatGrid {
  const beatsPerBar = isFiniteNumber(track?.beatsPerBar) && track!.beatsPerBar! > 0 ? Math.round(track!.beatsPerBar!) : DEFAULT_BEATS_PER_BAR;
  const downbeats = sanitizeBeats(track?.downbeats) ?? (Array.isArray(track?.downbeats) ? track!.downbeats!.filter(isFiniteNumber) : []);
  const downbeatOffsetSec = downbeats.length > 0 ? downbeats[0] : null;
  const confidence = isFiniteNumber(track?.confidence) ? track!.confidence! : null;
  const beats = sanitizeBeats(track?.beats);
  if (beats) {
    return { source: "beats", bpm: bpmFromBeats(beats), offsetSec: beats[0], beats, downbeatOffsetSec, beatsPerBar, confidence };
  }
  if (isFiniteNumber(track?.bpm) && track!.bpm! > 0) {
    const first = Array.isArray(track?.beats) && isFiniteNumber(track!.beats![0]) ? track!.beats![0] : downbeatOffsetSec ?? 0;
    return { source: "bpm", bpm: track!.bpm!, offsetSec: first, beats: null, downbeatOffsetSec, beatsPerBar, confidence };
  }
  return { source: "fallback", bpm: fallbackBpm > 0 ? fallbackBpm : 120, offsetSec: 0, beats: null, downbeatOffsetSec, beatsPerBar, confidence };
}

/** Inter-beat interval in seconds. */
export const beatIntervalSec = (grid: BeatGrid): number => 60 / grid.bpm;

function upperBeatIndex(beats: number[], sec: number): number {
  let lo = 0;
  let hi = beats.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] <= sec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** Time of beat `index`. Outside the beat list, extrapolates with the median IBI. */
export function beatTimeAt(index: number, grid: BeatGrid): number {
  const ibi = beatIntervalSec(grid);
  const beats = grid.beats;
  if (!beats) return grid.offsetSec + index * ibi;
  if (index < 0) return beats[0] + index * ibi;
  if (index >= beats.length) return beats[beats.length - 1] + (index - (beats.length - 1)) * ibi;
  return beats[index];
}

/** Index of the last beat at or before `sec` (extrapolated outside the beat list). */
export function beatIndexAt(sec: number, grid: BeatGrid): number {
  const ibi = beatIntervalSec(grid);
  const beats = grid.beats;
  if (!beats) return Math.floor((sec - grid.offsetSec) / ibi + 1e-9);
  if (sec < beats[0]) return Math.floor((sec - beats[0]) / ibi);
  const last = beats.length - 1;
  if (sec >= beats[last]) return last + Math.floor((sec - beats[last]) / ibi + 1e-9);
  return upperBeatIndex(beats, sec);
}

/** Phase within the beat (0 at the beat, 0..1). */
export function beatPhaseAt(sec: number, grid: BeatGrid): number {
  const index = beatIndexAt(sec, grid);
  const start = beatTimeAt(index, grid);
  const span = beatTimeAt(index + 1, grid) - start;
  if (!(span > 0)) return 0;
  return Math.max(0, Math.min(1, (sec - start) / span));
}

/** Distance in seconds to the nearest beat. */
export function nearestBeatDistance(sec: number, grid: BeatGrid): number {
  const index = beatIndexAt(sec, grid);
  return Math.min(Math.abs(sec - beatTimeAt(index, grid)), Math.abs(beatTimeAt(index + 1, grid) - sec));
}

/**
 * Beat envelope 0..1: 1 on the beat, then exp(-(t - beat) / decay).
 * It already reads 1 `attackSec` before the next beat (half a frame by default), so when sampled per frame,
 * the frame nearest to the beat peaks instead of the frame after it (which would flash half a frame late).
 */
export function beatEnvelope(sec: number, grid: BeatGrid, options: BeatEnvelopeOptions = {}): number {
  const ibi = beatIntervalSec(grid);
  const fps = isFiniteNumber(options.fps) && options.fps > 0 ? options.fps : DEFAULT_ENVELOPE_FPS;
  const attack = Math.max(0, options.attackSec ?? 0.5 / fps);
  const decay = Math.max(1e-3, Math.min(options.decaySec ?? 0.18, ibi * 0.6));
  const index = beatIndexAt(sec, grid);
  const untilNext = Math.max(0, beatTimeAt(index + 1, grid) - sec);
  if (attack > 0 && untilNext < attack) return 1;
  return Math.exp(-Math.max(0, sec - beatTimeAt(index, grid)) / decay);
}

/** Index of the beat nearest to `sec`. */
export function nearestBeatIndex(sec: number, grid: BeatGrid): number {
  const index = beatIndexAt(sec, grid);
  return Math.abs(beatTimeAt(index + 1, grid) - sec) < Math.abs(sec - beatTimeAt(index, grid)) ? index + 1 : index;
}

/** Index of the beat treated as the first downbeat (the first beat when downbeats are unknown). */
function downbeatIndex(grid: BeatGrid): number {
  return grid.downbeatOffsetSec !== null ? nearestBeatIndex(grid.downbeatOffsetSec, grid) : 0;
}

/** Phase within the bar (0 at the downbeat, 0..1). Without downbeats, the first beat is a downbeat. */
export function barPhaseAt(sec: number, grid: BeatGrid): number {
  const perBar = grid.beatsPerBar > 0 ? grid.beatsPerBar : DEFAULT_BEATS_PER_BAR;
  const rel = ((((beatIndexAt(sec, grid) - downbeatIndex(grid)) % perBar) + perBar) % perBar) + beatPhaseAt(sec, grid);
  return rel / perBar;
}

/** Bar counter at `sec` (0 for the bar starting at the first downbeat). */
export function barIndexAt(sec: number, grid: BeatGrid): number {
  const perBar = grid.beatsPerBar > 0 ? grid.beatsPerBar : DEFAULT_BEATS_PER_BAR;
  return Math.floor((beatIndexAt(sec, grid) - downbeatIndex(grid)) / perBar);
}

/** Resting state used outside the music (intro silence, tail, end card) or when beats are disabled. */
export const IDLE_BEAT: BeatState = { env: 0, phase: 0, index: 0, barPhase: 0, bar: 0, beatsPerBar: DEFAULT_BEATS_PER_BAR };

/**
 * Whether beat effects should run at `sec`. With a measured beat list, only between the first beat
 * and one beat after the last one, so extrapolated beats never pulse over silence or the end card.
 * Evenly spaced grids have no known extent and are always active.
 */
export function beatActiveAt(sec: number, grid: BeatGrid, envelope: BeatEnvelopeOptions = {}): boolean {
  const beats = grid.beats;
  if (!beats || beats.length === 0) return grid.source !== "fallback";
  const fps = isFiniteNumber(envelope.fps) && envelope.fps > 0 ? envelope.fps : DEFAULT_ENVELOPE_FPS;
  const attack = Math.max(0, envelope.attackSec ?? 0.5 / fps);
  return sec >= beats[0] - attack && sec < beats[beats.length - 1] + beatIntervalSec(grid) - attack;
}

/** Full beat state at `sec`; {@link IDLE_BEAT} outside the music. */
export function beatStateAt(sec: number, grid: BeatGrid, envelope?: BeatEnvelopeOptions): BeatState {
  if (!beatActiveAt(sec, grid, envelope)) return { ...IDLE_BEAT, beatsPerBar: grid.beatsPerBar };
  return {
    env: beatEnvelope(sec, grid, envelope),
    phase: beatPhaseAt(sec, grid),
    index: beatIndexAt(sec, grid),
    barPhase: barPhaseAt(sec, grid),
    bar: barIndexAt(sec, grid),
    beatsPerBar: grid.beatsPerBar,
  };
}

/**
 * Whether beat-driven motion should be shown at all: requires real beats or a BPM, and a confidence
 * of at least `minConfidence` when known (`rereel beats check --fix` sets confidence 0 for unreliable tracks).
 */
export function beatMotionEnabled(grid: BeatGrid, minConfidence = BEAT_MOTION_MIN_CONFIDENCE): boolean {
  if (grid.source === "fallback") return false;
  return grid.confidence === null || grid.confidence >= minConfidence;
}

/** Times of the snap targets for a grid ("beat", "half" = beats + midpoints, "bar" = downbeats). */
export function snapTargets(grid: BeatGrid, kind: SnapGrid, fromSec: number, toSec: number): number[] {
  const out: number[] = [];
  const first = beatIndexAt(fromSec, grid) - 1;
  const last = beatIndexAt(toSec, grid) + 1;
  const perBar = grid.beatsPerBar > 0 ? grid.beatsPerBar : DEFAULT_BEATS_PER_BAR;
  const down = downbeatIndex(grid);
  for (let i = first; i <= last; i++) {
    const t = beatTimeAt(i, grid);
    if (kind === "bar") {
      if ((((i - down) % perBar) + perBar) % perBar === 0) out.push(t);
      continue;
    }
    out.push(t);
    if (kind === "half") out.push((t + beatTimeAt(i + 1, grid)) / 2);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Snaps `sec` to the nearest beat / half beat / downbeat. Returns `sec` unchanged when the nearest
 * target is further than `maxShiftSec` or outside the measured beat range.
 */
export function snapToBeat(sec: number, grid: BeatGrid, options: SnapOptions = {}): number {
  const kind = options.grid ?? "beat";
  const maxShift = options.maxShiftSec ?? Infinity;
  if (grid.source === "fallback") return sec;
  const span = beatIntervalSec(grid) * (kind === "bar" ? grid.beatsPerBar + 1 : 2);
  let best = sec;
  let bestDist = Infinity;
  for (const t of snapTargets(grid, kind, sec - span, sec + span)) {
    const target = options.fps && options.fps > 0 ? Math.round(t * options.fps) / options.fps : t;
    const dist = Math.abs(target - sec);
    if (dist < bestDist) {
      best = target;
      bestDist = dist;
    }
  }
  if (bestDist > maxShift + 1e-9) return sec;
  if (grid.beats) {
    const ibi = beatIntervalSec(grid);
    const lo = grid.beats[0] - ibi / 2;
    const hi = grid.beats[grid.beats.length - 1] + ibi / 2;
    if (best < lo || best > hi) return sec;
  }
  return best;
}

/** Minimal subset of a Samurai lyrics `mood` (or any structure with these keys). */
export interface MoodLike {
  bpm?: number | null;
  bpm_measured?: number | null;
  beat_offset_sec?: number | null;
  beats?: number[] | null;
  downbeats?: number[] | null;
  downbeat_offset_sec?: number | null;
  time_signature?: string | null;
  beat_confidence?: number | null;
}

/** Converts a Samurai lyrics `mood` (song-relative seconds) to a beat track on the video timeline. */
export function beatTrackFromMood(mood: MoodLike, timelineOffsetSec = 0, source = "import:mood"): BeatTrack {
  const shift = (list: number[]) => list.map((t) => roundTime(t + timelineOffsetSec));
  const beats = sanitizeBeats(mood.beats) ?? [];
  let downbeats = sanitizeBeats(mood.downbeats) ?? (Array.isArray(mood.downbeats) ? mood.downbeats.filter(isFiniteNumber) : []);
  if (downbeats.length === 0 && isFiniteNumber(mood.downbeat_offset_sec)) downbeats = [mood.downbeat_offset_sec];
  const bpm = beats.length >= 2
    ? bpmFromBeats(beats)
    : isFiniteNumber(mood.bpm_measured) && mood.bpm_measured > 0 ? mood.bpm_measured : isFiniteNumber(mood.bpm) ? mood.bpm : 0;
  const synthesized = beats.length < 2 && bpm > 0 && isFiniteNumber(mood.beat_offset_sec) ? [mood.beat_offset_sec] : beats;
  return {
    format: BEAT_TRACK_FORMAT,
    version: 1,
    source,
    bpm: roundBpm(bpm),
    beats: shift(synthesized),
    downbeats: downbeats.length ? shift(downbeats) : null,
    beatsPerBar: parseBeatsPerBar(mood.time_signature),
    confidence: isFiniteNumber(mood.beat_confidence) ? mood.beat_confidence : null,
    timelineOffsetSec: timelineOffsetSec,
  };
}

/** Rounds a time to 0.1 ms (keeps props.json diffs small and deterministic). */
export const roundTime = (sec: number): number => Math.round(sec * 10000) / 10000;
export const roundBpm = (bpm: number): number => Math.round(bpm * 1000) / 1000;

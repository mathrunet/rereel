/**
 * Beat-track verification against the audio.
 *
 * Beat trackers can lock onto the off-beat for a stretch (e.g. a chorus) while reporting high
 * confidence. Local tempo drifts, so an even grid cannot detect that. Instead we compare onset
 * strength at each beat with the point halfway to the next beat over a sliding 2-bar window, and
 * flag runs where the halfway point is clearly stronger (a phase slip). `fixPhaseSlips` moves those
 * beats by half a beat.
 *
 * The slip test only looks at onset strength in the full mix. On songs with off-beat bass or
 * kicks it can disagree with stem-based analyzers (e.g. Demucs drum tracking), and the onsets alone
 * cannot tell which one is right. It is therefore reported as a warning and only applied with
 * `fixSlips`; the gate disables beat motion only for missing beats, a tempo that disagrees with the
 * spec BPM, or a low tracker confidence.
 */
import { type AudioEnvelopes, type OnsetEnvelope, strengthAt } from "./audio.js";
import { BEAT_MOTION_MIN_CONFIDENCE, type BeatGate, type BeatTrack, bpmFromBeats, medianOf, roundBpm, roundTime } from "./runtime.js";

/** Beats on each side used for the sliding window (2 × 4 = 2 bars). */
const HALF_WINDOW = 4;
/** On-beat / half-beat onset ratio below which a beat counts as slipped (half-beat ~1.33× stronger). */
const SLIP_RATIO = 0.75;
/** Minimum consecutive slipped beats to report a slip (filters single syncopations). */
const SLIP_MIN_RUN = 4;
/** Windows quieter than this fraction of the median are not judged. */
const QUIET_RATIO = 0.2;
const MIN_BEATS = 2 * HALF_WINDOW + 1;
/** Allowed tempo mismatch between the spec BPM and the measured BPM (×1, ×2, ×½). */
const BPM_TOLERANCE = 0.04;
const TEMPO_FACTORS = [1, 2, 0.5];
/** Low-band contrast needed before moving downbeats from acoustics alone. */
const DOWNBEAT_MIN_CONTRAST = 1.3;

const round3 = (v: number) => Math.round(v * 1000) / 1000;

export interface PhaseSlip {
  startSec: number;
  endSec: number;
  beats: number;
  onsetRatio: number;
}

export interface BeatAnalysis {
  status: "ok" | "slipped" | "no_beats";
  beatCount: number;
  medianOnsetRatio: number | null;
  phaseSlips: PhaseSlip[];
  slippedIndices: number[];
}

/** For each beat, on-beat / half-beat onset ratio over a sliding 2-bar window (null in quiet passages). */
export function beatPhaseRatios(beats: number[], envelope: OnsetEnvelope): Array<number | null> {
  const onBeat = beats.map((t) => strengthAt(envelope, t));
  const offBeat = beats.map((t, i) => {
    const next = i + 1 < beats.length ? beats[i + 1] : t + (t - beats[i - 1]);
    return strengthAt(envelope, (t + next) / 2);
  });
  const windows = beats.map((_, i) => {
    const lo = Math.max(0, Math.min(i - HALF_WINDOW, beats.length - 2 * HALF_WINDOW));
    const hi = Math.min(beats.length, lo + 2 * HALF_WINDOW);
    let on = 0;
    let off = 0;
    for (let k = lo; k < hi; k++) {
      on += onBeat[k];
      off += offBeat[k];
    }
    return { on, off };
  });
  const typical = medianOf(windows.map((w) => w.on + w.off));
  return windows.map((w) => (w.on + w.off < typical * QUIET_RATIO ? null : w.on / (w.off || 1e-9)));
}

/** Finds phase slips among `beats` (audio seconds) within [from, to]. */
export function analyzeBeats(beatsInput: number[], envelope: OnsetEnvelope, range: { from?: number; to?: number } = {}): BeatAnalysis {
  const from = range.from ?? -Infinity;
  const to = range.to ?? Infinity;
  const beats = beatsInput.filter(Number.isFinite).sort((a, b) => a - b);
  if (beats.length < MIN_BEATS) {
    return { status: "no_beats", beatCount: beats.length, medianOnsetRatio: null, phaseSlips: [], slippedIndices: [] };
  }
  const ratios = beatPhaseRatios(beats, envelope);
  const inRange = beats.map((t) => t >= from && t <= to);
  const slipped = ratios.map((r, i) => inRange[i] && r !== null && r < SLIP_RATIO);
  const slips: PhaseSlip[] = [];
  const slippedIndices: number[] = [];
  for (let i = 0; i < beats.length;) {
    if (!slipped[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < beats.length && slipped[j]) j++;
    if (j - i >= SLIP_MIN_RUN) {
      slips.push({ startSec: beats[i], endSec: beats[j - 1], beats: j - i, onsetRatio: round3(medianOf(ratios.slice(i, j) as number[])) });
      for (let k = i; k < j; k++) slippedIndices.push(k);
    }
    i = j;
  }
  const checked = ratios.filter((r, i): r is number => inRange[i] && r !== null);
  return {
    status: slips.length ? "slipped" : "ok",
    beatCount: inRange.filter(Boolean).length,
    medianOnsetRatio: checked.length ? round3(medianOf(checked)) : null,
    phaseSlips: slips,
    slippedIndices,
  };
}

function nearestIndex(beats: number[], sec: number): number {
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] < sec) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && Math.abs(beats[lo - 1] - sec) <= Math.abs(beats[lo] - sec) ? lo - 1 : lo;
}

/** Moves slipped beats halfway to the next beat. Downbeats follow their beats. Times are audio seconds. */
export function fixPhaseSlips(beatsInput: number[], downbeats: number[] | null, analysis: BeatAnalysis): { beats: number[]; downbeats: number[] | null } {
  const beats = beatsInput.filter(Number.isFinite).sort((a, b) => a - b);
  const shift = new Set(analysis.slippedIndices);
  const fixed = beats.map((t, i) => {
    if (!shift.has(i)) return t;
    const next = i + 1 < beats.length ? beats[i + 1] : t + (t - beats[i - 1]);
    return roundTime((t + next) / 2);
  });
  const fixedDown = downbeats
    ? [...new Set(downbeats.filter(Number.isFinite).map((t) => fixed[nearestIndex(beats, t)]))].sort((a, b) => a - b)
    : null;
  return { beats: fixed, downbeats: fixedDown };
}

/** Whether the measured BPM (×1, ×2, ×½) agrees with the spec BPM within ±4%. */
export function bpmAgreement(specBpm: number | null | undefined, measuredBpm: number | null | undefined) {
  if (!(specBpm && specBpm > 0) || !(measuredBpm && measuredBpm > 0)) return { matched: false, ratio: null as number | null, tempoFactor: null as number | null };
  const [best] = TEMPO_FACTORS.map((f) => ({ f, ratio: (measuredBpm * f) / specBpm })).sort((a, b) => Math.abs(a.ratio - 1) - Math.abs(b.ratio - 1));
  return { matched: Math.abs(best.ratio - 1) <= BPM_TOLERANCE, ratio: round3(best.ratio), tempoFactor: best.f };
}

export interface DownbeatPhase {
  status: "ok" | "shifted" | "insufficient" | "no_beats";
  /** Current position of the strongest low-band bar position (0 = current downbeats are right). */
  bestPosition: number | null;
  /** Strongest / second-strongest mean low-band onset. */
  contrast: number | null;
  lowOnsetMean: number[];
}

/**
 * Estimates whether downbeats sit on the bar position with the strongest kick/bass.
 * Positions 1 and 3 of a 4/4 bar are often close; only a clear contrast (≥1.3) counts as shifted.
 */
export function estimateDownbeatPhase(beats: number[], downbeats: number[] | null, beatsPerBar: number, low: OnsetEnvelope): DownbeatPhase {
  if (beats.length < beatsPerBar * 2) return { status: "no_beats", bestPosition: null, contrast: null, lowOnsetMean: [] };
  const downIndex = downbeats && downbeats.length ? nearestIndex(beats, downbeats[0]) : 0;
  const sum = new Array<number>(beatsPerBar).fill(0);
  const count = new Array<number>(beatsPerBar).fill(0);
  beats.forEach((t, i) => {
    const p = (((i - downIndex) % beatsPerBar) + beatsPerBar) % beatsPerBar;
    sum[p] += strengthAt(low, t);
    count[p]++;
  });
  const mean = sum.map((s, p) => (count[p] ? s / count[p] : 0));
  const order = mean.map((m, p) => ({ m, p })).sort((a, b) => b.m - a.m);
  const contrast = order[1] && order[1].m > 0 ? round3(order[0].m / order[1].m) : null;
  const bestPosition = order[0].p;
  const clear = contrast !== null && contrast >= DOWNBEAT_MIN_CONTRAST;
  return {
    status: bestPosition === 0 ? "ok" : clear ? "shifted" : "insufficient",
    bestPosition,
    contrast,
    lowOnsetMean: mean.map(round3),
  };
}

/** Rebuilds downbeats so that bar position `shift` becomes the new downbeat. */
export function shiftDownbeats(beats: number[], downbeats: number[] | null, beatsPerBar: number, shift: number): number[] {
  const downIndex = downbeats && downbeats.length ? nearestIndex(beats, downbeats[0]) : 0;
  const first = (((downIndex + shift) % beatsPerBar) + beatsPerBar) % beatsPerBar;
  const out: number[] = [];
  for (let i = first; i < beats.length; i += beatsPerBar) out.push(beats[i]);
  return out;
}

export interface CheckOptions {
  /** Expected BPM (from the music spec). When given, the measured tempo must agree (×1/×2/×½ ±4%). */
  specBpm?: number;
  /** Only judge beats in this video-timeline range. */
  from?: number;
  to?: number;
  /** Apply fixes (clearly shifted downbeats) and gate beat motion. */
  fix?: boolean;
  /** With `fix`, also move beats inside detected phase slips by half a beat (verify with `rereel still`). */
  fixSlips?: boolean;
}

export interface CheckResult {
  status: "ok" | "slipped" | "no_beats";
  analysis: Omit<BeatAnalysis, "slippedIndices">;
  downbeatPhase: DownbeatPhase;
  warnings: string[];
  /** Present when `fix` was requested. */
  fixed?: { shiftedBeats: number; downbeatShift: number; after: Omit<BeatAnalysis, "slippedIndices"> };
  gate?: BeatGate;
  /** Updated track (only when `fix` was requested). */
  track?: BeatTrack;
}

const strip = ({ slippedIndices: _ignored, ...rest }: BeatAnalysis) => rest;

/**
 * Checks a beat track against audio envelopes. Track times are video-timeline seconds; they are
 * converted to audio seconds with `timelineOffsetSec`.
 */
export function checkBeatTrack(track: BeatTrack, envelopes: AudioEnvelopes, options: CheckOptions = {}): CheckResult {
  const offset = track.timelineOffsetSec ?? 0;
  const toAudio = (list: number[]) => list.map((t) => t - offset);
  const toTimeline = (list: number[]) => list.map((t) => roundTime(t + offset));
  const beatsPerBar = track.beatsPerBar && track.beatsPerBar > 0 ? track.beatsPerBar : 4;
  const range = {
    from: options.from !== undefined ? options.from - offset : undefined,
    to: options.to !== undefined ? options.to - offset : undefined,
  };
  const beats = toAudio(track.beats ?? []).sort((a, b) => a - b);
  const downbeats = track.downbeats ? toAudio(track.downbeats) : null;
  const before = analyzeBeats(beats, envelopes.energy, range);
  const phaseBefore = estimateDownbeatPhase(beats, downbeats, beatsPerBar, envelopes.low);
  const warnings: string[] = [];
  if (before.status === "slipped") warnings.push("phase_slips_suspected");
  if (phaseBefore.status === "shifted") warnings.push("downbeat_phase_shifted");
  if (!options.fix) {
    return { status: before.status, analysis: strip(before), downbeatPhase: phaseBefore, warnings };
  }

  let nextBeats = beats;
  let nextDown = downbeats;
  let after = before;
  let shiftedBeats = 0;
  if (before.status === "slipped" && options.fixSlips) {
    const fixed = fixPhaseSlips(beats, downbeats, before);
    nextBeats = fixed.beats;
    nextDown = fixed.downbeats;
    shiftedBeats = before.slippedIndices.length;
    after = analyzeBeats(nextBeats, envelopes.energy, range);
  }
  const phase = estimateDownbeatPhase(nextBeats, nextDown, beatsPerBar, envelopes.low);
  let downbeatShift = 0;
  if (phase.status === "shifted" && phase.bestPosition !== null) {
    nextDown = shiftDownbeats(nextBeats, nextDown, beatsPerBar, phase.bestPosition);
    downbeatShift = phase.bestPosition;
  }

  const measuredBpm = nextBeats.length >= 2 ? roundBpm(bpmFromBeats(nextBeats)) : null;
  const agreement = bpmAgreement(options.specBpm, measuredBpm);
  const reasons: string[] = [];
  if (after.status === "no_beats") reasons.push("no_beats");
  if (options.specBpm && options.specBpm > 0 && measuredBpm !== null && !agreement.matched) reasons.push("bpm_mismatch");
  const priorConfidence = track.gate?.enabled === false ? track.gate.confidenceRaw ?? null : track.confidence ?? null;
  if (priorConfidence !== null && priorConfidence < BEAT_MOTION_MIN_CONFIDENCE) reasons.push("low_confidence");
  const gate: BeatGate = {
    enabled: reasons.length === 0,
    reasons,
    specBpm: options.specBpm ?? null,
    measuredBpm,
    confidenceRaw: priorConfidence,
  };
  const updated: BeatTrack = {
    ...track,
    bpm: measuredBpm ?? track.bpm,
    beats: toTimeline(nextBeats),
    downbeats: nextDown ? toTimeline(nextDown) : null,
    // Disable beat motion for untrusted tracks (templates check confidence); restore it when the gate passes.
    confidence: gate.enabled ? priorConfidence : 0,
    gate,
  };
  return {
    status: after.status,
    analysis: strip(before),
    downbeatPhase: phase,
    warnings,
    fixed: { shiftedBeats, downbeatShift, after: strip(after) },
    gate,
    track: updated,
  };
}

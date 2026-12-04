/**
 * Built-in beat tracker (no Python): spectral-flux onset envelope -> autocorrelation tempo
 * estimate -> dynamic-programming beat tracking (Ellis 2007) -> low-band downbeat estimate.
 *
 * Good enough for steady pop/EDM/rock with clear drums. For rubato, sparse, or heavily
 * syncopated music, import beats from a dedicated analyzer instead (`rereel beats import`).
 */
import { type AudioEnvelopes, type OnsetEnvelope, strengthAt } from "./audio.js";
import { medianOf } from "./runtime.js";

export interface DetectOptions {
  /** Expected tempo. Narrows the tempo prior around it (double/half tempo still allowed). */
  bpmHint?: number;
  /** Tempo search range (default 60..200 BPM). */
  minBpm?: number;
  maxBpm?: number;
  /** Beats per bar used for downbeat estimation (default 4). */
  beatsPerBar?: number;
  /**
   * DP tightness: how strongly beats keep the estimated period (default 1000). Measured on four
   * full songs against Demucs-based reference beats, F-measure (±70 ms) was 0.74–0.89 at 100,
   * 0.77–0.98 at 1000, and dropped again at 3000. Lower it (e.g. 100–300) for live or rubato music.
   */
  tightness?: number;
}

export interface DetectResult {
  bpm: number;
  /** Beat times in audio seconds. */
  beats: number[];
  /** Downbeats in audio seconds (null when there are too few beats). */
  downbeats: number[] | null;
  beatsPerBar: number;
  /** Beat confidence 0..1 (on-beat vs off-beat onset contrast). */
  confidence: number;
  /** Diagnostics for agents. */
  diagnostics: {
    tempoCandidates: Array<{ bpm: number; score: number }>;
    onOffRatio: number;
    /** `breaks` counts places where the bar cycle was re-aligned (dropped/inserted beats, odd bars). */
    downbeat: { position: number; contrast: number | null; breaks: number; lowOnsetMean: number[] } | null;
  };
}

const DEFAULT_MIN_BPM = 60;
const DEFAULT_MAX_BPM = 200;
const PRIOR_CENTER_BPM = 120;
const PRIOR_SIGMA_OCTAVES = 1.0;
const HINT_SIGMA_OCTAVES = 0.2;
const DEFAULT_TIGHTNESS = 1000;

const round3 = (v: number) => Math.round(v * 1000) / 1000;
const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** Removes slow trends (moving average over ±halfWin) and scales to unit standard deviation. */
export function normalizeOnset(values: Float64Array, halfWin: number): Float64Array {
  const n = values.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + values[i];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - halfWin);
    const hi = Math.min(n, i + halfWin + 1);
    out[i] = Math.max(0, values[i] - (prefix[hi] - prefix[lo]) / (hi - lo));
  }
  let sq = 0;
  for (let i = 0; i < n; i++) sq += out[i] * out[i];
  const std = Math.sqrt(sq / Math.max(1, n)) || 1;
  for (let i = 0; i < n; i++) out[i] /= std;
  return out;
}

function autocorrelation(o: Float64Array, maxLag: number): Float64Array {
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let sum = 0;
    for (let t = lag; t < o.length; t++) sum += o[t] * o[t - lag];
    ac[lag] = sum / Math.max(1, o.length - lag);
  }
  return ac;
}

/** Estimates the beat period (in envelope frames, fractional) and returns ranked tempo candidates. */
export function estimateTempo(o: Float64Array, frameSec: number, options: DetectOptions = {}) {
  const minBpm = options.minBpm ?? DEFAULT_MIN_BPM;
  const maxBpm = options.maxBpm ?? DEFAULT_MAX_BPM;
  const minLag = Math.max(2, Math.floor(60 / maxBpm / frameSec));
  const maxLag = Math.ceil(60 / minBpm / frameSec);
  const ac = autocorrelation(o, 2 * maxLag + 2);
  const center = options.bpmHint && options.bpmHint > 0 ? options.bpmHint : PRIOR_CENTER_BPM;
  const sigma = options.bpmHint && options.bpmHint > 0 ? HINT_SIGMA_OCTAVES : PRIOR_SIGMA_OCTAVES;
  const scores: Array<{ lag: number; score: number }> = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = 60 / (lag * frameSec);
    let prior = Math.exp(-0.5 * (Math.log2(bpm / center) / sigma) ** 2);
    if (options.bpmHint && options.bpmHint > 0) {
      // Double/half of the hint remain possible (trackers often disagree on the metrical level).
      for (const f of [2, 0.5]) prior = Math.max(prior, 0.5 * Math.exp(-0.5 * (Math.log2(bpm / (center * f)) / sigma) ** 2));
    }
    // Harmonic enhancement: a true beat period also correlates at twice the lag (bars, half notes).
    const score = prior * (ac[lag] + 0.5 * ac[2 * lag] + 0.25 * (ac[2 * lag - 1] + ac[2 * lag + 1]) / 2);
    scores.push({ lag, score });
  }
  const peaks = scores.filter((s, i) => (i === 0 || s.score >= scores[i - 1].score) && (i === scores.length - 1 || s.score >= scores[i + 1].score));
  peaks.sort((a, b) => b.score - a.score);
  const best = peaks[0] ?? scores[0];
  // Parabolic interpolation for a fractional period.
  const idx = scores.findIndex((s) => s.lag === best.lag);
  let period = best.lag;
  if (idx > 0 && idx < scores.length - 1) {
    const a = scores[idx - 1].score;
    const b = scores[idx].score;
    const c = scores[idx + 1].score;
    const denom = a - 2 * b + c;
    if (denom < 0) period += Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom));
  }
  const top = peaks[0]?.score || 1;
  return {
    period,
    candidates: peaks.slice(0, 5).map((p) => ({ bpm: round3(60 / (p.lag * frameSec)), score: round3(p.score / top) })),
  };
}

/** Dynamic-programming beat tracker. Returns beat positions in envelope frames. */
export function trackBeats(o: Float64Array, period: number, tightness = DEFAULT_TIGHTNESS): number[] {
  const n = o.length;
  if (n === 0 || !(period > 0)) return [];
  // Local score: onset smoothed with a Gaussian of std period/32.
  const std = Math.max(1, period / 32);
  const half = Math.ceil(period);
  const kernel: number[] = [];
  for (let k = -half; k <= half; k++) kernel.push(Math.exp(-0.5 * (k / std) ** 2));
  const local = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    let sum = 0;
    for (let k = -half; k <= half; k++) {
      const j = t + k;
      if (j >= 0 && j < n) sum += o[j] * kernel[k + half];
    }
    local[t] = sum;
  }
  const cum = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const lo = Math.round(period / 2);
  const hi = Math.round(2 * period);
  let maxLocal = 0;
  for (let t = 0; t < n; t++) maxLocal = Math.max(maxLocal, local[t]);
  let started = false;
  for (let t = 0; t < n; t++) {
    let best = -Infinity;
    let arg = -1;
    for (let tau = t - hi; tau <= t - lo; tau++) {
      if (tau < 0) continue;
      const score = cum[tau] - tightness * Math.log((t - tau) / period) ** 2;
      if (score > best) {
        best = score;
        arg = tau;
      }
    }
    // Do not chain from the silent lead-in: a beat sequence starts at the first meaningful onset.
    if (!started && local[t] >= 0.01 * maxLocal) started = true;
    cum[t] = local[t] + (started && arg >= 0 ? best : 0);
    back[t] = started ? arg : -1;
  }
  // Pick the last local maximum of the cumulative score above half the median peak.
  const peaks: number[] = [];
  for (let t = 1; t < n - 1; t++) if (cum[t] > cum[t - 1] && cum[t] >= cum[t + 1]) peaks.push(t);
  if (peaks.length === 0) return [];
  const threshold = 0.5 * medianOf(peaks.map((t) => cum[t]));
  let tail = peaks[peaks.length - 1];
  for (let i = peaks.length - 1; i >= 0; i--) {
    if (cum[peaks[i]] >= threshold) {
      tail = peaks[i];
      break;
    }
  }
  const beats: number[] = [];
  for (let t = tail; t >= 0; t = back[t]) beats.push(t);
  beats.reverse();
  // Trim weak beats at both ends (fade-ins, reverb tails, silence).
  const rms = Math.sqrt(beats.reduce((s, b) => s + local[b] ** 2, 0) / Math.max(1, beats.length));
  let start = 0;
  let end = beats.length;
  while (start < end && local[beats[start]] < 0.5 * rms) start++;
  while (end > start && local[beats[end - 1]] < 0.5 * rms) end--;
  return trimIrregularEnds(beats.slice(start, end));
}

/**
 * Drops beats at either end whose interval strays from the median IBI by more than 20%.
 * At the very end the DP can squeeze the last beats onto a reverb tail or an off-beat hi-hat.
 */
export function trimIrregularEnds(beats: number[]): number[] {
  if (beats.length < 4) return beats;
  const ibi = medianOf(beats.slice(1).map((b, i) => b - beats[i]));
  const regular = (a: number, b: number) => Math.abs(b - a - ibi) <= 0.2 * ibi;
  let start = 0;
  let end = beats.length;
  while (end - start > 2 && !regular(beats[start], beats[start + 1])) start++;
  while (end - start > 2 && !regular(beats[end - 2], beats[end - 1])) end--;
  return beats.slice(start, end);
}

/** Penalty for breaking the bar cycle in the downbeat Viterbi (in units of normalized low-band onset). */
const BAR_BREAK_PENALTY = 10;
/** Weight of the mid-bar beat (beat 3 in 4/4), which often carries a kick as well. */
const MID_BAR_WEIGHT = 0.35;

/**
 * Downbeats from the low band (kick + bass): a Viterbi over the position in the bar. Each beat
 * normally advances the position by one; a break costs {@link BAR_BREAK_PENALTY}, so a beat the
 * tracker dropped or inserted only re-aligns the bars locally instead of shifting the rest of the song.
 */
export function estimateDownbeats(beats: number[], low: OnsetEnvelope, beatsPerBar: number, breakPenalty = BAR_BREAK_PENALTY, midWeight = MID_BAR_WEIGHT) {
  const n = beats.length;
  if (n < beatsPerBar * 2) return null;
  const raw = beats.map((t) => strengthAt(low, t));
  // Normalize by a local median (±8 beats) so quiet verses and loud choruses weigh the same.
  const x = raw.map((v, i) => {
    const local = medianOf(raw.slice(Math.max(0, i - 8), Math.min(n, i + 9)));
    return local > 0 ? Math.min(4, v / local) : 0;
  });
  const mid = beatsPerBar % 2 === 0 ? beatsPerBar / 2 : -1;
  const emit = (i: number, s: number) => (s === 0 ? x[i] : s === mid ? midWeight * x[i] : 0);
  let score = Array.from({ length: beatsPerBar }, (_, s) => emit(0, s));
  const back: Int8Array[] = [];
  for (let i = 1; i < n; i++) {
    const next = new Array<number>(beatsPerBar).fill(-Infinity);
    const from = new Int8Array(beatsPerBar);
    for (let s = 0; s < beatsPerBar; s++) {
      for (let p = 0; p < beatsPerBar; p++) {
        const v = score[p] - ((p + 1) % beatsPerBar === s ? 0 : breakPenalty);
        if (v > next[s]) {
          next[s] = v;
          from[s] = p;
        }
      }
      next[s] += emit(i, s);
    }
    back.push(from);
    score = next;
  }
  const states = new Array<number>(n);
  states[n - 1] = score.indexOf(Math.max(...score));
  for (let i = n - 1; i > 0; i--) states[i - 1] = back[i - 1][states[i]];
  const downbeats = beats.filter((_, i) => states[i] === 0);
  // Diagnostics: mean low-band onset per decoded position and best/second contrast.
  const sum = new Array<number>(beatsPerBar).fill(0);
  const count = new Array<number>(beatsPerBar).fill(0);
  states.forEach((s, i) => {
    sum[s] += raw[i];
    count[s]++;
  });
  const mean = sum.map((v, s) => (count[s] ? v / count[s] : 0));
  const others = mean.filter((_, s) => s !== 0);
  const contrast = Math.max(...others) > 0 ? round3(mean[0] / Math.max(...others)) : null;
  const breaks = states.reduce((c, s, i) => (i > 0 && s !== (states[i - 1] + 1) % beatsPerBar ? c + 1 : c), 0);
  return { downbeats, position: states[0] === 0 ? 0 : beatsPerBar - states[0], contrast, breaks, lowOnsetMean: mean.map(round3) };
}

/**
 * Tempo from the mean of the inter-beat intervals within ±20% of the median. The mean removes the
 * integer-frame quantization a plain median keeps (124 BPM read as 126), and the band ignores
 * dropped or doubled beats.
 */
export function bpmFromIntervals(beats: number[]): number {
  const ibis = beats.slice(1).map((b, i) => b - beats[i]);
  const med = medianOf(ibis);
  const kept = ibis.filter((v) => Math.abs(v - med) <= 0.2 * med);
  const mean = kept.length ? kept.reduce((s, v) => s + v, 0) / kept.length : med;
  return mean > 0 ? 60 / mean : 0;
}

/** Ratio of mean onset strength on beats vs. halfway between beats. */
export function onOffRatio(beats: number[], envelope: OnsetEnvelope): number {
  if (beats.length < 3) return 0;
  let on = 0;
  let off = 0;
  for (let i = 0; i < beats.length - 1; i++) {
    on += strengthAt(envelope, beats[i]);
    off += strengthAt(envelope, (beats[i] + beats[i + 1]) / 2);
  }
  return off > 0 ? on / off : on > 0 ? 10 : 0;
}

/** Maps the on/off-beat onset contrast to a 0..1 confidence. 1.0 at a ratio of 1.6 or more. */
export function confidenceFromRatio(ratio: number): number {
  return Math.max(0, Math.min(1, round3((ratio - 1.05) / 0.55)));
}

/** Detects beats from precomputed envelopes (audio seconds). */
export function detectBeatsFromEnvelopes(envelopes: AudioEnvelopes, options: DetectOptions = {}): DetectResult {
  const beatsPerBar = options.beatsPerBar && options.beatsPerBar > 0 ? Math.round(options.beatsPerBar) : 4;
  const { flux } = envelopes;
  const o = normalizeOnset(flux.values, Math.round(0.25 / flux.frameSec));
  const tempo = estimateTempo(o, flux.frameSec, options);
  const period = tempo.period;
  const frames = trackBeats(o, period, options.tightness ?? DEFAULT_TIGHTNESS);
  const beats = frames.map((f) => round4(f * flux.frameSec));
  const normalized: OnsetEnvelope = { values: o, frameSec: flux.frameSec };
  const ratio = onOffRatio(beats, normalized);
  const down = estimateDownbeats(beats, envelopes.low, beatsPerBar);
  const bpm = bpmFromIntervals(beats);
  return {
    bpm: bpm > 0 ? round3(bpm) : round3(60 / (period * flux.frameSec)),
    beats,
    downbeats: down ? down.downbeats : null,
    beatsPerBar,
    confidence: confidenceFromRatio(ratio),
    diagnostics: {
      tempoCandidates: tempo.candidates,
      onOffRatio: round3(ratio),
      downbeat: down ? { position: down.position, contrast: down.contrast, breaks: down.breaks, lowOnsetMean: down.lowOnsetMean } : null,
    },
  };
}

/**
 * Audio decoding and onset envelopes for beat analysis. Node + ffmpeg only (no Python).
 */
import { spawnSync } from "node:child_process";
import { EXIT_COMMAND, EXIT_DEPENDENCY, RereelError, ffmpegBin } from "../utils.js";

/** Analysis sample rate. 11.025 kHz keeps kick/snare/hi-hat attacks while staying fast. */
export const ANALYSIS_SAMPLE_RATE = 11025;
/** Hop size in samples (~11.6 ms per envelope frame). */
export const ANALYSIS_HOP = 128;
/** Upper cutoff of the low band (kick + bass) used for downbeat evidence. */
const LOW_CUTOFF_HZ = 150;
const FFT_SIZE = 1024;

/** Onset strength per frame. `frameSec` is the time between frames. */
export interface OnsetEnvelope {
  values: Float64Array;
  frameSec: number;
}

/** Envelopes computed from one audio file. */
export interface AudioEnvelopes {
  /** Full-band log-energy increase (used by phase-slip checks). */
  energy: OnsetEnvelope;
  /** Low-band (<150 Hz) log-energy increase (kick/bass; downbeat evidence). */
  low: OnsetEnvelope;
  /** Log-magnitude spectral flux (used by beat detection). */
  flux: OnsetEnvelope;
  durationSec: number;
}

/** Decodes any ffmpeg-readable audio/video file to mono float samples at the analysis rate. */
export function decodeMono(audioPath: string, sampleRate = ANALYSIS_SAMPLE_RATE): Float32Array {
  const res = spawnSync(ffmpegBin(), ["-v", "error", "-i", audioPath, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code === "ENOENT" ? EXIT_DEPENDENCY : EXIT_COMMAND;
    throw new RereelError(`Failed to execute ffmpeg: ${res.error.message}`, code);
  }
  if (res.status !== 0) {
    throw new RereelError(`ffmpeg could not decode ${audioPath}: ${String(res.stderr).trim().split("\n").pop() ?? ""}`, EXIT_COMMAND);
  }
  const buf = res.stdout as Buffer;
  const aligned = new Uint8Array(buf.byteLength - (buf.byteLength % 4));
  aligned.set(buf.subarray(0, aligned.byteLength));
  return new Float32Array(aligned.buffer);
}

/** Half-wave rectified increase of log energy per hop. */
export function energyOnsetEnvelope(samples: ArrayLike<number>, sampleRate = ANALYSIS_SAMPLE_RATE, hop = ANALYSIS_HOP): OnsetEnvelope {
  const frames = Math.floor(samples.length / hop);
  const energy = new Float64Array(frames);
  const onset = new Float64Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let j = 0; j < hop * 2 && i * hop + j < samples.length; j++) sum += samples[i * hop + j] ** 2;
    energy[i] = Math.log1p(1000 * sum);
  }
  for (let i = 1; i < frames; i++) onset[i] = Math.max(0, energy[i] - energy[i - 1]);
  return { values: onset, frameSec: hop / sampleRate };
}

/** Second-order low-pass (RBJ biquad, Q = 1/sqrt(2)). */
export function lowPass(samples: ArrayLike<number>, cutoffHz = LOW_CUTOFF_HZ, sampleRate = ANALYSIS_SAMPLE_RATE): Float64Array {
  const w = (2 * Math.PI * cutoffHz) / sampleRate;
  const alpha = Math.sin(w) / Math.SQRT2;
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  const b1 = (1 - cos) / a0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  const out = new Float64Array(samples.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
    out[i] = y;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
  }
  return out;
}

/** In-place iterative radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/**
 * Log-magnitude spectral flux: sum over bins of the half-wave rectified increase of log(1 + 100|X|).
 * Picks up tonal onsets (piano, guitar, vocals) that a plain energy envelope misses.
 */
export function spectralFluxEnvelope(samples: ArrayLike<number>, sampleRate = ANALYSIS_SAMPLE_RATE, hop = ANALYSIS_HOP): OnsetEnvelope {
  const frames = Math.max(0, Math.floor((samples.length - FFT_SIZE) / hop) + 1);
  const bins = FFT_SIZE / 2;
  const window = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  // Align frame f with the attack time. An attack shows up in the flux once it reaches the heavy part of
  // the Hann window, i.e. around 3/4 of the frame (f * hop + 0.75 * FFT_SIZE), so pad the start by that much.
  const offset = Math.round((0.75 * FFT_SIZE) / hop);
  const out = new Float64Array(frames + offset);
  for (let f = 0; f < frames; f++) {
    const base = f * hop;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = samples[base + i] * window[i];
      im[i] = 0;
    }
    fft(re, im);
    let flux = 0;
    for (let k = 1; k < bins; k++) {
      const mag = Math.log1p(100 * Math.hypot(re[k], im[k]));
      cur[k] = mag;
      if (f > 0) flux += Math.max(0, mag - prev[k]);
    }
    out[f + offset] = flux;
    [prev, cur] = [cur, prev];
  }
  return { values: out, frameSec: hop / sampleRate };
}

/** Computes all envelopes from mono samples (exposed for tests and custom decoders). */
export function envelopesFromSamples(samples: ArrayLike<number>, sampleRate = ANALYSIS_SAMPLE_RATE): AudioEnvelopes {
  return {
    energy: energyOnsetEnvelope(samples, sampleRate),
    low: energyOnsetEnvelope(lowPass(samples, LOW_CUTOFF_HZ, sampleRate), sampleRate),
    flux: spectralFluxEnvelope(samples, sampleRate),
    durationSec: samples.length / sampleRate,
  };
}

/** Decodes `audioPath` with ffmpeg and computes all envelopes. */
export function readAudioEnvelopes(audioPath: string): AudioEnvelopes {
  return envelopesFromSamples(decodeMono(audioPath));
}

/** Maximum envelope value within ±peakFrames of `sec`. */
export function strengthAt(envelope: OnsetEnvelope, sec: number, peakFrames = 2): number {
  const center = Math.round(sec / envelope.frameSec);
  let max = 0;
  for (let k = center - peakFrames; k <= center + peakFrames; k++) {
    if (k >= 0 && k < envelope.values.length) max = Math.max(max, envelope.values[k]);
  }
  return max;
}

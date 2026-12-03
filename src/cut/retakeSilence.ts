/**
 * Non-destructive silence & retake (false-start) cut analyzer.
 *
 * Never mutates or re-encodes the original audio/video file.
 * Emits a clean list of `{ srcStartSec, srcEndSec, timelineStartSec, durationSec, fadeInSec, fadeOutSec }`
 * segments that can be written directly into `mix_plan.json` / `props.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import type { CutRetakesResult, CutSegment, RetakeDrop } from "../types.js";
import { EXIT_USAGE, RereelError, ffmpegBin, probeMedia, readJsonFile, runProcess } from "../utils.js";

export interface AsrWord {
  word: string;
  start: number;
  end: number;
  probability?: number;
}

export interface AsrSegment {
  start: number;
  end: number;
  text: string;
  words?: AsrWord[];
}

export interface AsrJson {
  text?: string;
  language?: string;
  segments: AsrSegment[];
}

export interface CutRetakesOptions {
  inputPath: string;
  /** Optional precomputed Whisper JSON with word_timestamps. */
  asrJsonPath?: string;
  /** Optional target script (markdown or plain text) for script-guided retake removal. */
  scriptPath?: string;
  /** Silence noise threshold in dB (default -40). */
  silenceDb?: number;
  /** Minimum silence duration to cut in seconds (default 0.45). */
  minSilenceSec?: number;
  /** Natural breath gap to preserve between kept segments (default 0.14). */
  keepGapSec?: number;
  /** Padding before/after speech edges in seconds (default 0.05). */
  padEdgeSec?: number;
  /** Micro-fade duration at segment boundaries in seconds (default 0.015). */
  fadeSec?: number;
  /** Optional target total duration in seconds (adjusts inter-segment gaps non-destructively without changing tempo). */
  targetDurationSec?: number;
  /** Max stretch ratio when fitting pauses (default 0.15). */
  maxStretchRatio?: number;
}

const FILLER_TOKENS = new Set([
  "あー", "えー", "えーと", "えっと", "あのー", "うーん", "まあ", "そのー",
  "um", "uh", "er", "erm", "ah", "like",
]);

function normalizeText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s、。！？!?,.;:「」『』（）()[\]"'`\-—…]+/g, "");
}

function splitScriptSentences(scriptText: string): string[] {
  const cleaned = scriptText
    .replace(/^---[\s\S]*?---\n?/, "")
    .replace(/^#+\s.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  return cleaned
    .split(/(?<=[。！？!?.\n])/)
    .map((s) => s.trim())
    .filter((s) => normalizeText(s).length >= 2);
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const bigrams = (s: string) => {
    const map = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) ?? 0) + 1);
    }
    return map;
  };
  const ma = bigrams(a);
  const mb = bigrams(b);
  let overlap = 0;
  for (const [k, v] of ma) {
    overlap += Math.min(v, mb.get(k) ?? 0);
  }
  return (2 * overlap) / (a.length - 1 + b.length - 1);
}

/** Runs `ffmpeg silencedetect` and returns silence intervals `[start, end]`. */
export function detectSilenceIntervals(
  inputPath: string,
  silenceDb = -40,
  minSilenceSec = 0.45,
): Array<[number, number]> {
  const res = runProcess(
    ffmpegBin(),
    [
      "-hide_banner",
      "-i",
      inputPath,
      "-af",
      `silencedetect=noise=${silenceDb}dB:d=${minSilenceSec}`,
      "-f",
      "null",
      "-",
    ],
    { timeoutMs: 300_000 },
  );
  const intervals: Array<[number, number]> = [];
  let currentStart: number | null = null;
  for (const line of res.stderr.split(/\r?\n/)) {
    const sMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (sMatch) {
      currentStart = Number(sMatch[1]);
      continue;
    }
    const eMatch = line.match(/silence_end:\s*([0-9.]+)/);
    if (eMatch && currentStart !== null) {
      const end = Number(eMatch[1]);
      if (end > currentStart) {
        intervals.push([currentStart, end]);
      }
      currentStart = null;
    }
  }
  return intervals;
}

interface RawUtterance {
  start: number;
  end: number;
  text: string;
}

function utterancesFromAsr(asr: AsrJson, gapSplitSec: number): RawUtterance[] {
  const words: AsrWord[] = [];
  for (const seg of asr.segments ?? []) {
    if (seg.words && seg.words.length > 0) {
      words.push(...seg.words);
    } else if (seg.text?.trim()) {
      words.push({ word: seg.text.trim(), start: seg.start, end: seg.end });
    }
  }
  if (words.length === 0) return [];

  const utterances: RawUtterance[] = [];
  let cur: RawUtterance = { start: words[0].start, end: words[0].end, text: words[0].word };
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    const gap = w.start - cur.end;
    const endedSentence = /[。！？!?.]$/.test(cur.text.trim());
    if (gap >= gapSplitSec || endedSentence) {
      utterances.push({ ...cur, text: cur.text.trim() });
      cur = { start: w.start, end: w.end, text: w.word };
    } else {
      cur.end = Math.max(cur.end, w.end);
      cur.text += w.word;
    }
  }
  utterances.push({ ...cur, text: cur.text.trim() });
  return utterances;
}

function pruneRetakesScriptGuided(
  utterances: RawUtterance[],
  scriptSentences: string[],
): { kept: RawUtterance[]; dropped: RetakeDrop[] } {
  const normScripts = scriptSentences.map(normalizeText);
  const dropped: RetakeDrop[] = [];
  // Map each utterance to its best matching script sentence index
  const tagged = utterances.map((u) => {
    const normU = normalizeText(u.text);
    if (FILLER_TOKENS.has(normU) || normU.length === 0) {
      return { u, normU, targetIdx: -1, score: 0, isFiller: true };
    }
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < normScripts.length; i++) {
      const s = normScripts[i];
      // Check full similarity and prefix similarity (for aborted false starts)
      const fullScore = diceSimilarity(normU, s);
      const prefixScore = normU.length >= 3 && s.startsWith(normU.slice(0, Math.min(normU.length, 8))) ? 0.75 : 0;
      const score = Math.max(fullScore, prefixScore);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return { u, normU, targetIdx: bestScore >= 0.35 ? bestIdx : -1, score: bestScore, isFiller: false };
  });

  // For each script sentence, if multiple utterances map to the same sentence (stumble + retake),
  // keep the LAST complete take and drop earlier aborted/repeated attempts.
  const lastIndexForSentence = new Map<number, number>();
  tagged.forEach((t, idx) => {
    if (t.targetIdx >= 0) {
      lastIndexForSentence.set(t.targetIdx, idx);
    }
  });

  const kept: RawUtterance[] = [];
  tagged.forEach((t, idx) => {
    if (t.isFiller) {
      dropped.push({ srcStartSec: t.u.start, srcEndSec: t.u.end, reason: "filler", text: t.u.text });
      return;
    }
    if (t.targetIdx >= 0 && lastIndexForSentence.get(t.targetIdx) !== idx) {
      dropped.push({ srcStartSec: t.u.start, srcEndSec: t.u.end, reason: "retake", text: t.u.text });
      return;
    }
    kept.push(t.u);
  });

  return { kept, dropped };
}

function pruneRetakesTranscriptFree(utterances: RawUtterance[]): { kept: RawUtterance[]; dropped: RetakeDrop[] } {
  const kept: RawUtterance[] = [];
  const dropped: RetakeDrop[] = [];
  for (let i = 0; i < utterances.length; i++) {
    const cur = utterances[i];
    const normCur = normalizeText(cur.text);
    if (FILLER_TOKENS.has(normCur) || normCur.length === 0) {
      dropped.push({ srcStartSec: cur.start, srcEndSec: cur.end, reason: "filler", text: cur.text });
      continue;
    }
    const next = utterances[i + 1];
    if (next) {
      const normNext = normalizeText(next.text);
      const prefixLen = Math.min(normCur.length, normNext.length, 6);
      const repeatedPrefix = prefixLen >= 3 && normNext.startsWith(normCur.slice(0, prefixLen));
      const highSim = diceSimilarity(normCur, normNext) >= 0.65;
      if ((repeatedPrefix && normNext.length >= normCur.length) || highSim) {
        dropped.push({ srcStartSec: cur.start, srcEndSec: cur.end, reason: "retake", text: cur.text });
        continue;
      }
    }
    kept.push(cur);
  }
  return { kept, dropped };
}

export function cutRetakesAndSilence(options: CutRetakesOptions): CutRetakesResult {
  if (!existsSync(options.inputPath)) {
    throw new RereelError(`Input media not found: ${options.inputPath}`, EXIT_USAGE);
  }
  const probe = probeMedia(options.inputPath);
  const sourceDuration = probe.durationSec ?? 0;
  if (!(sourceDuration > 0)) {
    throw new RereelError(`Could not determine duration of ${options.inputPath}`, EXIT_USAGE);
  }

  const silenceDb = options.silenceDb ?? -40;
  const minSilenceSec = options.minSilenceSec ?? 0.45;
  const keepGapSec = options.keepGapSec ?? 0.14;
  const padEdgeSec = options.padEdgeSec ?? 0.05;
  const fadeSec = options.fadeSec ?? 0.015;

  let keptRanges: Array<{ start: number; end: number; text?: string }> = [];
  const dropped: RetakeDrop[] = [];

  if (options.asrJsonPath && existsSync(options.asrJsonPath)) {
    const asr = readJsonFile<AsrJson>(options.asrJsonPath);
    const utterances = utterancesFromAsr(asr, minSilenceSec);
    if (options.scriptPath && existsSync(options.scriptPath)) {
      const sentences = splitScriptSentences(readFileSync(options.scriptPath, "utf8"));
      const res = pruneRetakesScriptGuided(utterances, sentences);
      keptRanges = res.kept;
      dropped.push(...res.dropped);
    } else {
      const res = pruneRetakesTranscriptFree(utterances);
      keptRanges = res.kept;
      dropped.push(...res.dropped);
    }
  } else {
    // Pure waveform silence cutting
    const silences = detectSilenceIntervals(options.inputPath, silenceDb, minSilenceSec);
    let cursor = 0;
    for (const [sStart, sEnd] of silences) {
      if (sStart > cursor + 0.05) {
        keptRanges.push({ start: cursor, end: sStart });
      }
      dropped.push({ srcStartSec: sStart, srcEndSec: sEnd, reason: "silence" });
      cursor = sEnd;
    }
    if (sourceDuration > cursor + 0.05) {
      keptRanges.push({ start: cursor, end: sourceDuration });
    }
  }

  // Clamp and merge overlapping padded windows
  const padded = keptRanges
    .map((r) => ({
      start: Math.max(0, r.start - padEdgeSec),
      end: Math.min(sourceDuration, r.end + padEdgeSec),
      text: r.text,
    }))
    .filter((r) => r.end - r.start >= 0.04);

  // Non-destructive pause fitting if targetDurationSec is requested
  const baseSpeechSum = padded.reduce((acc, r) => acc + (r.end - r.start), 0);
  let gapSec = keepGapSec;
  if (options.targetDurationSec && padded.length > 1) {
    const desiredGapTotal = options.targetDurationSec - baseSpeechSum;
    const perGap = desiredGapTotal / (padded.length - 1);
    const maxGap = keepGapSec + (sourceDuration * (options.maxStretchRatio ?? 0.15)) / (padded.length - 1);
    gapSec = Math.max(0.05, Math.min(maxGap, perGap));
  }

  const segments: CutSegment[] = [];
  const speechIntervals: Array<[number, number]> = [];
  let timelineCursor = 0;
  padded.forEach((r, idx) => {
    const dur = Math.round((r.end - r.start) * 10000) / 10000;
    const tlStart = Math.round(timelineCursor * 10000) / 10000;
    const tlEnd = Math.round((timelineCursor + dur) * 10000) / 10000;
    segments.push({
      id: `seg_${String(idx + 1).padStart(3, "0")}`,
      srcStartSec: Math.round(r.start * 10000) / 10000,
      srcEndSec: Math.round(r.end * 10000) / 10000,
      durationSec: dur,
      timelineStartSec: tlStart,
      timelineEndSec: tlEnd,
      fadeInSec: Math.min(fadeSec, dur / 4),
      fadeOutSec: Math.min(fadeSec, dur / 4),
      ...(r.text ? { text: r.text } : {}),
    });
    speechIntervals.push([tlStart, tlEnd]);
    timelineCursor += dur + (idx + 1 < padded.length ? gapSec : 0);
  });

  const keptDurationSec = Math.round(timelineCursor * 10000) / 10000;
  return {
    sourcePath: options.inputPath,
    sourceDurationSec: Math.round(sourceDuration * 10000) / 10000,
    keptDurationSec,
    removedSec: Math.round(Math.max(0, sourceDuration - keptDurationSec) * 10000) / 10000,
    tempoRatio: 1.0,
    segments,
    dropped,
    speechIntervals,
  };
}

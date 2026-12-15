/**
 * Glitch-free multi-track FFmpeg audio compiler.
 *
 * Supports:
 * - Non-destructive multi-segment narration (`src_start_sec`, `duration_sec`, `start_sec`, micro-fades)
 * - BGM cues with automatic speech-interval ducking ramps and crossfades
 * - SFX cues normalized to peak dBFS
 * - Brand parts (opening / end_card with delay, fade-in/out, loop; end_card is ducked under speech)
 * - Chapter stem merging + 2-pass EBU R128 loudnorm mastering
 * - Muxing compiled mix.wav onto a muted video stream (`-c:v copy`, audio per encode_profile.json)
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { encodeAudioArgs, selectEncodeProfile } from "../encode/encodeProfile.js";
import { DEFAULT_AUDIO_SETTINGS, type AudioSettings, type MixPlan } from "../types.js";
import { EXIT_COMMAND, EXIT_FAIL, EXIT_USAGE, RereelError, ffmpegBin, filterScriptArgs, probeMedia, runProcess, sha256File, writeJsonFile } from "../utils.js";

const AUDIO_FORMAT = "aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
const SPEECH_JOIN_SEC = 0.8;
const STEMS = ["narration", "bgm", "sfx", "brand"] as const;

interface LoudnessStats {
  integratedLufs: number | null;
  truePeakDbfs: number | null;
}

function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export function measureLoudness(filePath: string): LoudnessStats {
  const res = runProcess(
    ffmpegBin(),
    [
      "-hide_banner", "-nostats", "-i", filePath, "-vn",
      "-af", `${AUDIO_FORMAT},ebur128=peak=true:framelog=quiet`, "-f", "null", "-",
    ],
    { timeoutMs: 300_000 },
  );
  const text = res.stderr;
  const iMatch = [...text.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)].pop();
  const tpMatch = [...text.matchAll(/Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/g)].pop();
  const integratedLufs = iMatch ? Number(iMatch[1]) : null;
  return {
    integratedLufs: integratedLufs !== null && integratedLufs > -70 ? integratedLufs : null,
    truePeakDbfs: tpMatch ? Number(tpMatch[1]) : null,
  };
}

function mergeIntervals(intervals: Array<[number, number]>, joinSec: number): Array<[number, number]> {
  const sorted = intervals
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    if (out.length > 0 && a - out[out.length - 1][1] < joinSec) {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    } else {
      out.push([a, b]);
    }
  }
  return out;
}

function buildDuckExpression(intervals: Array<[number, number]>, duckDb: number, rampSec: number): string | null {
  if (intervals.length === 0 || duckDb >= 0) return null;
  const r = Math.max(0.01, rampSec);
  const terms = intervals.map(
    ([a, b]) => `clip((t-${(a - r).toFixed(3)})/${r.toFixed(3)},0,1)*clip((${(b + r).toFixed(3)}-t)/${r.toFixed(3)},0,1)`,
  );
  return `volume='pow(10,(${duckDb.toFixed(3)}*min(1,${terms.join("+")}))/20)':eval=frame`;
}

class FilterGraph {
  inputs: string[] = [];
  filters: string[] = [];
  count = 0;

  addSource(filePath: string, loop = false): number {
    if (loop) this.inputs.push("-stream_loop", "-1");
    this.inputs.push("-i", filePath);
    return this.count++;
  }

  addItem(
    filePath: string,
    label: string,
    startSec: number,
    durationSec: number,
    opts: { gainDb?: number; srcStartSec?: number; loop?: boolean; fadeInSec?: number; fadeOutSec?: number } = {},
  ): string {
    const idx = this.addSource(filePath, opts.loop ?? false);
    const srcStart = Math.max(0, opts.srcStartSec ?? 0);
    const dur = Math.max(0.01, durationSec);
    const gainDb = opts.gainDb ?? 0;
    const steps = [
      AUDIO_FORMAT,
      `atrim=start=${srcStart.toFixed(4)}:duration=${dur.toFixed(4)}`,
      "asetpts=PTS-STARTPTS",
      `volume=${gainDb.toFixed(3)}dB`,
    ];
    const fadeIn = opts.fadeInSec ?? 0;
    const fadeOut = opts.fadeOutSec ?? 0;
    if (fadeIn > 0) {
      steps.push(`afade=t=in:st=0:d=${Math.min(fadeIn, dur).toFixed(4)}`);
    }
    if (fadeOut > 0) {
      steps.push(`afade=t=out:st=${Math.max(0, dur - fadeOut).toFixed(4)}:d=${Math.min(fadeOut, dur).toFixed(4)}`);
    }
    const delayMs = Math.round(Math.max(0, startSec) * 1000);
    if (delayMs > 0) {
      steps.push(`adelay=delays=${delayMs}:all=1`);
    }
    this.filters.push(`[${idx}:a:0]${steps.join(",")}[${label}]`);
    return label;
  }

  addGroup(labels: string[], outLabel: string, lengthSec: number): string {
    if (labels.length === 0) {
      this.filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${lengthSec.toFixed(4)}[${outLabel}]`);
      return outLabel;
    }
    const joined = labels.map((l) => `[${l}]`).join("");
    const mixed = labels.length > 1 ? `amix=inputs=${labels.length}:normalize=0:duration=longest,` : "anull,";
    this.filters.push(`${joined}${mixed}apad=whole_dur=${lengthSec.toFixed(4)},atrim=duration=${lengthSec.toFixed(4)}[${outLabel}]`);
    return outLabel;
  }
}

export interface CompileAudioOptions {
  plan: MixPlan;
  baseDir: string;
  outDir: string;
  scope: "chapter" | "final";
  videoPath?: string;
  outVideoPath?: string;
  /** 音声を合わせる書き出しプロファイル（short / long / auto）。未指定は SAMURAI_ENCODE_PROFILE → 動画の縦横。 */
  encodeProfile?: string;
  timeoutMs?: number;
}

export interface CompileAudioResult {
  status: "mixed";
  scope: "chapter" | "final";
  durationSec: number;
  mixWav: string;
  stems: Record<string, string>;
  video?: string;
  videoSha256?: string;
}

export function compileAudio(options: CompileAudioOptions): CompileAudioResult {
  const baseDir = resolve(options.baseDir);
  const outDir = resolve(options.outDir);
  const stemsDir = join(outDir, "stems");
  mkdirSync(stemsDir, { recursive: true });

  const audioCfg: AudioSettings = {
    ...DEFAULT_AUDIO_SETTINGS,
    ...(options.plan.audio ?? {}),
  };
  const masterLufs = audioCfg.master_lufs ?? audioCfg.narration_lufs;
  const duration = Number(options.plan.duration_sec ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new RereelError("mix_plan.json requires a positive duration_sec", EXIT_USAGE);
  }
  // Dynamic loudness normalization can take longer than the short-video default.
  const timeoutMs = options.timeoutMs ?? Math.max(600_000, Math.ceil(duration * 1000));

  const resolveMedia = (p: string): string => {
    const abs = isAbsolute(p) ? p : resolve(baseDir, p);
    if (!existsSync(abs)) {
      throw new RereelError(`Audio asset not found: ${p} (resolved: ${abs})`, EXIT_FAIL);
    }
    return abs;
  };

  const loudnessCache = new Map<string, LoudnessStats>();
  const getLoudness = (p: string): LoudnessStats => {
    let v = loudnessCache.get(p);
    if (!v) {
      v = measureLoudness(p);
      loudnessCache.set(p, v);
    }
    return v;
  };
  const gainTo = (p: string, target: number, extraDb = 0, peak = false): number => {
    const stats = getLoudness(p);
    const ref = peak ? stats.truePeakDbfs : stats.integratedLufs;
    return ref === null ? extraDb : target - ref + extraDb;
  };

  const graph = new FilterGraph();
  const cross = audioCfg.crossfade_sec;
  const bgmTail = options.scope === "chapter" ? cross : 0;
  const groups: Record<(typeof STEMS)[number] | "bgm_stems", string[]> = {
    narration: [],
    bgm: [],
    sfx: [],
    brand: [],
    bgm_stems: [],
  };

  const derivedSpeech: Array<[number, number]> = [];

  // 1. Non-destructive narration segments
  (options.plan.narration ?? []).forEach((seg, idx) => {
    const abs = resolveMedia(seg.path);
    const gain = gainTo(abs, audioCfg.narration_lufs, seg.gain_db ?? 0);
    const start = Math.max(0, seg.start_sec ?? 0);
    const segDur = seg.duration_sec !== undefined ? seg.duration_sec : Math.max(0.01, duration - start);
    groups.narration.push(
      graph.addItem(abs, `n${idx}`, start, segDur, {
        gainDb: gain,
        srcStartSec: seg.src_start_sec ?? 0,
        fadeInSec: seg.fade_in_sec ?? 0,
        fadeOutSec: seg.fade_out_sec ?? 0,
      }),
    );
    derivedSpeech.push([start, start + segDur]);
  });

  // 2. Chapter stems (for composite final merge)
  (options.plan.chapters ?? []).forEach((ch, idx) => {
    const chDir = isAbsolute(ch.dir) ? ch.dir : resolve(baseDir, ch.dir);
    const chStems = existsSync(join(chDir, "build", "stems")) ? join(chDir, "build", "stems") : join(chDir, "stems");
    const narrWav = join(chStems, "narration.wav");
    const bgmWav = join(chStems, "bgm.wav");
    const sfxWav = join(chStems, "sfx.wav");
    const narrLen = probeMedia(narrWav).durationSec ?? 0;
    const bgmLen = probeMedia(bgmWav).durationSec ?? narrLen;
    const srcStart = ch.src_start_sec ?? 0;
    const srcEnd = ch.src_end_sec ?? narrLen;
    const len = Math.max(0.01, srcEnd - srcStart);
    const tail = Math.min(cross, Math.max(0, bgmLen - srcEnd));
    groups.narration.push(graph.addItem(narrWav, `pn${idx}`, ch.start_sec, len, { srcStartSec: srcStart }));
    groups.sfx.push(graph.addItem(sfxWav, `ps${idx}`, ch.start_sec, len, { srcStartSec: srcStart }));
    groups.bgm_stems.push(
      graph.addItem(bgmWav, `pb${idx}`, ch.start_sec, len + tail, {
        srcStartSec: srcStart,
        fadeInSec: ch.start_sec > 0 ? cross : 0,
        fadeOutSec: tail,
      }),
    );
  });

  // 3. BGM cues
  const bgmCues = [...(options.plan.bgm ?? [])].sort((a, b) => (a.start_sec ?? 0) - (b.start_sec ?? 0));
  bgmCues.forEach((cue, idx) => {
    const abs = resolveMedia(cue.path);
    const start = Math.max(0, cue.start_sec ?? 0);
    const end = cue.end_sec !== undefined && cue.end_sec !== null ? cue.end_sec : duration;
    const isLast = idx + 1 === bgmCues.length;
    const span = Math.max(0.01, end - start) + (isLast ? bgmTail : cross);
    const gain = gainTo(abs, audioCfg.bgm_lufs_in_gaps, cue.gain_db ?? 0);
    groups.bgm.push(
      graph.addItem(abs, `b${idx}`, start, span, {
        gainDb: gain,
        srcStartSec: cue.src_start_sec ?? 0,
        loop: cue.loop ?? true,
        fadeInSec: cue.fade_in_sec ?? cross,
        fadeOutSec: cue.fade_out_sec ?? (!isLast || bgmTail > 0 ? cross : 0),
      }),
    );
  });

  // 4. SFX cues
  (options.plan.sfx ?? []).forEach((cue, idx) => {
    const abs = resolveMedia(cue.path);
    const gain = gainTo(abs, audioCfg.sfx_peak_dbfs, Math.min(0, cue.gain_db ?? 0), true);
    const len = probeMedia(abs).durationSec ?? 1;
    groups.sfx.push(graph.addItem(abs, `s${idx}`, cue.at_sec ?? 0, len, { gainDb: gain }));
  });

  // 5. Brand parts (same semantics as Tsurugi's mix_audio.py).
  // delay_sec is measured from start_sec and skips the head of the source so it stays in sync with the picture.
  // end_card parts default to the end_card_* settings, are cut at the end of the timeline (so the fade-out
  // finishes on the last frame) and are ducked under speech like BGM cues. Opening parts are not ducked.
  const speechIntervals = mergeIntervals(
    options.plan.speech ?? derivedSpeech,
    Math.max(SPEECH_JOIN_SEC, 2 * audioCfg.duck_ramp_sec),
  );
  const duck = buildDuckExpression(
    speechIntervals,
    audioCfg.bgm_lufs_under_narration - audioCfg.bgm_lufs_in_gaps,
    audioCfg.duck_ramp_sec,
  );
  const endCardLabels: string[] = [];
  (options.plan.brand ?? []).forEach((part, idx) => {
    const abs = resolveMedia(part.path);
    const endCard = part.role === "end_card";
    const start = part.start_sec ?? 0;
    const delay = part.delay_sec ?? (endCard ? audioCfg.end_card_delay_sec : 0);
    const fadeIn = part.fade_in_sec ?? (endCard ? audioCfg.end_card_fade_in_sec : 0);
    const fadeOut = part.fade_out_sec ?? (endCard ? audioCfg.end_card_fade_out_sec : 0);
    const loop = part.loop ?? false;
    let len: number;
    if (part.end_sec !== undefined && part.end_sec !== null) {
      len = part.end_sec - start;
    } else {
      len = loop ? duration - start : (probeMedia(abs).durationSec ?? 1);
    }
    len = Math.min(len, duration - start);
    const gain = gainTo(abs, audioCfg.brand_parts_lufs, part.gain_db ?? 0);
    const label = graph.addItem(abs, `r${idx}`, start + delay, Math.max(0.01, len - delay), {
      gainDb: gain,
      srcStartSec: delay,
      loop,
      fadeInSec: fadeIn,
      fadeOutSec: fadeOut,
    });
    (endCard ? endCardLabels : groups.brand).push(label);
  });
  if (endCardLabels.length > 0) {
    graph.addGroup(endCardLabels, "g_brand_end", duration);
    graph.filters.push(`[g_brand_end]${duck ?? "anull"}[g_brand_end_d]`);
    groups.brand.push("g_brand_end_d");
  }

  const bgmLen = duration + bgmTail;
  const lengths: Record<(typeof STEMS)[number], number> = {
    narration: duration,
    bgm: bgmLen,
    sfx: duration,
    brand: duration,
  };
  for (const name of STEMS) {
    graph.addGroup(groups[name], `g_${name}`, lengths[name]);
  }

  if (groups.bgm_stems.length > 0) {
    graph.addGroup(groups.bgm_stems, "g_bgm_stems", bgmLen);
    graph.filters.push(`[g_bgm]${duck ?? "anull"}[g_bgm_cues]`);
    graph.filters.push(`[g_bgm_cues][g_bgm_stems]amix=inputs=2:normalize=0,atrim=duration=${bgmLen.toFixed(4)}[g_bgm_d]`);
  } else {
    graph.filters.push(`[g_bgm]${duck ?? "anull"}[g_bgm_d]`);
  }

  const mixLabels: string[] = [];
  for (const name of STEMS) {
    const src = name === "bgm" ? "g_bgm_d" : `g_${name}`;
    graph.filters.push(`[${src}]asplit=2[o_${name}][m_${name}]`);
    if (name === "bgm") {
      graph.filters.push(`[m_bgm]atrim=duration=${duration.toFixed(4)}[m_bgm_t]`);
      mixLabels.push("m_bgm_t");
    } else {
      mixLabels.push(`m_${name}`);
    }
  }

  const fadeOut = options.plan.fade_out_sec ?? 0;
  const tail = fadeOut > 0 ? `,afade=t=out:st=${Math.max(0, duration - fadeOut).toFixed(4)}:d=${fadeOut.toFixed(3)}` : "";
  const limit = Math.max(0.0625, Math.min(1.0, dbToLinear(audioCfg.true_peak_dbtp)));
  graph.filters.push(
    `${mixLabels.map((l) => `[${l}]`).join("")}amix=inputs=${mixLabels.length}:normalize=0,atrim=duration=${duration.toFixed(4)}${tail},alimiter=limit=${limit.toFixed(4)}:level=false[premix]`,
  );

  const filterScript = join(stemsDir, "filter_complex.txt");
  writeFileSync(filterScript, graph.filters.join(";\n"), "utf8");
  const premixWav = join(stemsDir, "premix.wav");
  const cmd = ["-y", "-hide_banner", "-v", "error", ...graph.inputs, ...filterScriptArgs(filterScript)];
  for (const name of STEMS) {
    cmd.push("-map", `[o_${name}]`, "-ar", "48000", "-c:a", "pcm_s16le", join(stemsDir, `${name}.wav`));
  }
  cmd.push("-map", "[premix]", "-ar", "48000", "-c:a", "pcm_s16le", premixWav);
  runProcess(ffmpegBin(), cmd, { timeoutMs });

  const mixWav = join(outDir, "mix.wav");
  if (options.scope === "final") {
    const pass1 = runProcess(
      ffmpegBin(),
      [
        "-hide_banner",
        "-nostats",
        "-i",
        premixWav,
        "-af",
        `loudnorm=I=${masterLufs}:TP=${audioCfg.true_peak_dbtp}:LRA=20:print_format=json`,
        "-f",
        "null",
        "-",
      ],
      { timeoutMs },
    );
    const match = pass1.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
    if (!match) {
      throw new RereelError("Failed to read loudnorm pass-1 measurements", EXIT_COMMAND);
    }
    const m = JSON.parse(match[0]) as Record<string, string>;
    const lra = Math.min(50, Math.max(11, Math.ceil(Number(m.input_lra)) + 1));
    const flt = `loudnorm=I=${masterLufs}:TP=${audioCfg.true_peak_dbtp}:LRA=${lra}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=summary`;
    runProcess(
      ffmpegBin(),
      ["-y", "-hide_banner", "-v", "error", "-i", premixWav, "-af", flt, "-ar", "48000", "-c:a", "pcm_s16le", mixWav],
      { timeoutMs },
    );
  } else {
    runProcess("mv", ["-f", premixWav, mixWav]);
  }

  const stemsRecord: Record<string, string> = {};
  for (const name of STEMS) {
    stemsRecord[name] = join(stemsDir, `${name}.wav`);
  }

  writeJsonFile(join(stemsDir, "mix.json"), {
    schema_version: 1,
    scope: options.scope,
    duration_sec: Math.round(duration * 1e6) / 1e6,
    speech_intervals: speechIntervals.length,
    stems: Object.fromEntries(
      STEMS.map((name) => [name, { path: `stems/${name}.wav`, sha256: sha256File(stemsRecord[name]) }]),
    ),
    mix: { path: "mix.wav", sha256: sha256File(mixWav) },
  });

  const result: CompileAudioResult = {
    status: "mixed",
    scope: options.scope,
    durationSec: Math.round(duration * 1e6) / 1e6,
    mixWav,
    stems: stemsRecord,
  };

  if (options.videoPath) {
    const outVideo = resolve(options.outVideoPath ?? join(outDir, "output.mp4"));
    mkdirSync(dirname(outVideo), { recursive: true });
    const videoPath = resolve(options.videoPath);
    // 映像は copy のまま（色空間のタグも残る）。音声だけ出力の縦横で選んだプロファイルにそろえる。
    const probed = probeMedia(videoPath);
    const { profile } = selectEncodeProfile({ name: options.encodeProfile, width: probed.width, height: probed.height });
    runProcess(
      ffmpegBin(),
      [
        "-y",
        "-v",
        "error",
        "-i",
        videoPath,
        "-i",
        mixWav,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "copy",
        ...encodeAudioArgs(profile),
        "-af",
        "apad",
        "-shortest",
        "-movflags",
        "+faststart",
        outVideo,
      ],
      { timeoutMs },
    );
    result.video = outVideo;
    result.videoSha256 = sha256File(outVideo);
  }

  return result;
}

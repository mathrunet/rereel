import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ANALYSIS_SAMPLE_RATE,
  type BeatTrack,
  analyzeBeats,
  beatActiveAt,
  beatMotionEnabled,
  beatStateAt,
  buildBeatGrid,
  checkBeatTrack,
  checkBeats,
  detectBeats,
  detectBeatsFromEnvelopes,
  envelopesFromSamples,
  fixPhaseSlips,
  importBeats,
  parseSrt,
  readJsonFile,
  snapToBeat,
  snapToBeatReel,
  validateReel,
  writeJsonFile,
} from "../src/index.js";

function makeReel(props: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "rereel-beat-"));
  writeJsonFile(join(dir, "rereel.json"), {
    schemaVersion: 1,
    kind: "remotion_single",
    video: { width: 1080, height: 1920, aspect: "9:16", fps: 30 },
    audioMode: "mix_plan",
    ...extra,
  });
  writeJsonFile(join(dir, "props.json"), props);
  writeJsonFile(join(dir, "rereel.lock.json"), { schemaVersion: 1, items: {} });
  return dir;
}

/** Deterministic drum loop: kick on beat 1, snare on 2 and 4, hi-hat on every eighth. */
function drumLoop(bpm: number, seconds: number, startSec = 0.5, sampleRate = ANALYSIS_SAMPLE_RATE) {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  const ibi = 60 / bpm;
  const beats: number[] = [];
  const add = (at: number, len: number, fn: (t: number) => number) => {
    const s0 = Math.round(at * sampleRate);
    for (let i = 0; i < len * sampleRate && s0 + i < samples.length; i++) samples[s0 + i] += fn(i / sampleRate);
  };
  for (let k = 0; startSec + k * ibi < seconds - 0.2; k++) {
    const t = startSec + k * ibi;
    beats.push(t);
    const pos = k % 4;
    if (pos === 0) add(t, 0.25, (x) => 0.9 * Math.sin(2 * Math.PI * (60 + 60 * Math.exp(-x * 30)) * x) * Math.exp(-x * 12));
    if (pos === 1 || pos === 3) add(t, 0.15, (x) => 0.5 * rand() * Math.exp(-x * 25));
    add(t, 0.04, (x) => 0.15 * rand() * Math.exp(-x * 80));
    add(t + ibi / 2, 0.04, (x) => 0.08 * rand() * Math.exp(-x * 80));
  }
  return { samples, beats };
}

function wavBytes(samples: Float32Array, sampleRate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const track = (beats: number[], extra: Partial<BeatTrack> = {}): BeatTrack => ({
  format: "rereel.beats",
  version: 1,
  source: "test",
  bpm: 120,
  beats,
  beatsPerBar: 4,
  ...extra,
});

test("runtime: beat state peaks on the beat frame and idles outside the music", () => {
  const beats = Array.from({ length: 16 }, (_, i) => 1 + i * 0.5);
  const grid = buildBeatGrid(track(beats, { downbeats: [1.5, 3.5, 5.5, 7.5] }));
  assert.equal(grid.source, "beats");
  assert.equal(Math.round(grid.bpm), 120);
  assert.equal(beatStateAt(2.0, grid, { fps: 30 }).env, 1);
  assert.ok(beatStateAt(2.2, grid, { fps: 30 }).env < 0.5);
  // Half a frame before the beat already reads 1 (the nearest frame peaks).
  assert.equal(beatStateAt(2.0 - 0.4 / 30, grid, { fps: 30 }).env, 1);
  // Downbeat at 1.5 s: bar phase 0 there, and 0.25 one beat later.
  assert.equal(beatStateAt(1.5, grid).barPhase, 0);
  assert.equal(beatStateAt(2.0, grid).barPhase, 0.25);
  assert.equal(beatStateAt(3.5, grid).bar, beatStateAt(1.5, grid).bar + 1);
  assert.equal(beatActiveAt(0.5, grid), false);
  assert.equal(beatStateAt(30, grid).env, 0);
  assert.equal(beatMotionEnabled(grid), true);
  assert.equal(beatMotionEnabled(buildBeatGrid(track(beats, { confidence: 0 }))), false);
  assert.equal(beatMotionEnabled(buildBeatGrid(null)), false);
});

test("runtime: snapToBeat respects grid, max shift, frame rounding, and the beat range", () => {
  const grid = buildBeatGrid(track(Array.from({ length: 16 }, (_, i) => 1 + i * 0.5), { downbeats: [1] }));
  assert.equal(snapToBeat(2.07, grid), 2);
  assert.equal(snapToBeat(2.2, grid, { maxShiftSec: 0.1 }), 2.2);
  assert.equal(snapToBeat(2.2, grid, { grid: "half" }), 2.25);
  assert.equal(snapToBeat(2.6, grid, { grid: "bar" }), 3);
  assert.equal(snapToBeat(1.02, grid, { fps: 30 }), 1);
  assert.equal(snapToBeat(1.51, grid, { fps: 24 }), Math.round(1.5 * 24) / 24);
  // Far outside the measured beats: unchanged.
  assert.equal(snapToBeat(20.1, grid), 20.1);
});

test("detect: finds tempo, beat positions, and downbeats of a synthetic drum loop", () => {
  const { samples, beats } = drumLoop(120, 20);
  const res = detectBeatsFromEnvelopes(envelopesFromSamples(samples));
  assert.ok(Math.abs(res.bpm - 120) < 1.5, `bpm ${res.bpm}`);
  assert.ok(res.beats.length >= beats.length - 3, `beats ${res.beats.length}/${beats.length}`);
  const errors = res.beats.map((b) => Math.min(...beats.map((t) => Math.abs(t - b))));
  assert.ok(Math.max(...errors) < 0.035, `max error ${Math.max(...errors)}`);
  assert.ok(res.confidence >= 0.5, `confidence ${res.confidence}`);
  const truthDown = beats.filter((_, i) => i % 4 === 0);
  for (const d of res.downbeats ?? []) {
    assert.ok(truthDown.some((t) => Math.abs(t - d) < 0.035), `downbeat ${d} is not on beat 1`);
  }
});

test("detect: honours a BPM hint for double-time ambiguity", () => {
  const { samples } = drumLoop(90, 20);
  const res = detectBeatsFromEnvelopes(envelopesFromSamples(samples), { bpmHint: 90 });
  assert.ok(Math.abs(res.bpm - 90) < 1.5, `bpm ${res.bpm}`);
});

test("check: detects and fixes an off-beat phase slip", () => {
  const { samples, beats } = drumLoop(120, 24);
  const env = envelopesFromSamples(samples);
  const slipped = beats.map((t, i) => (i >= 16 && i < 28 ? t + 0.25 : t));
  const analysis = analyzeBeats(slipped, env.energy);
  assert.equal(analysis.status, "slipped");
  assert.ok(analysis.slippedIndices.length >= 8);
  const fixed = fixPhaseSlips(slipped, null, analysis);
  // Every moved beat lands back on the true grid (halfway to the next off-beat beat = the next true beat).
  for (const i of analysis.slippedIndices) {
    assert.ok(beats.some((t) => Math.abs(fixed.beats[i] - t) < 0.02), `beat ${i} at ${fixed.beats[i]}`);
  }
  assert.equal(analyzeBeats(beats, env.energy).status, "ok");
});

test("import: samurai.rhythm is mapped onto the timeline through the BGM cue", () => {
  const dir = makeReel({ duration_sec: 10 });
  writeJsonFile(join(dir, "mix_plan.json"), { bgm: [{ path: "media/song.mp3", start_sec: 2, end_sec: 10, src_start_sec: 10 }] });
  const rhythmPath = join(dir, "song.rhythm.json");
  writeJsonFile(rhythmPath, {
    format: "samurai.rhythm",
    version: 1,
    meter: { beats_per_bar: 3, beat_unit: 4, label: "3/4" },
    tempo: { global_bpm: 120 },
    bars: [{ index: 1, start_ms: 10000 }, { index: 2, start_ms: 11500 }],
    beat_times: Array.from({ length: 40 }, (_, i) => ({ time_ms: 9000 + i * 500, bar: 1, position: 1 })),
    confidence: { overall: 0.82 },
  });
  const res = importBeats({ reelDir: dir, from: rhythmPath });
  assert.equal(res.source, "import:samurai.rhythm");
  assert.equal(res.timelineOffsetSec, -8);
  const stored = readJsonFile<Record<string, BeatTrack>>(join(dir, "props.json")).beats;
  // Audio 10 s -> timeline 2 s (cue start); beats before the cue are dropped.
  assert.equal(stored.beats[0], 2);
  assert.ok(stored.beats.every((t) => t >= 2 && t <= 10));
  assert.deepEqual(stored.downbeats, [2, 3.5]);
  assert.equal(stored.beatsPerBar, 3);
  assert.equal(stored.confidence, 0.82);
  assert.equal(stored.audio?.path, "media/song.mp3");
});

test("import: lyrics_pv props (structure.mood + clip) and madmom text", () => {
  const dir = makeReel({
    duration_sec: 8,
    audio_path: "media/song.mp3",
    clip: { start_sec: 30, end_sec: 38 },
    structure: { mood: { beats: Array.from({ length: 30 }, (_, i) => 28 + i * 0.5), time_signature: "4/4", beat_confidence: 0.9 } },
  }, { audioMode: "remotion" });
  const res = importBeats({ reelDir: dir, from: join(dir, "props.json") });
  assert.equal(res.timelineOffsetSec, -30);
  const stored = readJsonFile<Record<string, BeatTrack>>(join(dir, "props.json")).beats;
  assert.equal(stored.beats[0], 0);
  assert.equal(stored.source, "import:mood");

  const txt = join(dir, "beats.txt");
  writeFileSync(txt, "0.5 1\n1.0 2\n1.5 3\n2.0 1\n2.5 2\n3.0 3\n");
  const res2 = importBeats({ reelDir: dir, from: txt, offsetSec: 0 });
  assert.equal(res2.beatsPerBar, 3);
  assert.equal(res2.downbeatCount, 2);
});

test("snap-to-beat: moves cuts and captions, keeps shared boundaries, skips collapses", () => {
  const beats = Array.from({ length: 20 }, (_, i) => 0.5 + i * 0.5);
  const dir = makeReel({
    duration_sec: 10,
    hook: { text: "hi", start_sec: 0, end_sec: 2.07 },
    scenes: [
      { start_sec: 2.07, end_sec: 4.93 },
      { start_sec: 4.93, end_sec: 5.02 },
      { start_sec: 5.02, end_sec: 10 },
    ],
    cuts: [{ fromFrame: 92, durationInFrames: 60 }],
    beats: track(beats),
  });
  writeFileSync(join(dir, "captions.srt"), "1\n00:00:01,040 --> 00:00:02,960\nHello\n\n");
  const dry = snapToBeatReel({ reelDir: dir, targets: ["cuts", "captions"], dryRun: true });
  assert.equal(dry.status, "dry_run");
  assert.equal(readJsonFile<Record<string, unknown>>(join(dir, "props.json")).hook !== undefined, true);
  assert.equal((readJsonFile<{ hook: { end_sec: number } }>(join(dir, "props.json"))).hook.end_sec, 2.07);

  const res = snapToBeatReel({ reelDir: dir, targets: ["all"] });
  assert.equal(res.status, "patched");
  const props = readJsonFile<{ hook: { start_sec: number; end_sec: number }; scenes: Array<{ start_sec: number; end_sec: number }>; cuts: Array<{ fromFrame: number; durationInFrames: number }> }>(join(dir, "props.json"));
  assert.equal(props.hook.start_sec, 0);
  assert.equal(props.hook.end_sec, 2);
  assert.equal(props.scenes[0].start_sec, 2);
  assert.equal(props.scenes[0].end_sec, 5);
  // 4.93..5.02 would collapse onto 5.0 and is left as is.
  assert.deepEqual(props.scenes[1], { start_sec: 4.93, end_sec: 5.02 });
  assert.ok(res.skipped.some((s) => s.path === "scenes[1]"));
  assert.equal(props.scenes[2].end_sec, 10);
  // Frame cut 92..152 -> 90..150 (3.0 s .. 5.0 s).
  assert.deepEqual(props.cuts[0], { fromFrame: 90, durationInFrames: 60 });
  const cues = parseSrt(readFileSync(join(dir, "captions.srt"), "utf8"));
  assert.equal(cues[0].startSec, 1);
  assert.equal(cues[0].endSec, 3);
});

test("snap-to-beat: refuses gated-off beat tracks unless forced", () => {
  const dir = makeReel({ duration_sec: 4, scenes: [{ start_sec: 0, end_sec: 1.02 }], beats: track([0.5, 1, 1.5, 2], { confidence: 0 }) });
  assert.throws(() => snapToBeatReel({ reelDir: dir }), /gated off/);
  assert.equal(snapToBeatReel({ reelDir: dir, force: true }).moved.length, 1);
});

test("beats detect + check: end-to-end through ffmpeg on a hydrated BGM", () => {
  const dir = makeReel({ duration_sec: 16, scenes: [{ start_sec: 0, end_sec: 16 }] });
  const { samples, beats } = drumLoop(120, 18);
  mkdirSync(join(dir, "media"), { recursive: true });
  writeFileSync(join(dir, "media", "bgm.wav"), wavBytes(samples, ANALYSIS_SAMPLE_RATE));
  // BGM starts 1 s into the video and skips the first 0.5 s of the file: timeline = audio + 0.5.
  writeJsonFile(join(dir, "mix_plan.json"), { bgm: [{ path: "media/bgm.wav", start_sec: 1, end_sec: 16, src_start_sec: 0.5 }] });
  const res = detectBeats({ reelDir: dir });
  assert.equal(res.status, "written");
  assert.equal(res.timelineOffsetSec, 0.5);
  assert.ok(Math.abs(res.bpm - 120) < 1.5);
  const stored = readJsonFile<Record<string, BeatTrack>>(join(dir, "props.json")).beats;
  assert.ok(stored.audio?.sha256);
  for (const b of stored.beats) {
    assert.ok(b >= 1 - 1e-6);
    assert.ok(beats.some((t) => Math.abs(t + 0.5 - b) < 0.035), `beat ${b} off the grid`);
  }
  const check = checkBeats({ reelDir: dir, fix: true, specBpm: 120 });
  assert.equal(check.status, "ok");
  assert.equal(check.gate?.enabled, true);
  const mismatch = checkBeats({ reelDir: dir, fix: true, specBpm: 100, dryRun: true });
  assert.equal(mismatch.gate?.enabled, false);
  assert.deepEqual(mismatch.gate?.reasons, ["bpm_mismatch"]);
  assert.equal(mismatch.written, false);
});

test("check: phase slips are a warning; beats move only with fixSlips", () => {
  const { samples, beats } = drumLoop(120, 24);
  const env = envelopesFromSamples(samples);
  const slipped = beats.map((t, i) => (i >= 16 && i < 28 ? t + 0.25 : t));
  const base = track(slipped, { confidence: 0.9 });
  const report = checkBeatTrack(base, env, { fix: true });
  assert.ok(report.warnings.includes("phase_slips_suspected"));
  assert.equal(report.gate?.enabled, true);
  assert.deepEqual(report.track?.beats, slipped);
  const fixed = checkBeatTrack(base, env, { fix: true, fixSlips: true });
  assert.ok((fixed.fixed?.shiftedBeats ?? 0) >= 8);
  assert.notDeepEqual(fixed.track?.beats, slipped);
});

test("detect: audio outside the bundle is recorded by hash only (validate stays portable)", () => {
  const dir = makeReel({ duration_sec: 6 });
  const outside = mkdtempSync(join(tmpdir(), "rereel-beat-audio-"));
  const { samples } = drumLoop(120, 6);
  const wav = join(outside, "bgm.wav");
  writeFileSync(wav, wavBytes(samples, ANALYSIS_SAMPLE_RATE));
  const res = detectBeats({ reelDir: dir, audio: wav, offsetSec: 0 });
  assert.equal(res.status, "written");
  const stored = readJsonFile<Record<string, BeatTrack>>(join(dir, "props.json")).beats;
  assert.equal(stored.audio?.path, undefined);
  assert.ok(stored.audio?.sha256);
  assert.equal(validateReel(dir).errors.filter((e) => e.code === "ABSOLUTE_PATH").length, 0);
});

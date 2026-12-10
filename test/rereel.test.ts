import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  StorageRegistry,
  buildReel,
  computeChunkSliceHash,
  countVideoFrames,
  cutRetakesAndSilence,
  ffmpegBin,
  freezeReel,
  hydrateReel,
  inspectReel,
  parseSrt,
  probeMedia,
  readJsonFile,
  renderStill,
  rippleShiftReel,
  runProcess,
  sha256File,
  trimNarrationSegment,
  validateReel,
  writeJsonFile,
} from "../src/index.js";
import type { MixPlan, RereelLock, RereelSpec } from "../src/index.js";
import { compileAudio, measureLoudness } from "../src/audio/audioCompiler.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTestWav(dest: string, durationSec: number, freq = 440): void {
  runProcess(ffmpegBin(), [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${freq}:duration=${durationSec}`,
    "-ar",
    "48000",
    "-ac",
    "1",
    "-c:a",
    "pcm_s16le",
    dest,
  ]);
}

function makeTestWavWithSilence(dest: string): void {
  // 1s tone, 1s silence, 1s tone, 1s silence, 1s tone = 5s total
  runProcess(ffmpegBin(), [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=mono:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=520:duration=1",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=48000:cl=mono:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=600:duration=1",
    "-filter_complex",
    "[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1[out]",
    "-map",
    "[out]",
    "-ar",
    "48000",
    "-c:a",
    "pcm_s16le",
    dest,
  ]);
}

function makeTestPng(dest: string, color = "blue"): void {
  runProcess(ffmpegBin(), [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180:d=0.1`,
    "-frames:v",
    "1",
    dest,
  ]);
}

function makeSolidChunkMp4(dest: string, frames: number, fps = 30, color = "navy"): void {
  const dur = (frames / fps).toFixed(6);
  runProcess(ffmpegBin(), [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=${color}:s=320x180:r=${fps}:d=${dur}`,
    "-frames:v",
    String(frames),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    dest,
  ]);
}

test("loudness matches the stereo mix format and ignores audio below the absolute gate", (t) => {
  const tmp = makeTempDir("rereel-loudness-");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mono = join(tmp, "mono.wav");
  const stereo = join(tmp, "stereo.wav");
  const nearSilence = join(tmp, "near-silence.wav");
  makeTestWav(mono, 1);
  runProcess(ffmpegBin(), [
    "-v", "error", "-i", mono, "-ac", "2", "-c:a", "pcm_f32le", stereo,
  ]);
  runProcess(ffmpegBin(), [
    "-v", "error", "-i", mono, "-af", "volume=-80dB", "-c:a", "pcm_f32le", nearSilence,
  ]);

  const stats = measureLoudness(stereo);
  assert.notEqual(stats.integratedLufs, null);
  assert.deepEqual(measureLoudness(mono), stats);
  assert.equal(measureLoudness(nearSilence).integratedLufs, null);
});

test("mux preserves all video frames when the mix is slightly shorter", (t) => {
  const tmp = makeTempDir("rereel-mux-");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const video = join(tmp, "video.mp4");
  makeSolidChunkMp4(video, 90);
  const result = compileAudio({
    baseDir: tmp,
    outDir: tmp,
    plan: { duration_sec: 2.96 },
    scope: "chapter",
    videoPath: video,
  });
  assert.equal(countVideoFrames(result.video!), 90);
  assert.equal(probeMedia(result.video!).hasAudio, true);
});

test("freeze -> clean-disk hydrate -> validate round-trip with local-cache", async () => {
  const tmp = makeTempDir("rereel-lock-");
  try {
    const cacheDir = join(tmp, "cas");
    const srcDir = join(tmp, "src");
    const reelDir = join(tmp, "reel");
    const bgPath = join(srcDir, "bg.png");
    const wavPath = join(srcDir, "narr.wav");
    runProcess("mkdir", ["-p", srcDir]);
    makeTestPng(bgPath, "darkgreen");
    makeTestWav(wavPath, 2.0, 440);
    const origBgSha = sha256File(bgPath);
    const origWavSha = sha256File(wavPath);

    const rawPropsPath = join(srcDir, "props.json");
    const rawMixPath = join(srcDir, "mix_plan.json");
    writeJsonFile(rawPropsPath, {
      duration_sec: 2,
      scenes: [{ id: "s01", start_sec: 0, end_sec: 2, image_path: bgPath, text: "Hello" }],
    });
    writeJsonFile(rawMixPath, {
      duration_sec: 2,
      narration: [{ id: "seg_001", path: wavPath, start_sec: 0, src_start_sec: 0, duration_sec: 2 }],
    });

    const storage = new StorageRegistry({
      defaultProvider: "local-cache",
      providers: { "local-cache": { type: "local-cache", cacheDir } },
    });

    const spec: RereelSpec = {
      schemaVersion: 1,
      kind: "remotion_single",
      video: { width: 320, height: 180, aspect: "16:9", fps: 30, chunkFrames: 30 },
      audioMode: "mix_plan",
    };

    const frozen = await freezeReel({
      reelDir,
      spec,
      propsPath: rawPropsPath,
      mixPlanPath: rawMixPath,
      storage,
      keepLocalMedia: false,
    });
    assert.equal(frozen.lockedCount, 2);
    assert.equal(frozen.storedCount, 2);
    assert.equal(existsSync(join(reelDir, "media")), false);

    // Offline validate passes (lockfile has URIs, no absolute paths)
    const valBefore = validateReel(reelDir);
    assert.equal(valBefore.valid, true, JSON.stringify(valBefore.errors));

    // Hydrate restores files with exact SHA-256
    const hydrated = await hydrateReel({ reelDir, storage });
    assert.equal(hydrated.fetched, 2);
    assert.equal(hydrated.cached, 0);

    const lock = readJsonFile<RereelLock>(join(reelDir, "rereel.lock.json"));
    const shas = new Set(Object.keys(lock.items).map((rel) => sha256File(join(reelDir, rel))));
    assert.ok(shas.has(origBgSha));
    assert.ok(shas.has(origWavSha));

    const valAfter = validateReel(reelDir, { checkMediaOnDisk: true });
    assert.equal(valAfter.valid, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sliceHash invalidates ONLY the edited chunk during incremental build + audio mux", async () => {
  const tmp = makeTempDir("rereel-build-");
  try {
    const cacheDir = join(tmp, "cas");
    const srcDir = join(tmp, "src");
    const reelDir = join(tmp, "reel");
    runProcess("mkdir", ["-p", srcDir]);
    const narrWav = join(srcDir, "narr.wav");
    const bgmWav = join(srcDir, "bgm.wav");
    makeTestWav(narrWav, 3.0, 440);
    makeTestWav(bgmWav, 3.0, 220);

    const rawProps = join(srcDir, "props.json");
    const rawMix = join(srcDir, "mix_plan.json");
    // 3 seconds at 30fps = 90 frames -> 3 chunks of 30 frames each
    writeJsonFile(rawProps, {
      duration_sec: 3,
      fps: 30,
      cuts: [
        { id: "c1", fromFrame: 0, durationInFrames: 30, text: "Chunk 0" },
        { id: "c2", fromFrame: 30, durationInFrames: 30, text: "Chunk 1" },
        { id: "c3", fromFrame: 60, durationInFrames: 30, text: "Chunk 2" },
      ],
    });
    writeJsonFile(rawMix, {
      duration_sec: 3,
      narration: [
        { id: "seg_001", path: narrWav, start_sec: 0.0, src_start_sec: 0.0, duration_sec: 1.2, fade_in_sec: 0.015, fade_out_sec: 0.015 },
        { id: "seg_002", path: narrWav, start_sec: 1.5, src_start_sec: 1.4, duration_sec: 1.3, fade_in_sec: 0.015, fade_out_sec: 0.015 },
      ],
      bgm: [{ path: bgmWav, start_sec: 0, end_sec: 3, loop: true }],
    });

    const storage = new StorageRegistry({
      defaultProvider: "local-cache",
      providers: { "local-cache": { type: "local-cache", cacheDir } },
    });

    await freezeReel({
      reelDir,
      spec: {
        schemaVersion: 1,
        kind: "remotion_single",
        video: { width: 320, height: 180, aspect: "16:9", fps: 30, chunkFrames: 30 },
        slicePreset: "kogatana",
        audioMode: "mix_plan",
      },
      propsPath: rawProps,
      mixPlanPath: rawMix,
      storage,
    });

    const fakeRender = ({ startFrame, endFrame, chunkPath }: { startFrame: number; endFrame: number; chunkPath: string }) => {
      makeSolidChunkMp4(chunkPath, endFrame - startFrame + 1, 30, "navy");
    };

    const build1 = await buildReel({ reelDir, storage, renderChunkFn: fakeRender });
    assert.equal(build1.chunksTotal, 3);
    assert.equal(build1.chunksRendered, 3);
    assert.equal(build1.chunksReused, 0);
    assert.equal(countVideoFrames(build1.outPath), 90);
    assert.equal(probeMedia(build1.outPath).hasAudio, true);

    // Edit ONLY chunk 2 (fromFrame: 60..90 -> text changed)
    // With default 30-frame transition pad, chunk 0 (0..29) does NOT overlap 60..90 so chunk 0 MUST be reused!
    const propsPath = join(reelDir, "props.json");
    const editedProps = readJsonFile<{ cuts: Array<{ id: string; text: string }> }>(propsPath);
    editedProps.cuts[2].text = "Chunk 2 UPDATED";
    writeJsonFile(propsPath, editedProps);

    const lock = readJsonFile<RereelLock>(join(reelDir, "rereel.lock.json"));
    const h0Before = computeChunkSliceHash({
      props: readJsonFile<Record<string, unknown>>(rawProps),
      lock,
      templateSha256: "t",
      composition: "Main",
      entry: "src/index.ts",
      fps: 30,
      imageFormat: "jpeg",
      jpegQuality: 80,
      extraArgs: [],
      startFrame: 0,
      endFrame: 29,
      slicePreset: "kogatana",
    });
    const h0After = computeChunkSliceHash({
      props: readJsonFile<Record<string, unknown>>(propsPath),
      lock,
      templateSha256: "t",
      composition: "Main",
      entry: "src/index.ts",
      fps: 30,
      imageFormat: "jpeg",
      jpegQuality: 80,
      extraArgs: [],
      startFrame: 0,
      endFrame: 29,
      slicePreset: "kogatana",
    });
    assert.equal(h0Before, h0After, "Chunk 0 hash must remain unchanged when only Cut 3 changes");

    const build2 = await buildReel({ reelDir, storage, renderChunkFn: fakeRender });
    assert.equal(build2.chunksTotal, 3);
    assert.ok(build2.chunksReused >= 1, `Expected at least 1 reused chunk, got ${build2.chunksReused}`);
    assert.ok(build2.chunksRendered < 3, `Expected partial rebuild, got ${build2.chunksRendered}/3`);
    assert.equal(countVideoFrames(build2.outPath), 90);

    const replacedChunk = join(reelDir, "build", "chunks", "00000-00029.mp4");
    const originalChunkSha = sha256File(replacedChunk);
    makeSolidChunkMp4(replacedChunk, 30, 30, "red");
    assert.notEqual(sha256File(replacedChunk), originalChunkSha);

    const repaired = await buildReel({ reelDir, storage, renderChunkFn: fakeRender });
    assert.equal(repaired.chunksRendered, 1);
    assert.equal(repaired.chunksReused, 2);
    assert.equal(sha256File(replacedChunk), originalChunkSha);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cut-retakes drops aborted retakes and silences non-destructively", () => {
  const tmp = makeTempDir("rereel-cut-");
  try {
    const rawWav = join(tmp, "take.wav");
    makeTestWavWithSilence(rawWav);
    const origSha = sha256File(rawWav);

    // 1. Waveform silence cut (no ASR)
    const waveRes = cutRetakesAndSilence({ inputPath: rawWav, silenceDb: -35, minSilenceSec: 0.5, keepGapSec: 0.15 });
    assert.equal(waveRes.tempoRatio, 1.0);
    assert.equal(waveRes.segments.length, 3);
    assert.ok(waveRes.removedSec > 1.0);
    assert.equal(sha256File(rawWav), origSha, "Original WAV must never be modified");

    // 2. Script-guided retake pruning
    const scriptPath = join(tmp, "script.md");
    writeFileSync(scriptPath, "会議の最後、懸念の一行が消える。\nあなたの反対でも、起こることです。\n", "utf8");
    const asrPath = join(tmp, "asr.json");
    writeJsonFile(asrPath, {
      segments: [
        { start: 0.1, end: 0.9, text: "会議の最後、あ、えっと" }, // aborted false start
        { start: 1.5, end: 2.8, text: "会議の最後、懸念の一行が消える。" }, // clean take 1
        { start: 3.3, end: 4.8, text: "あなたの反対でも、起こることです。" }, // clean take 2
      ],
    });
    const asrRes = cutRetakesAndSilence({ inputPath: rawWav, asrJsonPath: asrPath, scriptPath, keepGapSec: 0.15 });
    assert.equal(asrRes.segments.length, 2);
    assert.equal(asrRes.dropped.some((d) => d.reason === "retake"), true);
    assert.equal(asrRes.segments[0].srcStartSec >= 1.4, true);
    assert.equal(sha256File(rawWav), origSha);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("patch ripple-shift and trim-segment synchronize props, mix_plan, timing, and captions.srt", () => {
  const tmp = makeTempDir("rereel-patch-");
  try {
    writeJsonFile(join(tmp, "rereel.json"), {
      schemaVersion: 1,
      kind: "remotion_single",
      video: { width: 1920, height: 1080, aspect: "16:9", fps: 30 },
      audioMode: "mix_plan",
    } satisfies RereelSpec);
    writeJsonFile(join(tmp, "rereel.lock.json"), { schemaVersion: 1, items: {} });
    writeJsonFile(join(tmp, "props.json"), {
      duration_sec: 10,
      scenes: [
        { id: "s1", start_sec: 0, end_sec: 4 },
        { id: "s2", start_sec: 4, end_sec: 10 },
      ],
    });
    writeJsonFile(join(tmp, "mix_plan.json"), {
      duration_sec: 10,
      narration: [
        { id: "seg_001", path: "media/a.wav", start_sec: 0, src_start_sec: 0, duration_sec: 3.5 },
        { id: "seg_002", path: "media/a.wav", start_sec: 4, src_start_sec: 4, duration_sec: 5.5 },
      ],
    } satisfies MixPlan);
    writeFileSync(
      join(tmp, "captions.srt"),
      "1\n00:00:00,000 --> 00:00:03,500\nFirst line\n\n2\n00:00:04,000 --> 00:00:09,500\nSecond line\n",
      "utf8",
    );

    const shifted = rippleShiftReel({ reelDir: tmp, atSec: 4, deltaSec: -1.0 });
    assert.equal(shifted.status, "patched");

    const props = readJsonFile<{ duration_sec: number; scenes: Array<{ start_sec: number; end_sec: number }> }>(join(tmp, "props.json"));
    assert.equal(props.duration_sec, 9);
    assert.equal(props.scenes[1].start_sec, 3);
    assert.equal(props.scenes[1].end_sec, 9);

    const cues = parseSrt(readFileSync(join(tmp, "captions.srt"), "utf8"));
    assert.equal(cues[1].startSec, 3);
    assert.equal(cues[1].endSec, 8.5);

    trimNarrationSegment(tmp, "seg_002", { srcStartSec: 4.2, durationSec: 5.0 });
    const mix = readJsonFile<MixPlan>(join(tmp, "mix_plan.json"));
    assert.equal(mix.narration?.[1].src_start_sec, 4.2);
    assert.equal(mix.narration?.[1].duration_sec, 5.0);

    const info = inspectReel(tmp);
    assert.equal(info.scenes.length, 2);
    assert.equal(info.narrationSegments, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("command storage provider and CLI end-to-end validate/inspect", async () => {
  const tmp = makeTempDir("rereel-cmd-");
  try {
    const storeDir = join(tmp, "mock-store");
    const srcDir = join(tmp, "src");
    const reelDir = join(tmp, "reel");
    runProcess("mkdir", ["-p", storeDir, srcDir]);
    const imgPath = join(srcDir, "frame.png");
    makeTestPng(imgPath, "crimson");
    const origSha = sha256File(imgPath);
    const propsPath = join(srcDir, "props.json");
    writeJsonFile(propsPath, { duration_sec: 1, scenes: [{ id: "s1", start_sec: 0, end_sec: 1, image_path: imgPath }] });

    const storageCfgPath = join(tmp, "storage.json");
    writeJsonFile(storageCfgPath, {
      defaultProvider: "mock",
      providers: {
        mock: {
          type: "command",
          storeCommand: `cp {path} '${storeDir}/'{sha256}.png && printf '{"uri":"mock://%s.png"}\\n' {sha256}`,
          resolveCommand: `id=$(printf '%s' {uri} | sed 's#^mock://##'); printf '{"localPath":"${storeDir}/%s"}\\n' "$id"`,
        },
      },
    });

    const cliPath = join(process.cwd(), "dist", "cli.js");
    const freezeRes = runProcess(process.execPath, [
      cliPath,
      "freeze",
      reelDir,
      "--props",
      propsPath,
      "--storage-config",
      storageCfgPath,
      "--no-keep-media",
    ]);
    const frozen = JSON.parse(freezeRes.stdout.trim()) as { status: string; lockedCount: number };
    assert.equal(frozen.status, "frozen");
    assert.equal(frozen.lockedCount, 1);

    const hydrateRes = runProcess(process.execPath, [
      cliPath,
      "hydrate",
      reelDir,
      "--storage-config",
      storageCfgPath,
    ]);
    const hydrated = JSON.parse(hydrateRes.stdout.trim()) as { status: string; fetched: number };
    assert.equal(hydrated.status, "hydrated");
    assert.equal(hydrated.fetched, 1);

    const lock = readJsonFile<RereelLock>(join(reelDir, "rereel.lock.json"));
    const rel = Object.keys(lock.items)[0];
    assert.equal(sha256File(join(reelDir, rel)), origSha);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("still renders single frames, caches unchanged frames, and reuses the bundle across props edits", async () => {
  const tmp = makeTempDir("rereel-still-");
  try {
    const srcDir = join(tmp, "src");
    const reelDir = join(tmp, "reel");
    runProcess("mkdir", ["-p", srcDir]);
    const rawProps = join(srcDir, "props.json");
    // 10 seconds at 30fps = 300 frames
    writeJsonFile(rawProps, {
      duration_sec: 10,
      scenes: [
        { id: "s01", start_sec: 0, end_sec: 4, text: "First" },
        { id: "s02", start_sec: 4, end_sec: 10, text: "Second" },
      ],
    });
    const storage = new StorageRegistry({
      defaultProvider: "local-cache",
      providers: { "local-cache": { type: "local-cache", cacheDir: join(tmp, "cas") } },
    });
    await freezeReel({
      reelDir,
      spec: {
        schemaVersion: 1,
        kind: "remotion_single",
        video: { width: 320, height: 180, aspect: "16:9", fps: 30 },
        slicePreset: "scenes",
        audioMode: "none",
      },
      propsPath: rawProps,
      storage,
    });

    let bundles = 0;
    const renderedFrames: number[] = [];
    const opts = {
      reelDir,
      storage,
      bundleFn: () => {
        bundles++;
      },
      renderStillFn: ({ frame, outPath, propsPath }: { frame: number; outPath: string; propsPath: string }) => {
        renderedFrames.push(frame);
        writeFileSync(outPath, `${frame}:${readFileSync(propsPath, "utf8")}`);
      },
    };

    const first = await renderStill({ ...opts, frames: [0, 250] });
    assert.equal(first.totalFrames, 300);
    assert.equal(first.bundleReused, false);
    assert.deepEqual(first.frames.map((f) => [f.frame, f.reused]), [[0, false], [250, false]]);
    assert.ok(first.frames.every((f) => existsSync(f.path)));
    assert.equal(bundles, 1);

    const second = await renderStill({ ...opts, frames: [0, 250] });
    assert.equal(second.bundleReused, true);
    assert.deepEqual(second.frames.map((f) => f.reused), [true, true]);
    assert.deepEqual(renderedFrames, [0, 250]);

    // Edit only scene s02: frame 0 stays cached, frame 250 re-renders, and the bundle is not rebuilt.
    const propsPath = join(reelDir, "props.json");
    const edited = readJsonFile<{ scenes: Array<{ text: string }> }>(propsPath);
    edited.scenes[1].text = "Second UPDATED";
    writeJsonFile(propsPath, edited);
    const third = await renderStill({ ...opts, frames: [0, 250] });
    assert.deepEqual(third.frames.map((f) => [f.frame, f.reused]), [[0, true], [250, false]]);
    assert.equal(third.bundleReused, true);
    assert.equal(bundles, 1);

    // --sec and --scene resolve to frames; --force re-renders.
    const bySec = await renderStill({ ...opts, secs: [1.5] });
    assert.equal(bySec.frames[0].frame, 45);
    const byScene = await renderStill({ ...opts, scene: "s02" });
    assert.equal(byScene.frames[0].frame, 210);
    const forced = await renderStill({ ...opts, frames: [0], force: true });
    assert.equal(forced.frames[0].reused, false);

    // --out as a PNG path copies the single still there.
    const outPng = join(tmp, "out", "hook.png");
    const copied = await renderStill({ ...opts, frames: [0], outPath: outPng });
    assert.equal(copied.frames[0].path, outPng);
    assert.ok(existsSync(outPng));

    await assert.rejects(renderStill({ ...opts, frames: [300] }), /out of range/);
    await assert.rejects(renderStill({ ...opts }), /requires --frame/);
    await assert.rejects(renderStill({ ...opts, scene: "missing" }), /Scene not found/);
    await assert.rejects(renderStill({ ...opts, frames: [0, 1], outPath: outPng }), /must be a directory/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function meanVolumeDb(file: string, startSec: number, durationSec: number): number {
  const res = runProcess(ffmpegBin(), [
    "-hide_banner", "-nostats", "-ss", String(startSec), "-t", String(durationSec), "-i", file,
    "-af", "volumedetect", "-f", "null", "-",
  ]);
  const m = res.stderr.match(/mean_volume:\s*(-?[\d.]+|-inf) dB/);
  return m && m[1] !== "-inf" ? Number(m[1]) : -120;
}

test("mix_plan end_card brand loops to the end, fades out and is ducked under speech like mix_audio.py", (t) => {
  const tmp = makeTempDir("rereel-endcard-");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  makeTestWav(join(tmp, "end.wav"), 2, 330);
  const result = compileAudio({
    baseDir: tmp,
    outDir: tmp,
    scope: "chapter",
    plan: {
      duration_sec: 10,
      speech: [[3, 5]],
      brand: [{ path: "end.wav", role: "end_card", start_sec: 2, loop: true }],
    },
  });
  const brand = result.stems.brand;
  const body = meanVolumeDb(brand, 6, 0.8);
  // loop: the 2 s source keeps playing after 4 s
  assert.ok(body > -60, `brand should still sound at 6 s (got ${body} dB)`);
  // ducking: about -6 dB while speaking
  const ducked = meanVolumeDb(brand, 3.6, 0.8);
  assert.ok(body - ducked > 4.5 && body - ducked < 7.5, `duck depth ${body - ducked} dB`);
  // default fade_out 3.0 s finishes on the last frame
  const tail = meanVolumeDb(brand, 9.8, 0.2);
  assert.ok(body - tail > 15, `tail should decay (body ${body}, tail ${tail})`);
  // default delay 0 / fade_in 0.8: no gap at the start of the end card
  assert.ok(meanVolumeDb(brand, 2.9, 0.1) > -60);
});

test("mix_plan narration placed on the full timeline is played", (t) => {
  const tmp = makeTempDir("rereel-narration-");
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  makeTestWav(join(tmp, "narr.wav"), 1, 550);
  const result = compileAudio({
    baseDir: tmp,
    outDir: tmp,
    scope: "chapter",
    plan: { duration_sec: 4, narration: [{ path: "narr.wav", start_sec: 2 }] },
  });
  assert.ok(meanVolumeDb(result.stems.narration, 2.2, 0.6) > -40);
  assert.ok(meanVolumeDb(result.stems.narration, 0.2, 1.5) < -80);
});

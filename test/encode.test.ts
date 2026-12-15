import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  DEFAULT_ENCODE_PROFILE_DOC,
  colorConvertFilter,
  compileAudio,
  encodeAudioArgs,
  encodeContainerArgs,
  encodeProfileCandidatePaths,
  encodeVideoArgs,
  ffmpegBin,
  ffprobeBin,
  loadEncodeProfileDoc,
  resolveEncodeProfileName,
  runProcess,
  selectEncodeProfile,
} from "../src/index.js";
import { concatenateCompositeVideo } from "../src/render/compositeVideo.js";

// claude_settings の正本（存在するときだけ同梱の既定値と比べる）
const CANONICAL_PROFILE = resolve(
  process.env.REREEL_CANONICAL_ENCODE_PROFILE ??
    join(process.cwd(), "..", "claude_settings", "samurai", "templates", "remotion", "_shared", "encode_profile.json"),
);

function tempDir(prefix: string, t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== "description").map(([key, v]) => [key, stripDescriptions(v)]),
    );
  }
  return value;
}

function probeStreams(path: string): Array<Record<string, string | number>> {
  const { stdout } = runProcess(ffprobeBin(), ["-v", "error", "-show_streams", "-of", "json", path]);
  return (JSON.parse(stdout) as { streams: Array<Record<string, string | number>> }).streams;
}

function moovBeforeMdat(path: string): boolean {
  const data = readFileSync(path);
  const moov = data.indexOf("moov");
  const mdat = data.indexOf("mdat");
  return moov > 0 && mdat > 0 && moov < mdat;
}

/** SAMURAI_ENCODE_PROFILE を一時的に外す（実行環境の値でテストが揺れないように）。 */
function withoutProfileEnv(t: { after: (fn: () => void) => void }): void {
  const saved = process.env.SAMURAI_ENCODE_PROFILE;
  delete process.env.SAMURAI_ENCODE_PROFILE;
  t.after(() => {
    if (saved === undefined) delete process.env.SAMURAI_ENCODE_PROFILE;
    else process.env.SAMURAI_ENCODE_PROFILE = saved;
  });
}

test("encode profile: bundled default matches the canonical encode_profile.json", { skip: !existsSync(CANONICAL_PROFILE) }, () => {
  const canonical = JSON.parse(readFileSync(CANONICAL_PROFILE, "utf8")) as Record<string, unknown>;
  assert.equal(DEFAULT_ENCODE_PROFILE_DOC.version, canonical.version);
  assert.deepEqual(stripDescriptions(DEFAULT_ENCODE_PROFILE_DOC.profiles), stripDescriptions(canonical.profiles));
  assert.deepEqual(stripDescriptions(DEFAULT_ENCODE_PROFILE_DOC.check), stripDescriptions(canonical.check));
});

test("encode profile: name resolves explicit -> SAMURAI_ENCODE_PROFILE -> orientation", () => {
  assert.equal(resolveEncodeProfileName(undefined, 1080, 1920, {}), "short");
  assert.equal(resolveEncodeProfileName(undefined, 1920, 1080, {}), "long");
  assert.equal(resolveEncodeProfileName(undefined, 1080, 1080, {}), "short");
  assert.equal(resolveEncodeProfileName(undefined, undefined, undefined, {}), "short");
  assert.equal(resolveEncodeProfileName(undefined, 1080, 1920, { SAMURAI_ENCODE_PROFILE: "long" }), "long");
  assert.equal(resolveEncodeProfileName("auto", 1920, 1080, { SAMURAI_ENCODE_PROFILE: "auto" }), "long");
  assert.equal(resolveEncodeProfileName("short", 1920, 1080, { SAMURAI_ENCODE_PROFILE: "long" }), "short");
  assert.throws(() => resolveEncodeProfileName(undefined, 1, 1, { SAMURAI_ENCODE_PROFILE: "wide" }), /short, long or auto/);
});

test("encode profile: JSON lookup order is env path -> ~/.samurai templates -> bundled default", (t) => {
  const home = tempDir("rereel-encode-home-", t);
  assert.deepEqual(loadEncodeProfileDoc({ env: {}, homeDir: home }), { doc: DEFAULT_ENCODE_PROFILE_DOC, path: null });

  const custom = structuredClone(DEFAULT_ENCODE_PROFILE_DOC);
  custom.profiles.short.audio.bitrate = "160k";
  const shortTemplate = join(home, ".samurai", "templates", "remotion", "short", "src", "shared", "encode", "encode_profile.json");
  mkdirSync(join(shortTemplate, ".."), { recursive: true });
  writeFileSync(shortTemplate, JSON.stringify(custom));
  const fromTemplate = loadEncodeProfileDoc({ env: {}, homeDir: home });
  assert.equal(fromTemplate.path, shortTemplate);
  assert.equal(fromTemplate.doc.profiles.short.audio.bitrate, "160k");

  const basicTemplate = join(home, ".samurai", "templates", "remotion", "basic", "src", "shared", "encode", "encode_profile.json");
  mkdirSync(join(basicTemplate, ".."), { recursive: true });
  writeFileSync(basicTemplate, JSON.stringify(DEFAULT_ENCODE_PROFILE_DOC));
  assert.equal(loadEncodeProfileDoc({ env: {}, homeDir: home }).path, basicTemplate);

  const envPath = join(home, "custom.json");
  custom.profiles.short.audio.bitrate = "96k";
  writeFileSync(envPath, JSON.stringify(custom));
  const env = { SAMURAI_ENCODE_PROFILE_PATH: envPath };
  assert.equal(encodeProfileCandidatePaths({ env, homeDir: home })[0], envPath);
  assert.equal(selectEncodeProfile({ env, homeDir: home, width: 1080, height: 1920 }).profile.audio.bitrate, "96k");
  // 環境変数のパスが無ければ次の候補へ進む
  assert.equal(loadEncodeProfileDoc({ env: { SAMURAI_ENCODE_PROFILE_PATH: join(home, "missing.json") }, homeDir: home }).path, basicTemplate);

  writeFileSync(envPath, "{ broken");
  assert.throws(() => loadEncodeProfileDoc({ env, homeDir: home }), /Cannot read encode_profile.json/);
  writeFileSync(envPath, JSON.stringify({ version: 1, profiles: { short: DEFAULT_ENCODE_PROFILE_DOC.profiles.short } }));
  assert.throws(() => loadEncodeProfileDoc({ env, homeDir: home }), /no "long" profile/);
});

test("encode profile: ffmpeg arguments match encode_profile.py", () => {
  const { short, long } = DEFAULT_ENCODE_PROFILE_DOC.profiles;
  assert.deepEqual(encodeVideoArgs(short, 30), [
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "8M", "-maxrate", "12M", "-bufsize", "16M",
    "-g", "15", "-bf", "2", "-profile:v", "high", "-level:v", "4.1",
    "-x264-params", "open-gop=0:colorprim=bt709:transfer=bt709:colormatrix=bt709",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
  ]);
  const short60 = encodeVideoArgs(short, 60);
  assert.deepEqual(short60.slice(4, 14), ["-b:v", "12M", "-maxrate", "18M", "-bufsize", "24M", "-g", "30", "-bf", "2"]);
  assert.equal(short60[short60.indexOf("-level:v") + 1], "4.2");
  const long24 = encodeVideoArgs(long, 24);
  assert.equal(long24[long24.indexOf("-level:v") + 1], "4.2");
  assert.equal(long24[long24.indexOf("-g") + 1], "12");
  assert.equal(long24[long24.indexOf("-b:v") + 1], "8M");
  assert.equal(encodeVideoArgs(long, 120)[5], "12M");
  assert.ok(!encodeVideoArgs(long, 30).includes("-crf"));
  assert.deepEqual(encodeAudioArgs(short), ["-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"]);
  assert.deepEqual(encodeAudioArgs(long), ["-c:a", "aac", "-b:a", "384k", "-ar", "48000", "-ac", "2"]);
  assert.deepEqual(encodeContainerArgs(long), ["-movflags", "+faststart"]);
  assert.equal(colorConvertFilter("bt470bg"), "colorspace=all=bt709:iall=bt470bg:fast=1");
  assert.equal(colorConvertFilter("smpte170m", short), "colorspace=all=bt709:iall=smpte170m:fast=1");
  assert.equal(colorConvertFilter("bt709"), null);
  assert.equal(colorConvertFilter(undefined), null);
});

test("compileAudio mux keeps the video stream and its colour tags, and encodes audio per profile", (t) => {
  withoutProfileEnv(t);
  const tmp = tempDir("rereel-encode-mux-", t);
  // 無音だと AAC のビットレートが目標に届かないため、ノイズのナレーションを敷く
  runProcess(ffmpegBin(), ["-y", "-v", "error", "-f", "lavfi", "-i", "anoisesrc=d=2:c=pink:r=48000:a=0.3", "-ac", "2", join(tmp, "narr.wav")]);
  const plan = () => ({ duration_sec: 2, narration: [{ path: "narr.wav", start_sec: 0 }] });
  for (const [width, height] of [[180, 320], [320, 180]] as const) {
    const video = join(tmp, `video-${width}x${height}.mp4`);
    runProcess(ffmpegBin(), [
      "-y", "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30:d=2`,
      // Remotion がプロファイルで書き出した動画と同じ bt709 のタグを付ける
      ...encodeVideoArgs(DEFAULT_ENCODE_PROFILE_DOC.profiles.short, 30), video,
    ]);
    const outVideoPath = join(tmp, `out-${width}x${height}.mp4`);
    compileAudio({ baseDir: tmp, outDir: join(tmp, `mix-${width}`), plan: plan(), scope: "chapter", videoPath: video, outVideoPath });
    const expected = selectEncodeProfile({ width, height });
    assert.equal(expected.name, width > height ? "long" : "short");
    const [v, a] = [probeStreams(outVideoPath).find((s) => s.codec_type === "video")!, probeStreams(outVideoPath).find((s) => s.codec_type === "audio")!];
    assert.equal(v.color_space, "bt709");
    assert.equal(v.color_primaries, "bt709");
    assert.equal(v.color_transfer, "bt709");
    assert.equal(v.color_range, "tv");
    assert.equal(a.codec_name, "aac");
    assert.equal(a.sample_rate, "48000");
    assert.equal(a.channels, 2);
    assert.ok(moovBeforeMdat(outVideoPath), "faststart: moov must precede mdat");
  }
  // 明示指定は縦横より優先する
  const vertical = join(tmp, "video-180x320.mp4");
  const forced = join(tmp, "forced-long.mp4");
  compileAudio({
    baseDir: tmp, outDir: join(tmp, "mix-forced"), plan: plan(), scope: "chapter",
    videoPath: vertical, outVideoPath: forced, encodeProfile: "long",
  });
  const short = probeStreams(join(tmp, "out-180x320.mp4")).find((s) => s.codec_type === "audio")!;
  const long = probeStreams(forced).find((s) => s.codec_type === "audio")!;
  assert.ok(Number(short.bit_rate) > 90_000 && Number(short.bit_rate) < 160_000, `short audio ${short.bit_rate}`);
  assert.ok(Number(long.bit_rate) > Number(short.bit_rate) * 1.5, `long audio ${long.bit_rate} vs short ${short.bit_rate}`);
});

test("composite re-encode uses the profile video settings and converts bt601 sources to bt709", (t) => {
  withoutProfileEnv(t);
  const tmp = tempDir("rereel-encode-composite-", t);
  const bt601 = join(tmp, "bt601.mp4");
  const plain = join(tmp, "plain.mp4");
  runProcess(ffmpegBin(), [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=24:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-colorspace", "bt470bg", "-color_primaries", "bt470bg", "-color_trc", "smpte170m", bt601,
  ]);
  runProcess(ffmpegBin(), [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=30:d=1", "-c:v", "mpeg4", plain,
  ]);
  const build = join(tmp, "build");
  mkdirSync(build);
  const out = concatenateCompositeVideo([bt601, plain], { width: 180, height: 320, fps: 30, aspect: "9:16" }, build);
  for (const part of [join(build, "composite-part-0.video.mp4"), join(build, "composite-part-1.video.mp4"), out]) {
    const v = probeStreams(part).find((s) => s.codec_type === "video")!;
    assert.equal(v.codec_name, "h264");
    assert.equal(v.profile, "High");
    assert.equal(v.level, 41);
    assert.equal(v.pix_fmt, "yuv420p");
    assert.equal(v.color_space, "bt709");
    assert.equal(v.color_primaries, "bt709");
    assert.equal(v.color_transfer, "bt709");
    assert.equal(v.color_range, "tv");
    assert.ok(moovBeforeMdat(part));
  }
  // x264 の SEI に目標ビットレート（rc=abr bitrate=8000）が書かれている
  const sei = readFileSync(join(build, "composite-part-0.video.mp4")).toString("latin1");
  assert.match(sei, /rc=abr .*bitrate=8000 /);
  assert.match(sei, /bframes=2 /);
  assert.match(sei, /keyint=15 /);
});

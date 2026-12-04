import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import {
  S3CompatibleStorageProvider,
  StorageRegistry,
  extractPropsSlice,
  readJsonFile,
  swapLockedAsset,
  writeJsonFile,
} from "../src/index.js";
import type { RereelLock, RereelSpec, StorageConfig } from "../src/index.js";
import { swapBundleAsset } from "../src/edit/patcher.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function runCli(args: string[]) {
  const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, result.stdout);
  return { status: result.status, body: JSON.parse(lines[0]) };
}

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rereel-regression-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reelDir = join(dir, "reel");
  const configPath = join(dir, "storage.json");
  const config: StorageConfig = {
    defaultProvider: "test-cache",
    providers: { "test-cache": { type: "local-cache", cacheDir: join(dir, "cas") } },
  };
  writeJsonFile(configPath, config);
  const spec: RereelSpec = {
    schemaVersion: 1,
    kind: "remotion_single",
    video: {
      width: 320, height: 180, aspect: "16:9", fps: 30, chunkFrames: 150,
      imageFormat: "png", jpegQuality: 76, concurrency: 1, remotionArgs: ["--timeout", "60000"],
    },
    slicePreset: "custom",
    customSlices: [{ arrayPath: "timeline.cards", startSecKey: "start", endSecKey: "end" }],
    audioMode: "mix_plan",
    propsFile: "custom-props.json",
    mixPlanFile: "custom-mix.json",
    lockFile: "custom-lock.json",
    timingFile: "custom-timing.json",
    captionsFile: "custom-captions.srt",
    chaptersFile: "custom-chapters.json",
  };
  const specPath = join(reelDir, "rereel.json");
  const propsPath = join(reelDir, spec.propsFile!);
  const mixPath = join(reelDir, spec.mixPlanFile!);
  const lockPath = join(reelDir, spec.lockFile!);
  writeJsonFile(specPath, spec);
  return { dir, reelDir, spec, specPath, propsPath, mixPath, lockPath, configPath };
}

test("CLI re-freeze keeps existing spec fields and unhydrated assets", (t) => {
  const f = makeFixture(t);
  const asset = join(f.dir, "still.svg");
  const audio = join(f.dir, "narration.wav");
  writeFileSync(asset, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(audio, "audio fixture");
  writeJsonFile(f.propsPath, { background: asset });
  writeJsonFile(f.mixPath, { narration: [{ path: audio, start_sec: 0, duration_sec: 1 }] });
  writeJsonFile(f.specPath, { ...f.spec, parts: [{ id: "intro", kind: "media", mediaPath: asset }] });
  writeJsonFile(join(f.reelDir, f.spec.timingFile!), { duration_sec: 1 });
  writeFileSync(join(f.reelDir, f.spec.captionsFile!), "");
  writeJsonFile(join(f.reelDir, f.spec.chaptersFile!), { chapters: [] });

  const initial = runCli(["freeze", "--no-keep-media", f.reelDir, "--storage-config", f.configPath]);
  assert.equal(initial.status, 0, JSON.stringify(initial.body));
  assert.equal(initial.body.storedCount, 2);
  assert.equal(existsSync(join(f.reelDir, "media")), false);
  const lock = readFileSync(f.lockPath);
  const spec = readJsonFile<RereelSpec>(f.specPath);
  assert.match(spec.parts![0].mediaPath!, /^media\//);

  const again = runCli(["freeze", f.reelDir, "--fps", "24", "--storage-config", f.configPath]);
  assert.equal(again.status, 0, JSON.stringify(again.body));
  assert.equal(again.body.lockedCount, 2);
  assert.equal(again.body.storedCount, 0);
  assert.deepEqual(readFileSync(f.lockPath), lock);
  assert.deepEqual(readJsonFile(f.specPath), { ...spec, video: { ...spec.video, fps: 24 } });
  assert.equal(existsSync(join(f.reelDir, "props.json")), false);

  const hydrate = runCli(["hydrate", f.reelDir, "--storage-config", f.configPath]);
  assert.equal(hydrate.status, 0, JSON.stringify(hydrate.body));
  assert.equal(hydrate.body.fetched, 2);
  assert.equal(runCli(["validate", f.reelDir, "--check-media"]).body.valid, true);
});

test("re-freeze preserves hydrated template paths and detects local replacements", (t) => {
  const f = makeFixture(t);
  const template = join(f.dir, "template");
  const fontPath = "fonts/test.woff2";
  mkdirSync(join(template, "public", "fonts"), { recursive: true });
  writeFileSync(join(template, "public", fontPath), "template font");
  writeJsonFile(f.propsPath, { font: fontPath });
  const storageArgs = ["--storage-config", f.configPath, "--template-dir", template];

  const initial = runCli(["freeze", f.reelDir, ...storageArgs]);
  assert.equal(initial.status, 0, JSON.stringify(initial.body));
  assert.equal(initial.body.templateCount, 1);
  const hydrated = runCli(["hydrate", f.reelDir, ...storageArgs]);
  assert.equal(hydrated.status, 0, JSON.stringify(hydrated.body));
  assert.equal(readFileSync(join(f.reelDir, fontPath), "utf8"), "template font");

  const again = runCli(["freeze", f.reelDir, ...storageArgs]);
  assert.equal(again.status, 0, JSON.stringify(again.body));
  assert.equal(again.body.storedCount, 0);
  assert.equal(again.body.rereelSha256, initial.body.rereelSha256);
  assert.equal(readJsonFile<RereelLock>(f.lockPath).items[fontPath].source, "template");

  writeFileSync(join(f.reelDir, fontPath), "different local font");
  const replaced = runCli(["freeze", f.reelDir, ...storageArgs]);
  assert.equal(replaced.status, 0, JSON.stringify(replaced.body));
  assert.equal(replaced.body.storedCount, 1);
  const props = readJsonFile<{ font: string }>(f.propsPath);
  assert.match(props.font, /^media\//);
  assert.equal(readJsonFile<RereelLock>(f.lockPath).items[props.font].source, "storage");
});

test("Boolean flags leave positional arguments and numeric options available", (t) => {
  const f = makeFixture(t);
  writeJsonFile(f.propsPath, { duration_sec: 5 });
  writeJsonFile(f.lockPath, {
    schemaVersion: 1,
    items: {
      "media/missing.svg": { source: "storage", uri: "cache://missing", sha256: "123", kind: "svg", bytes: 1 },
    },
  });
  for (const args of [["--check-media", f.reelDir], [f.reelDir, "--check-media=true"]]) {
    const validation = runCli(["validate", ...args]);
    assert.equal(validation.status, 1);
    assert.equal(validation.body.errors[0].code, "MEDIA_NOT_HYDRATED");
  }
  assert.equal(runCli(["validate", "--check-media=false", f.reelDir]).body.valid, true);
  assert.match(runCli(["hydrate", "--offline", f.reelDir]).body.error, /offline/i);
  const ripple = runCli(["patch", f.reelDir, "ripple-shift", "--at-sec", "2", "--delta-sec", "-0.5"]);
  assert.equal(ripple.status, 0, JSON.stringify(ripple.body));
  assert.equal(ripple.body.deltaSec, -0.5);
});

test("CLI freeze accepts an external composite spec and reuses existing asset URIs", (t) => {
  const f = makeFixture(t);
  const asset = join(f.dir, "intro.mp4");
  const specInput = join(f.dir, "composite.json");
  const uriInput = join(f.dir, "known.json");
  const uri = "asset://existing-intro";
  writeFileSync(asset, "intro fixture");
  writeJsonFile(specInput, { ...f.spec, kind: "composite_merge", parts: [{ id: "intro", kind: "media", mediaPath: asset }] });
  writeJsonFile(uriInput, { [asset]: uri });

  const result = runCli([
    "freeze", f.reelDir, "--spec", specInput, "--known-uris", uriInput,
    "--fps", "24", "--no-keep-media", "--storage-config", f.configPath,
  ]);
  assert.equal(result.status, 0, JSON.stringify(result.body));
  assert.equal(result.body.storedCount, 0);
  const spec = readJsonFile<RereelSpec>(f.specPath);
  assert.equal(spec.kind, "composite_merge");
  assert.equal(spec.video.fps, 24);
  assert.equal(spec.template, undefined);
  const lock = readJsonFile<RereelLock>(f.lockPath);
  assert.equal(lock.items[spec.parts![0].mediaPath!].uri, uri);
  assert.equal(runCli(["freeze", f.reelDir, "--spec"]).status, 2);
});

test("CLI swap registers new local media and reuses locked keys without breaking the bundle", (t) => {
  const f = makeFixture(t);
  const old = join(f.dir, "old.svg");
  const next = join(f.reelDir, "next.svg");
  writeFileSync(old, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(next, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"/></svg>');
  writeJsonFile(f.propsPath, { background: old });
  writeJsonFile(f.mixPath, { poster: old });
  writeJsonFile(f.specPath, { ...f.spec, kind: "composite_merge", parts: [{ id: "intro", kind: "media", mediaPath: old }] });
  const storageArgs = ["--storage-config", f.configPath];
  assert.equal(runCli(["freeze", f.reelDir, ...storageArgs]).status, 0);
  const [oldRef] = Object.keys(readJsonFile<RereelLock>(f.lockPath).items);
  const patch = (from: string, to: string, extraArgs: string[] = []) => runCli([
    "patch", f.reelDir, "swap-asset", "--old", from, "--new", to, ...storageArgs, ...extraArgs,
  ]);
  const tracked = [f.specPath, f.propsPath, f.mixPath, f.lockPath];
  const original = tracked.map((path) => readFileSync(path));
  assert.equal(patch(oldRef, "missing.svg").status, 2);
  assert.equal(patch(oldRef, "next.svg", ["--provider", "http"]).status, 2);
  assert.deepEqual(tracked.map((path) => readFileSync(path)), original);
  assert.deepEqual(patch("unused", "next.svg").body, { status: "patched", replacements: 0 });
  assert.deepEqual(patch(oldRef, "next.svg").body, { status: "patched", replacements: 3 });
  const lock = readJsonFile<RereelLock>(f.lockPath);
  const newRef = Object.keys(lock.items).find((key) => key !== oldRef)!;
  assert.match(newRef, /^media\/next_/);
  assert.equal(readJsonFile<{ background: string }>(f.propsPath).background, newRef);
  assert.equal(readJsonFile<{ poster: string }>(f.mixPath).poster, newRef);
  assert.equal(readJsonFile<RereelSpec>(f.specPath).parts?.[0].mediaPath, newRef);
  assert.equal(runCli(["validate", "--check-media", f.reelDir]).body.valid, true);
  assert.equal(patch(newRef, oldRef).body.replacements, 3);
  assert.deepEqual(readJsonFile(f.lockPath), lock);

  const syncRef = "media/sync.svg";
  assert.equal(swapLockedAsset(f.reelDir, oldRef, syncRef, lock.items[oldRef]).replacements, 3);
  assert.deepEqual(readJsonFile<RereelLock>(f.lockPath).items[syncRef], lock.items[oldRef]);
});

test("each slice preset only filters collections it knows", () => {
  const later = [{ start_sec: 8, end_sec: 9, text: "Later" }];
  const props = {
    edit: { cuts: later, transition: "crossfade" },
    scenes: { scenes: later, theme: "dark" },
    dialogue: later,
    images: { shots: later, seed: 12 },
    structure: { sections: later, tempo: 120 },
    overlays: later,
    hook: { start_sec: 8, end_sec: 9, text: "A hook" },
    audio: { voice_path: "media/voice.wav" },
  };
  const slice = (preset: RereelSpec["slicePreset"]) => extractPropsSlice(props, 0, 49, 30, preset);
  const kogatana = slice("kogatana");
  assert.deepEqual(kogatana.edit, { cuts: [], transition: "crossfade" });
  assert.deepEqual(kogatana.scenes, props.scenes);
  assert.deepEqual(kogatana.overlays, []);
  assert.equal(kogatana.hook, null);
  assert.deepEqual(slice("auto"), kogatana);

  const scenes = slice("scenes");
  assert.deepEqual(scenes.scenes, { scenes: [], theme: "dark" });
  assert.deepEqual(scenes.dialogue, []);
  assert.deepEqual(scenes.edit, props.edit);

  const lyrics = slice("lyrics");
  assert.deepEqual(lyrics.images, { shots: [], seed: 12 });
  assert.deepEqual(lyrics.structure, { sections: [], tempo: 120 });
  assert.deepEqual(lyrics.dialogue, later);

  assert.deepEqual(slice("custom").dialogue, []);
  const generic = extractPropsSlice({ dialogue: later, audio: props.audio }, 0, 49, 30, "auto", undefined, true);
  assert.deepEqual(generic, { dialogue: [], audio: props.audio });
  assert.deepEqual(extractPropsSlice({ scenes: props.scenes }, 0, 49, 30), { scenes: { scenes: [], theme: "dark" } });
});

test("asset swap preserves bundle edits made during a storage upload", async (t) => {
  const f = makeFixture(t);
  const next = join(f.dir, "next.svg");
  const oldRef = "media/original.svg";
  writeFileSync(next, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeJsonFile(f.propsPath, { background: oldRef });
  writeJsonFile(f.lockPath, { schemaVersion: 1, items: {} });
  const before = readFileSync(f.lockPath);
  const storage = new StorageRegistry(readJsonFile<StorageConfig>(f.configPath));
  const provider = storage.get();
  const edited = { background: oldRef, theme: "dark" };
  t.mock.method(provider, "store", async () => {
    writeJsonFile(f.propsPath, edited);
    return "file:///test/replacement.svg";
  });

  await assert.rejects(swapBundleAsset(f.reelDir, oldRef, next, storage), /Bundle changed/);
  assert.deepEqual(readJsonFile(f.propsPath), edited);
  assert.deepEqual(readFileSync(f.lockPath), before);
});

test("S3 signs AWS requests for the bucket region and keeps auto for compatible endpoints", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rereel-s3-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const accessKeyEnv = "REREEL_TEST_SIGN_ACCESS";
  const secretKeyEnv = "REREEL_TEST_SIGN_SECRET";
  process.env[accessKeyEnv] = "test-key";
  process.env[secretKeyEnv] = "test-secret";
  t.after(() => {
    delete process.env[accessKeyEnv];
    delete process.env[secretKeyEnv];
  });
  let host: string | undefined;
  let scope: string | undefined;
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    host = url.host;
    scope = new Headers(options.headers).get("Authorization")?.match(/Credential=test-key\/\d{8}\/([^/]+)\/s3/)?.[1];
    return new Response("asset");
  });
  for (const [endpoint, region, expectedHost, expectedRegion] of [
    [undefined, undefined, "s3.us-east-1.amazonaws.com", "us-east-1"],
    [undefined, "auto", "s3.us-east-1.amazonaws.com", "us-east-1"],
    [undefined, "ap-northeast-1", "s3.ap-northeast-1.amazonaws.com", "ap-northeast-1"],
    ["https://s3.eu-west-1.amazonaws.com/", undefined, "s3.eu-west-1.amazonaws.com", "eu-west-1"],
    ["https://s3.dualstack.us-west-2.amazonaws.com", "auto", "s3.dualstack.us-west-2.amazonaws.com", "us-west-2"],
    ["https://account.r2.cloudflarestorage.com", undefined, "account.r2.cloudflarestorage.com", "auto"],
  ]) {
    const provider = new S3CompatibleStorageProvider("test", { type: "s3", bucket: "test", endpoint, region, accessKeyEnv, secretKeyEnv });
    await provider.resolve({ uri: "s3://test/item", destPath: join(dir, "item") });
    assert.equal(host, expectedHost);
    assert.equal(scope, expectedRegion);
  }
});

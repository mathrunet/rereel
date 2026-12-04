import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { StorageRegistry, buildReel, ffmpegBin, freezeReel, probeMedia, runProcess, sha256File, writeJsonFile } from "../src/index.js";
import { resolveTemplateDirectory, stageTemplateWorkspace } from "../src/render/templateStage.js";
import type { RereelSpec } from "../src/types.js";

function localStorage(root: string): StorageRegistry {
  return new StorageRegistry({
    defaultProvider: "cache", providers: { cache: { type: "local-cache", cacheDir: join(root, "cas") } },
  });
}

test("resolves a Kogatana archive with its package under remotion/", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rereel-template-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const templateRoot = join(root, "template");
  writeJsonFile(join(templateRoot, "remotion", "package.json"), { name: "kogatana-fixture", fixture: root });
  const archive = join(root, "template.tar.gz");
  runProcess("tar", ["-czf", archive, "-C", templateRoot, "remotion"]);
  const storage = localStorage(root);
  const uri = await storage.get().store({ localPath: archive, kind: "archive", sha256: sha256File(archive) });
  const spec = {
    source: "storage", name: "kogatana-fixture", uri, composition: "Chapter", archiveSha256: sha256File(archive),
  } as const;
  const resolved = await resolveTemplateDirectory(spec, root, storage);
  t.after(() => rmSync(dirname(resolved), { recursive: true, force: true }));
  assert.equal(basename(resolved), "remotion");
  assert.ok(existsSync(join(resolved, "package.json")));
  assert.equal(await resolveTemplateDirectory(spec, root, storage), resolved);
  await assert.rejects(
    resolveTemplateDirectory({ ...spec, archiveSha256: "0".repeat(64) }, root, storage),
    /SHA-256 does not match/,
  );
  const bundleSpec: RereelSpec = {
    schemaVersion: 1, kind: "remotion_chapter", audioMode: "none", template: spec,
    video: { width: 160, height: 90, fps: 30, aspect: "16:9" },
  };
  await assert.rejects(stageTemplateWorkspace(bundleSpec, root, storage, resolved), /cannot override/);

  const reelDir = join(root, "reel");
  mkdirSync(join(reelDir, "build", "template", "node_modules"), { recursive: true });
  writeJsonFile(join(reelDir, "rereel.json"), bundleSpec);
  writeJsonFile(join(reelDir, "props.json"), { duration_sec: 1 });
  // Archive staging and hydration must succeed without an external override.
  await assert.rejects(buildReel({ reelDir, storage }), /Could not find Remotion entry/);
});

test("composite normalizes different frame rates, encoders and stream layouts before joining", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rereel-composite-video-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opening = join(root, "opening clip's source.mp4");
  const chapter = join(root, "chapter.mp4");
  runProcess(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "color=red:s=128x96:r=24:d=1",
    "-f", "lavfi", "-i", "sine=d=1.3", "-c:v", "mpeg4", "-c:a", "aac", opening,
  ]);
  runProcess(ffmpegBin(), [
    "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=30:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", chapter,
  ]);
  const storage = localStorage(root);
  const reelDir = join(root, "reel");
  const spec: RereelSpec = {
    schemaVersion: 1, kind: "composite_merge", audioMode: "none",
    video: { width: 160, height: 90, aspect: "16:9", fps: 30 },
    parts: [
      { id: "opening", kind: "media", mediaPath: opening },
      { id: "chapter", kind: "media", mediaPath: chapter },
    ],
  };
  await freezeReel({ reelDir, spec, storage });
  const result = await buildReel({ reelDir, storage });
  const media = probeMedia(result.outPath);
  assert.equal(result.totalFrames, 60);
  assert.equal(media.durationSec, 2);
  assert.equal(media.fps, 30);
  assert.equal(media.avgFps, 30);
  assert.equal(media.width, 160);
  assert.equal(media.height, 90);
  assert.equal(media.hasAudio, false);
  runProcess(ffmpegBin(), ["-v", "error", "-xerror", "-i", result.outPath, "-f", "null", "-"]);
});

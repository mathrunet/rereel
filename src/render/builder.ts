/**
 * Incremental chunk-cached Remotion builder + composite merge compiler.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compileAudio } from "../audio/audioCompiler.js";
import { hydrateReel } from "../bundle/hydrate.js";
import type { StorageRegistry } from "../storage/provider.js";
import type { MixPlan, RereelLock, RereelSpec } from "../types.js";
import {
  EXIT_FAIL,
  EXIT_USAGE,
  RereelError,
  countVideoFrames,
  fastCopyFile,
  ffmpegBin,
  probeMedia,
  readJsonFile,
  runProcess,
  sha256File,
  writeJsonFile,
} from "../utils.js";
import { computeChunkSliceHash } from "./sliceHash.js";
import { computeTemplateSourceSha, detectTemplateEntry, resolveRemotionBin, stageTemplateWorkspace } from "./templateStage.js";

interface ChunkManifestEntry {
  key: string;
  frames: number;
  sha256: string;
  renderedAt: string;
}

interface ChunkManifest {
  chunks: Record<string, ChunkManifestEntry>;
}

export interface BuildReelOptions {
  reelDir: string;
  storage: StorageRegistry;
  outPath?: string;
  templateDir?: string;
  offline?: boolean;
  /** Optional custom renderer hook for testing or alternative renderers. */
  renderChunkFn?: (args: {
    startFrame: number;
    endFrame: number;
    chunkPath: string;
    propsPath: string;
    workTemplateDir: string;
    spec: RereelSpec;
  }) => void;
}

export interface BuildReelResult {
  status: "built";
  reelDir: string;
  outPath: string;
  sha256: string;
  totalFrames: number;
  fps: number;
  chunksTotal: number;
  chunksRendered: number;
  chunksReused: number;
}

function inferDurationSec(props: Record<string, unknown>, timingPath?: string): number {
  if (timingPath && existsSync(timingPath)) {
    const timing = readJsonFile<{ duration_sec?: number }>(timingPath);
    if (typeof timing.duration_sec === "number" && timing.duration_sec > 0) {
      return timing.duration_sec;
    }
  }
  if (typeof props.duration_sec === "number" && props.duration_sec > 0) return props.duration_sec;
  if (typeof props.durationSec === "number" && props.durationSec > 0) return props.durationSec;
  if (typeof props.durationInFrames === "number" && typeof props.fps === "number" && props.fps > 0) {
    return props.durationInFrames / props.fps;
  }
  if (props.clip && typeof props.clip === "object") {
    const c = props.clip as { start_sec?: number; end_sec?: number };
    if (typeof c.start_sec === "number" && typeof c.end_sec === "number" && c.end_sec > c.start_sec) {
      return c.end_sec - c.start_sec;
    }
  }
  if (props.outline && typeof props.outline === "object") {
    const o = props.outline as { duration_sec?: number };
    if (typeof o.duration_sec === "number" && o.duration_sec > 0) return o.duration_sec;
  }
  throw new RereelError("Cannot determine video duration_sec from props.json or timing.json", EXIT_USAGE);
}

/**
 * Derives a MixPlan from standard Remotion template props (`basic`, `short`, `short_anime`, `lyrics_pv`)
 * when an explicit `mix_plan.json` is not provided.
 */
export function deriveMixPlanFromProps(props: Record<string, unknown>, durationSec: number): MixPlan | null {
  const narration: NonNullable<MixPlan["narration"]> = [];
  const bgm: NonNullable<MixPlan["bgm"]> = [];

  if (typeof props.audio_path === "string" && props.audio_path) {
    const clip = (props.clip ?? {}) as { start_sec?: number; end_sec?: number; fade_in_sec?: number; fade_out_sec?: number };
    bgm.push({
      path: props.audio_path,
      start_sec: 0,
      end_sec: durationSec,
      src_start_sec: clip.start_sec ?? 0,
      loop: false,
      fade_in_sec: clip.fade_in_sec ?? 0,
      fade_out_sec: clip.fade_out_sec ?? 0,
    });
  }

  const audio = (props.audio ?? {}) as Record<string, unknown>;
  if (typeof audio.bgm_path === "string" && audio.bgm_path) {
    bgm.push({ path: audio.bgm_path, start_sec: 0, end_sec: durationSec, loop: true });
  }
  if (typeof audio.voice_path === "string" && audio.voice_path) {
    narration.push({ path: audio.voice_path, start_sec: 0, duration_sec: durationSec });
  }
  if (Array.isArray(audio.tracks)) {
    for (const t of audio.tracks as Array<Record<string, unknown>>) {
      if (typeof t.path === "string") {
        bgm.push({
          path: t.path,
          start_sec: Number(t.start_sec ?? 0),
          end_sec: t.end_sec !== undefined ? Number(t.end_sec) : durationSec,
          loop: Boolean(t.loop ?? false),
          fade_in_sec: Number(t.fade_in_sec ?? 0),
          fade_out_sec: Number(t.fade_out_sec ?? 0),
        });
      }
    }
  }

  // Per-scene narration (e.g. `short` template)
  if (props.hook && typeof props.hook === "object") {
    const h = props.hook as Record<string, unknown>;
    if (typeof h.narration_path === "string" && h.narration_path) {
      narration.push({
        path: h.narration_path,
        start_sec: Number(h.start_sec ?? 0),
        duration_sec: Math.max(0.05, Number(h.end_sec ?? 3) - Number(h.start_sec ?? 0)),
      });
    }
  }
  if (Array.isArray(props.scenes)) {
    for (const s of props.scenes as Array<Record<string, unknown>>) {
      if (typeof s.narration_path === "string" && s.narration_path) {
        narration.push({
          path: s.narration_path,
          start_sec: Number(s.start_sec ?? 0),
          duration_sec: Math.max(0.05, Number(s.end_sec ?? durationSec) - Number(s.start_sec ?? 0)),
        });
      }
    }
  }
  if (Array.isArray(props.dialogue)) {
    for (const d of props.dialogue as Array<Record<string, unknown>>) {
      if (typeof d.voice_path === "string" && d.voice_path) {
        narration.push({
          path: d.voice_path,
          start_sec: Number(d.start_sec ?? 0),
          duration_sec: Math.max(0.05, Number(d.end_sec ?? durationSec) - Number(d.start_sec ?? 0)),
          text: typeof d.text === "string" ? d.text : undefined,
        });
      }
    }
  }

  if (narration.length === 0 && bgm.length === 0) return null;
  return { duration_sec: durationSec, narration, bgm };
}

async function buildCompositeMerge(options: BuildReelOptions, spec: RereelSpec): Promise<BuildReelResult> {
  const reelDir = resolve(options.reelDir);
  await hydrateReel({ reelDir, storage: options.storage, offline: options.offline });

  const buildDir = join(reelDir, "build");
  mkdirSync(buildDir, { recursive: true });
  const parts = spec.parts ?? [];
  if (parts.length === 0) {
    throw new RereelError("composite_merge rereel.json has no parts[]", EXIT_USAGE);
  }

  const videoParts: string[] = [];
  let totalChunks = 0;
  let renderedChunks = 0;
  let reusedChunks = 0;

  for (const part of parts) {
    if (part.kind === "chapter") {
      if (!part.reelDir) throw new RereelError(`Part "${part.id}" missing reelDir`, EXIT_USAGE);
      const childDir = resolve(reelDir, part.reelDir);
      const childRes = await buildReel({
        reelDir: childDir,
        storage: options.storage,
        offline: options.offline,
        templateDir: options.templateDir,
        renderChunkFn: options.renderChunkFn,
      });
      videoParts.push(childRes.outPath);
      totalChunks += childRes.chunksTotal;
      renderedChunks += childRes.chunksRendered;
      reusedChunks += childRes.chunksReused;
    } else {
      if (!part.mediaPath) throw new RereelError(`Part "${part.id}" missing mediaPath`, EXIT_USAGE);
      const abs = resolve(reelDir, part.mediaPath);
      if (!existsSync(abs)) {
        throw new RereelError(`Composite media part not found: ${abs}`, EXIT_FAIL);
      }
      videoParts.push(abs);
    }
  }

  // Concatenate muted video streams
  const concatList = join(buildDir, "concat_parts.txt");
  writeFileSync(
    concatList,
    videoParts.map((p) => `file '${p.replace(/'/g, "'\\''")}'\n`).join(""),
    "utf8",
  );
  const mutedFinal = join(buildDir, "final.video.mp4");
  const copyRes = runProcess(
    ffmpegBin(),
    ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatList, "-an", "-c:v", "copy", "-movflags", "+faststart", mutedFinal],
    { allowFailure: true },
  );
  if (copyRes.status !== 0) {
    runProcess(ffmpegBin(), [
      "-y",
      "-v",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatList,
      "-an",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(spec.video.fps),
      "-movflags",
      "+faststart",
      mutedFinal,
    ]);
  }

  const outPath = resolve(options.outPath ?? join(buildDir, "final.mp4"));
  const mixPlanPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
  if (spec.audioMode === "mix_plan" && existsSync(mixPlanPath)) {
    const plan = readJsonFile<MixPlan>(mixPlanPath);
    if (!plan.duration_sec) {
      plan.duration_sec = probeMedia(mutedFinal).durationSec ?? 0;
    }
    compileAudio({
      plan,
      baseDir: reelDir,
      outDir: buildDir,
      scope: "final",
      videoPath: mutedFinal,
      outVideoPath: outPath,
    });
  } else {
    fastCopyFile(mutedFinal, outPath);
  }

  const frames = countVideoFrames(outPath);
  return {
    status: "built",
    reelDir,
    outPath,
    sha256: sha256File(outPath),
    totalFrames: frames,
    fps: spec.video.fps,
    chunksTotal: totalChunks,
    chunksRendered: renderedChunks,
    chunksReused: reusedChunks,
  };
}

export async function buildReel(options: BuildReelOptions): Promise<BuildReelResult> {
  const reelDir = resolve(options.reelDir);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));

  if (spec.kind === "composite_merge") {
    return buildCompositeMerge(options, spec);
  }

  const lockPath = join(reelDir, spec.lockFile ?? "rereel.lock.json");
  const lock: RereelLock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1, items: {} };

  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  const props = readJsonFile<Record<string, unknown>>(propsPath);
  const timingPath = spec.timingFile ? join(reelDir, spec.timingFile) : join(reelDir, "timing.json");
  const fps = spec.video.fps || 30;
  const durationSec = inferDurationSec(props, timingPath);
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const chunkFrames = Math.max(1, spec.video.chunkFrames ?? 300);
  const imageFormat = spec.video.imageFormat ?? "jpeg";
  const jpegQuality = spec.video.jpegQuality ?? 80;
  const concurrency = spec.video.concurrency ?? 2;
  const extraArgs = spec.video.remotionArgs ?? [];

  let workTemplateDir = reelDir;
  let templateSha = "custom-renderer";
  let entry = spec.template?.entry ?? "src/index.ts";
  const composition = spec.template?.composition ?? "Main";

  if (!options.renderChunkFn) {
    const staged = await stageTemplateWorkspace(spec, reelDir, options.storage, options.templateDir);
    workTemplateDir = staged.workTemplateDir;
    await hydrateReel({ reelDir, templateDir: staged.sourceTemplateDir, storage: options.storage, offline: options.offline });
    // Re-sync hydrated media into template public/media/
    await stageTemplateWorkspace(spec, reelDir, options.storage, staged.sourceTemplateDir);
    templateSha = computeTemplateSourceSha(workTemplateDir);
    entry = detectTemplateEntry(workTemplateDir, spec.template?.entry);
  } else {
    await hydrateReel({ reelDir, storage: options.storage, offline: options.offline });
  }

  const buildDir = join(reelDir, "build");
  const chunksDir = join(buildDir, "chunks");
  mkdirSync(chunksDir, { recursive: true });
  const manifestPath = join(chunksDir, "manifest.json");
  const manifest: ChunkManifest = existsSync(manifestPath)
    ? readJsonFile<ChunkManifest>(manifestPath)
    : { chunks: {} };

  const remotionCmd = options.renderChunkFn ? [] : resolveRemotionBin(workTemplateDir);
  const partPaths: string[] = [];
  let chunksRendered = 0;
  let chunksReused = 0;

  for (let start = 0; start < totalFrames; start += chunkFrames) {
    const end = Math.min(totalFrames, start + chunkFrames) - 1;
    const expectedFrames = end - start + 1;
    const chunkName = `${String(start).padStart(5, "0")}-${String(end).padStart(5, "0")}.mp4`;
    const chunkPath = join(chunksDir, chunkName);

    const sliceKey = computeChunkSliceHash({
      props,
      lock,
      templateSha256: templateSha,
      composition,
      entry,
      fps,
      imageFormat,
      jpegQuality,
      extraArgs,
      startFrame: start,
      endFrame: end,
      slicePreset: spec.slicePreset,
      customSlices: spec.customSlices,
      includeAudio: spec.audioMode === "remotion",
    });

    const prev = manifest.chunks[chunkName];
    const reused = Boolean(
      prev &&
        prev.key === sliceKey &&
        existsSync(chunkPath) &&
        countVideoFrames(chunkPath) === expectedFrames,
    );

    if (!reused) {
      if (options.renderChunkFn) {
        options.renderChunkFn({
          startFrame: start,
          endFrame: end,
          chunkPath,
          propsPath,
          workTemplateDir,
          spec,
        });
      } else {
        const args = [
          ...remotionCmd.slice(1),
          "render",
          entry,
          composition,
          chunkPath,
          "--props",
          propsPath,
          "--frames",
          `${start}-${end}`,
          `--concurrency=${concurrency}`,
          `--image-format=${imageFormat}`,
          "--log=error",
        ];
        if (spec.audioMode !== "remotion") {
          args.push("--muted");
        }
        if (imageFormat === "jpeg") {
          args.push(`--jpeg-quality=${jpegQuality}`);
        }
        args.push(...extraArgs);
        runProcess(remotionCmd[0], args, { cwd: workTemplateDir, timeoutMs: 900_000 });
      }

      const actualFrames = countVideoFrames(chunkPath);
      if (actualFrames !== expectedFrames) {
        throw new RereelError(
          `Frame count mismatch in chunk ${chunkName}: expected ${expectedFrames}, got ${actualFrames}`,
          EXIT_FAIL,
        );
      }

      manifest.chunks[chunkName] = {
        key: sliceKey,
        frames: expectedFrames,
        sha256: sha256File(chunkPath),
        renderedAt: new Date().toISOString(),
      };
      writeJsonFile(manifestPath, manifest);
      chunksRendered++;
    } else {
      chunksReused++;
    }
    partPaths.push(chunkPath);
  }

  // Concatenate chunks losslessly
  const concatFile = join(chunksDir, "concat.txt");
  writeFileSync(
    concatFile,
    partPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'\n`).join(""),
    "utf8",
  );
  const videoOnlyPath = join(buildDir, "video.muted.mp4");
  const concatArgs = ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatFile];
  if (spec.audioMode !== "remotion") {
    concatArgs.push("-an");
  }
  concatArgs.push("-c", "copy", "-movflags", "+faststart", videoOnlyPath);
  runProcess(ffmpegBin(), concatArgs, { timeoutMs: 600_000 });

  const outPath = resolve(options.outPath ?? join(buildDir, "output.mp4"));
  if (spec.audioMode === "mix_plan") {
    const mixPlanPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
    const plan = existsSync(mixPlanPath)
      ? readJsonFile<MixPlan>(mixPlanPath)
      : deriveMixPlanFromProps(props, durationSec);
    if (plan) {
      if (!plan.duration_sec) plan.duration_sec = durationSec;
      compileAudio({
        plan,
        baseDir: reelDir,
        outDir: buildDir,
        scope: spec.kind === "remotion_chapter" ? "chapter" : "final",
        videoPath: videoOnlyPath,
        outVideoPath: outPath,
      });
    } else {
      fastCopyFile(videoOnlyPath, outPath);
    }
  } else {
    fastCopyFile(videoOnlyPath, outPath);
  }

  return {
    status: "built",
    reelDir,
    outPath,
    sha256: sha256File(outPath),
    totalFrames,
    fps,
    chunksTotal: partPaths.length,
    chunksRendered,
    chunksReused,
  };
}

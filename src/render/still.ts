/**
 * Single-frame still rendering for fast visual checks.
 *
 * Designed to be called repeatedly by AI agents while they edit `props.json`:
 *   - The Remotion bundle is built once and reused until the template source or locked media change.
 *   - Each still is cached by its slice hash, so unchanged frames return instantly with `reused: true`.
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { hydrateReel } from "../bundle/hydrate.js";
import { inspectReel } from "../edit/inspect.js";
import type { StorageRegistry } from "../storage/provider.js";
import type { RereelLock, RereelSpec } from "../types.js";
import {
  EXIT_FAIL,
  EXIT_USAGE,
  RereelError,
  fastCopyFile,
  readJsonFile,
  runProcess,
  sha256File,
  sha256Json,
  writeJsonFile,
} from "../utils.js";
import { inferDurationSec } from "./builder.js";
import { computeChunkSliceHash } from "./sliceHash.js";
import { computeTemplateSourceSha, detectTemplateEntry, resolveRemotionBin, stageTemplateMedia, stageTemplateWorkspace } from "./templateStage.js";

export interface RenderStillOptions {
  reelDir: string;
  storage: StorageRegistry;
  /** Absolute composition frames to render. */
  frames?: number[];
  /** Timeline seconds to render (converted with `round(sec * fps)`). */
  secs?: number[];
  /** Scene id (or `hook` / `cta`); renders the scene's middle frame. */
  scene?: string;
  /** Output PNG path (single frame) or directory. Defaults to `<reel_dir>/build/stills/`. */
  outPath?: string;
  /** Output scale passed to `remotion still --scale` (0 < scale <= 1). */
  scale?: number;
  templateDir?: string;
  offline?: boolean;
  /** Ignore the still cache and re-render every requested frame. */
  force?: boolean;
  /** Optional bundle hook for tests or alternative renderers. */
  bundleFn?: (args: { bundleDir: string; entry: string; workTemplateDir: string }) => void;
  /** Optional still renderer hook for tests or alternative renderers. */
  renderStillFn?: (args: {
    frame: number;
    outPath: string;
    propsPath: string;
    bundleDir: string;
    workTemplateDir: string;
    spec: RereelSpec;
  }) => void;
}

export interface RenderedStill {
  frame: number;
  sec: number;
  path: string;
  sha256: string;
  reused: boolean;
}

export interface RenderStillResult {
  status: "rendered";
  reelDir: string;
  fps: number;
  totalFrames: number;
  bundleReused: boolean;
  frames: RenderedStill[];
}

interface StillManifest {
  bundleKey?: string;
  stills: Record<string, { key: string; sha256: string; renderedAt: string }>;
}

function sceneMiddleSec(reelDir: string, props: Record<string, unknown>, sceneId: string): number {
  if ((sceneId === "hook" || sceneId === "cta") && props[sceneId] && typeof props[sceneId] === "object") {
    const item = props[sceneId] as { start_sec?: unknown; end_sec?: unknown };
    if (typeof item.start_sec === "number" && typeof item.end_sec === "number") {
      return (item.start_sec + item.end_sec) / 2;
    }
  }
  const scene = inspectReel(reelDir, sceneId).scenes[0];
  if (!scene) throw new RereelError(`Scene not found: ${sceneId}`, EXIT_USAGE);
  if (scene.startSec !== undefined && scene.endSec !== undefined) return (scene.startSec + scene.endSec) / 2;
  if (scene.startSec !== undefined && scene.durationSec !== undefined) return scene.startSec + scene.durationSec / 2;
  throw new RereelError(`Scene "${sceneId}" has no start_sec/end_sec; pass --frame or --sec instead`, EXIT_USAGE);
}

function stillFileName(frame: number): string {
  return `f${String(frame).padStart(5, "0")}.png`;
}

export async function renderStill(options: RenderStillOptions): Promise<RenderStillResult> {
  const reelDir = resolve(options.reelDir);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  if (spec.kind === "composite_merge") {
    throw new RereelError("still does not support composite_merge; run it on a chapter reel directory", EXIT_USAGE);
  }
  if (options.scale !== undefined && !(options.scale > 0 && options.scale <= 1)) {
    throw new RereelError("--scale must be greater than 0 and at most 1", EXIT_USAGE);
  }

  const lockPath = join(reelDir, spec.lockFile ?? "rereel.lock.json");
  const lock: RereelLock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1, items: {} };
  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  const props = readJsonFile<Record<string, unknown>>(propsPath);
  const timingPath = spec.timingFile ? join(reelDir, spec.timingFile) : join(reelDir, "timing.json");
  const fps = spec.video.fps || 30;
  const totalFrames = Math.max(1, Math.round(inferDurationSec(props, timingPath) * fps));

  const requested: number[] = [...(options.frames ?? [])];
  for (const sec of options.secs ?? []) requested.push(Math.round(sec * fps));
  if (options.scene) requested.push(Math.min(totalFrames - 1, Math.floor(sceneMiddleSec(reelDir, props, options.scene) * fps)));
  if (requested.length === 0) throw new RereelError("still requires --frame, --sec, or --scene", EXIT_USAGE);
  for (const frame of requested) {
    if (!Number.isInteger(frame) || frame < 0 || frame >= totalFrames) {
      throw new RereelError(`Frame ${frame} is out of range (0-${totalFrames - 1})`, EXIT_USAGE);
    }
  }
  const frames = Array.from(new Set(requested));

  const outPath = options.outPath ? resolve(options.outPath) : undefined;
  const outIsFile = outPath !== undefined && extname(outPath).toLowerCase() === ".png";
  if (outIsFile && frames.length > 1) {
    throw new RereelError("--out must be a directory when rendering multiple frames", EXIT_USAGE);
  }

  let workTemplateDir = reelDir;
  let templateSha = "custom-renderer";
  let entry = spec.template?.entry ?? "src/index.ts";
  const composition = spec.template?.composition ?? "Main";
  const usesRemotion = !options.renderStillFn;
  if (usesRemotion) {
    const staged = await stageTemplateWorkspace(spec, reelDir, options.storage, options.templateDir);
    workTemplateDir = staged.workTemplateDir;
    await hydrateReel({ reelDir, templateDir: staged.sourceTemplateDir, storage: options.storage, offline: options.offline });
    stageTemplateMedia(reelDir, workTemplateDir);
    templateSha = computeTemplateSourceSha(workTemplateDir);
    entry = detectTemplateEntry(workTemplateDir, spec.template?.entry);
  } else {
    await hydrateReel({ reelDir, storage: options.storage, offline: options.offline });
  }

  const buildDir = join(reelDir, "build");
  const stillsDir = join(buildDir, "stills");
  mkdirSync(stillsDir, { recursive: true });
  const manifestPath = join(stillsDir, "manifest.json");
  const manifest: StillManifest = existsSync(manifestPath)
    ? readJsonFile<StillManifest>(manifestPath)
    : { stills: {} };
  manifest.stills ??= {};

  // Props are passed at render time, so only template source and locked media invalidate the bundle.
  const mediaShas = Object.keys(lock.items).sort().map((k) => [k, lock.items[k].sha256]);
  const bundleKey = sha256Json({ version: 1, templateSha, composition, entry, mediaShas }).slice(0, 16);
  const bundleRoot = join(buildDir, "still-bundle");
  const bundleDir = join(bundleRoot, bundleKey);
  const bundleReady = manifest.bundleKey === bundleKey
    && existsSync(usesRemotion && !options.bundleFn ? join(bundleDir, "index.html") : bundleDir);
  let bundleBuilt = false;
  const remotionCmd = usesRemotion ? resolveRemotionBin(workTemplateDir) : [];
  const extraArgs = spec.video.remotionArgs ?? [];

  const ensureBundle = () => {
    if (bundleReady || bundleBuilt) return;
    if (existsSync(bundleRoot)) {
      for (const name of readdirSync(bundleRoot)) {
        if (name !== bundleKey) rmSync(join(bundleRoot, name), { recursive: true, force: true });
      }
    }
    rmSync(bundleDir, { recursive: true, force: true });
    mkdirSync(dirname(bundleDir), { recursive: true });
    if (options.bundleFn) {
      options.bundleFn({ bundleDir, entry, workTemplateDir });
      mkdirSync(bundleDir, { recursive: true });
    } else if (usesRemotion) {
      runProcess(remotionCmd[0], [...remotionCmd.slice(1), "bundle", entry, "--out-dir", bundleDir, "--log=error"], {
        cwd: workTemplateDir,
        timeoutMs: 600_000,
      });
    } else {
      mkdirSync(bundleDir, { recursive: true });
    }
    bundleBuilt = true;
    manifest.bundleKey = bundleKey;
    writeJsonFile(manifestPath, manifest);
  };

  const results: RenderedStill[] = [];
  for (const frame of frames) {
    const fileName = stillFileName(frame);
    const cachePath = join(stillsDir, fileName);
    const key = sha256Json({
      version: 1,
      kind: "still",
      scale: options.scale ?? 1,
      slice: computeChunkSliceHash({
        props,
        lock,
        templateSha256: templateSha,
        composition,
        entry,
        fps,
        imageFormat: "png",
        jpegQuality: 0,
        extraArgs,
        startFrame: frame,
        endFrame: frame,
        slicePreset: spec.slicePreset,
        customSlices: spec.customSlices,
      }),
    });

    const prev = manifest.stills[fileName];
    const reused = Boolean(
      !options.force && prev && prev.key === key && existsSync(cachePath) && sha256File(cachePath) === prev.sha256,
    );

    if (!reused) {
      ensureBundle();
      if (options.renderStillFn) {
        options.renderStillFn({ frame, outPath: cachePath, propsPath, bundleDir, workTemplateDir, spec });
      } else {
        const args = [
          ...remotionCmd.slice(1),
          "still",
          bundleDir,
          composition,
          cachePath,
          "--props",
          propsPath,
          "--frame",
          String(frame),
          "--image-format=png",
          "--log=error",
        ];
        if (options.scale !== undefined) args.push(`--scale=${options.scale}`);
        args.push(...extraArgs);
        runProcess(remotionCmd[0], args, { cwd: workTemplateDir, timeoutMs: 300_000 });
      }
      if (!existsSync(cachePath)) {
        throw new RereelError(`Still was not written for frame ${frame}`, EXIT_FAIL);
      }
      manifest.stills[fileName] = { key, sha256: sha256File(cachePath), renderedAt: new Date().toISOString() };
      writeJsonFile(manifestPath, manifest);
    }

    let finalPath = cachePath;
    if (outPath) {
      finalPath = outIsFile ? outPath : join(outPath, fileName);
      if (finalPath !== cachePath) {
        mkdirSync(dirname(finalPath), { recursive: true });
        fastCopyFile(cachePath, finalPath);
      }
    }
    results.push({ frame, sec: frame / fps, path: finalPath, sha256: manifest.stills[fileName].sha256, reused });
  }

  return { status: "rendered", reelDir, fps, totalFrames, bundleReused: !bundleBuilt, frames: results };
}

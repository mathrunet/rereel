/**
 * Deterministic surgical & ripple patcher for AI agents editing rereel bundles.
 * Keeps `props.json`, `mix_plan.json`, `timing.json`, and `captions.srt` frame-synchronized.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createMediaLocker } from "../bundle/mediaLock.js";
import { bundleJson, snapshotBundleFiles, writeBundleFiles } from "../bundle/writeBundleFiles.js";
import type { StorageRegistry } from "../storage/provider.js";
import type { MixPlan, RereelLock, RereelSpec } from "../types.js";
import { EXIT_USAGE, RereelError, formatSrt, parseSrt, readJsonFile, writeJsonFile } from "../utils.js";

function roundSec(v: number): number {
  return Math.round(Math.max(0, v) * 10000) / 10000;
}

function shiftNodeTimestamps(node: unknown, atSec: number, deltaSec: number, fps: number): void {
  if (Array.isArray(node)) {
    for (const item of node) shiftNodeTimestamps(item, atSec, deltaSec, fps);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const deltaFrames = Math.round(deltaSec * fps);
  const atFrame = Math.round(atSec * fps);

  if (typeof obj.start_sec === "number" && obj.start_sec >= atSec - 1e-6) {
    obj.start_sec = roundSec(obj.start_sec + deltaSec);
  }
  if (typeof obj.end_sec === "number" && obj.end_sec > atSec + 1e-6) {
    obj.end_sec = roundSec(obj.end_sec + deltaSec);
  }
  if (typeof obj.at_sec === "number" && obj.at_sec >= atSec - 1e-6) {
    obj.at_sec = roundSec(obj.at_sec + deltaSec);
  }
  if (typeof obj.fromFrame === "number" && obj.fromFrame >= atFrame) {
    obj.fromFrame = Math.max(0, obj.fromFrame + deltaFrames);
  }
  if (typeof obj.atFrame === "number" && obj.atFrame >= atFrame) {
    obj.atFrame = Math.max(0, obj.atFrame + deltaFrames);
  }
  if (typeof obj.startFrame === "number" && obj.startFrame >= atFrame) {
    obj.startFrame = Math.max(0, obj.startFrame + deltaFrames);
  }
  if (typeof obj.endFrame === "number" && obj.endFrame > atFrame) {
    obj.endFrame = Math.max(0, obj.endFrame + deltaFrames);
  }

  for (const [k, v] of Object.entries(obj)) {
    if (k !== "anchor" && k !== "end_anchor" && typeof v === "object" && v !== null) {
      shiftNodeTimestamps(v, atSec, deltaSec, fps);
    }
  }
}

export interface RippleShiftOptions {
  reelDir: string;
  atSec: number;
  deltaSec: number;
}

export function rippleShiftReel(options: RippleShiftOptions): { status: "patched"; atSec: number; deltaSec: number; filesUpdated: string[] } {
  const reelDir = resolve(options.reelDir);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const fps = spec.video.fps || 30;
  const filesUpdated: string[] = [];

  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  if (existsSync(propsPath)) {
    const props = readJsonFile<Record<string, unknown>>(propsPath);
    shiftNodeTimestamps(props, options.atSec, options.deltaSec, fps);
    if (typeof props.duration_sec === "number") {
      props.duration_sec = roundSec(props.duration_sec + options.deltaSec);
    }
    if (typeof props.durationInFrames === "number") {
      props.durationInFrames = Math.max(1, props.durationInFrames + Math.round(options.deltaSec * fps));
    }
    writeJsonFile(propsPath, props);
    filesUpdated.push(spec.propsFile ?? "props.json");
  }

  const mixPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
  if (existsSync(mixPath)) {
    const mix = readJsonFile<MixPlan>(mixPath);
    shiftNodeTimestamps(mix, options.atSec, options.deltaSec, fps);
    if (typeof mix.duration_sec === "number") {
      mix.duration_sec = roundSec(mix.duration_sec + options.deltaSec);
    }
    if (Array.isArray(mix.speech)) {
      mix.speech = mix.speech.map(([a, b]) => [
        a >= options.atSec - 1e-6 ? roundSec(a + options.deltaSec) : a,
        b > options.atSec + 1e-6 ? roundSec(b + options.deltaSec) : b,
      ]);
    }
    writeJsonFile(mixPath, mix);
    filesUpdated.push(spec.mixPlanFile ?? "mix_plan.json");
  }

  const timingPath = join(reelDir, spec.timingFile ?? "timing.json");
  if (existsSync(timingPath)) {
    const timing = readJsonFile<Record<string, unknown>>(timingPath);
    shiftNodeTimestamps(timing, options.atSec, options.deltaSec, fps);
    if (typeof timing.duration_sec === "number") {
      timing.duration_sec = roundSec(timing.duration_sec + options.deltaSec);
    }
    writeJsonFile(timingPath, timing);
    filesUpdated.push(spec.timingFile ?? "timing.json");
  }

  const srtPath = join(reelDir, spec.captionsFile ?? "captions.srt");
  if (existsSync(srtPath)) {
    const cues = parseSrt(readFileSync(srtPath, "utf8")).map((c) => ({
      ...c,
      startSec: c.startSec >= options.atSec - 1e-6 ? roundSec(c.startSec + options.deltaSec) : c.startSec,
      endSec: c.endSec > options.atSec + 1e-6 ? roundSec(c.endSec + options.deltaSec) : c.endSec,
    }));
    writeFileSync(srtPath, formatSrt(cues), "utf8");
    filesUpdated.push(spec.captionsFile ?? "captions.srt");
  }

  return { status: "patched", atSec: options.atSec, deltaSec: options.deltaSec, filesUpdated };
}

export function trimNarrationSegment(
  reelDirInput: string,
  segmentId: string,
  updates: { srcStartSec?: number; durationSec?: number; startSec?: number; gainDb?: number },
): { status: "patched"; segmentId: string } {
  const reelDir = resolve(reelDirInput);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const mixPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
  const mix = readJsonFile<MixPlan>(mixPath);
  const seg = (mix.narration ?? []).find((s) => s.id === segmentId);
  if (!seg) {
    throw new RereelError(`Narration segment not found: ${segmentId}`, EXIT_USAGE);
  }
  if (updates.srcStartSec !== undefined) seg.src_start_sec = roundSec(updates.srcStartSec);
  if (updates.durationSec !== undefined) seg.duration_sec = Math.max(0.01, roundSec(updates.durationSec));
  if (updates.startSec !== undefined) seg.start_sec = roundSec(updates.startSec);
  if (updates.gainDb !== undefined) seg.gain_db = updates.gainDb;
  writeJsonFile(mixPath, mix);
  return { status: "patched", segmentId };
}

function readAssetReferences(reelDir: string) {
  const specPath = join(reelDir, "rereel.json");
  const spec = readJsonFile<RereelSpec>(specPath);
  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  const mixPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
  const files = new Map<string, unknown>();
  for (const path of [propsPath, mixPath]) {
    if (existsSync(path)) files.set(path, readJsonFile<unknown>(path));
  }
  const lockPath = join(reelDir, spec.lockFile ?? "rereel.lock.json");
  const lock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1 as const, items: {} };
  return { specPath, spec, files, lockPath, lock, paths: [specPath, propsPath, mixPath, lockPath] };
}

function editAssetReferences(
  bundle: ReturnType<typeof readAssetReferences>,
  oldRef: string,
  newRef: string,
) {
  let replacements = 0;
  const replaceInTree = (node: unknown): unknown => {
    if (typeof node === "string" && node === oldRef) {
      replacements++;
      return newRef;
    }
    if (Array.isArray(node)) return node.map(replaceInTree);
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, replaceInTree(value)]));
    }
    return node;
  };

  const files = new Map<string, string>();
  for (const [path, data] of bundle.files) {
    const before = replacements;
    const updated = replaceInTree(data);
    if (replacements !== before && newRef !== oldRef) files.set(path, bundleJson(updated));
  }
  const beforeParts = replacements;
  const parts = bundle.spec.parts?.map((part) => {
    if (part.kind !== "media" || part.mediaPath !== oldRef) return part;
    replacements++;
    return { ...part, mediaPath: newRef };
  });
  if (replacements !== beforeParts && newRef !== oldRef) {
    files.set(bundle.specPath, bundleJson({ ...bundle.spec, parts }));
  }
  return { replacements, files };
}

function commitAssetSwap(
  bundle: ReturnType<typeof readAssetReferences>,
  oldRef: string,
  newRef: string,
  newEntry?: RereelLock["items"][string],
): { status: "patched"; replacements: number } {
  const { replacements, files } = editAssetReferences(bundle, oldRef, newRef);
  if (newEntry) {
    const items = { ...bundle.lock.items, [newRef]: newEntry };
    // 参照を書き換える間も、新旧どちらのキーでも素材を解決できるようにする。
    writeBundleFiles(new Map([[bundle.lockPath, bundleJson({ ...bundle.lock, items })], ...files]));
  } else {
    writeBundleFiles(files);
  }
  return { status: "patched", replacements };
}

export function swapLockedAsset(
  reelDirInput: string,
  oldRef: string,
  newRef: string,
  newEntry?: RereelLock["items"][string],
): { status: "patched"; replacements: number } {
  return commitAssetSwap(readAssetReferences(resolve(reelDirInput)), oldRef, newRef, newEntry);
}

export async function swapBundleAsset(
  reelDirInput: string,
  oldRef: string,
  newRef: string,
  storage: StorageRegistry,
  providerName?: string,
): Promise<{ status: "patched"; replacements: number }> {
  const reelDir = resolve(reelDirInput);
  const bundle = readAssetReferences(reelDir);
  const { replacements } = editAssetReferences(bundle, oldRef, oldRef);
  if (!replacements || oldRef === newRef) return { status: "patched", replacements };
  if (Object.hasOwn(bundle.lock.items, newRef)) return commitAssetSwap(bundle, oldRef, newRef);

  const snapshot = snapshotBundleFiles(bundle.paths);
  const media = createMediaLocker({ reelDir, existingLock: bundle.lock, searchBases: [reelDir, process.cwd()], storage, providerName });
  const lockedRef = await media.lockFile(newRef, true);
  if (!snapshot.isCurrent()) {
    throw new RereelError("Bundle changed while storing the replacement asset. Retry the swap.", EXIT_USAGE);
  }
  return commitAssetSwap(bundle, oldRef, lockedRef, media.items[lockedRef]);
}

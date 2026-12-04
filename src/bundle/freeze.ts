/**
 * Freezes a Remotion working directory (props.json + optional mix_plan.json + media files)
 * into a Git-slim rereel bundle (`rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StorageRegistry } from "../storage/provider.js";
import type { MixPlan, RereelLock, RereelSpec } from "../types.js";
import { EXIT_USAGE, RereelError, readJsonFile, sha256Json } from "../utils.js";
import { createMediaLocker } from "./mediaLock.js";
import { bundleJson, snapshotBundleFiles, writeBundleFiles } from "./writeBundleFiles.js";

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mkv|wav|mp3|m4a|aac|ogg|opus|flac|ttf|otf|woff2?|svg)$/i;

export interface FreezeOptions {
  reelDir: string;
  spec: RereelSpec;
  propsPath?: string;
  mixPlanPath?: string;
  templateDir?: string;
  timingPath?: string;
  captionsPath?: string;
  chaptersPath?: string;
  /** Optional map of local file path -> pre-existing URI (e.g. from asset:// IDs). */
  knownUris?: Record<string, string>;
  providerName?: string;
  tags?: string;
  /** Keep local hydrated copies in `<reelDir>/media/` after freezing (default true). */
  keepLocalMedia?: boolean;
  storage: StorageRegistry;
}

export interface FreezeResult {
  status: "frozen";
  reelDir: string;
  lockedCount: number;
  storedCount: number;
  templateCount: number;
  rereelSha256: string;
}

function isMediaString(val: unknown): val is string {
  if (typeof val !== "string" || val.length === 0) return false;
  if (/^https?:\/\//i.test(val) || val.startsWith("data:")) return false;
  return MEDIA_EXT_RE.test(val);
}

function existingFile(reelDir: string, name: string): string | undefined {
  const path = join(reelDir, name);
  return existsSync(path) ? path : undefined;
}

export async function freezeReel(options: FreezeOptions): Promise<FreezeResult> {
  const reelDir = resolve(options.reelDir);
  mkdirSync(reelDir, { recursive: true });

  const spec: RereelSpec = {
    ...options.spec,
    schemaVersion: 1,
    propsFile: options.spec.propsFile ?? "props.json",
    mixPlanFile: options.spec.mixPlanFile ?? "mix_plan.json",
    lockFile: options.spec.lockFile ?? "rereel.lock.json",
  };

  const specPath = join(reelDir, "rereel.json");
  const lockPath = join(reelDir, spec.lockFile!);
  const propsTarget = join(reelDir, spec.propsFile!);
  const mixTarget = join(reelDir, spec.mixPlanFile!);
  const files = new Map<string, Buffer | string>();
  for (const [path, key, defaultName] of [
    [options.timingPath, "timingFile", "timing.json"],
    [options.captionsPath, "captionsFile", "captions.srt"],
    [options.chaptersPath, "chaptersFile", "chapters.json"],
  ] as const) {
    if (path && existsSync(path)) {
      const target = spec[key] ?? defaultName;
      spec[key] = target;
      files.set(join(reelDir, target), readFileSync(path));
    }
  }
  const snapshot = snapshotBundleFiles([specPath, lockPath, propsTarget, mixTarget, ...files.keys()]);
  const existingLock: RereelLock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1, items: {} };

  const propsPath = options.propsPath ?? existingFile(reelDir, spec.propsFile!);
  const mixPlanPath = options.mixPlanPath && existsSync(options.mixPlanPath)
    ? options.mixPlanPath
    : existingFile(reelDir, spec.mixPlanFile!);
  const props = propsPath ? readJsonFile<unknown>(propsPath) : undefined;
  const mix = mixPlanPath ? readJsonFile<MixPlan>(mixPlanPath) : undefined;
  const searchBases = [
    reelDir,
    propsPath ? dirname(resolve(propsPath)) : undefined,
    mixPlanPath ? dirname(resolve(mixPlanPath)) : undefined,
    options.templateDir ? resolve(options.templateDir, "public") : undefined,
    options.templateDir ? resolve(options.templateDir) : undefined,
  ].filter((p): p is string => Boolean(p));
  const media = createMediaLocker({ ...options, reelDir, existingLock, searchBases });

  async function rewriteTree(node: unknown): Promise<unknown> {
    if (typeof node === "string") {
      return isMediaString(node) ? media.lockFile(node) : node;
    }
    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) {
        out.push(await rewriteTree(item));
      }
      return out;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        // Do not lock output paths or log paths
        if (k === "output" || k === "layoutReport" || k === "log") {
          out[k] = v;
        } else {
          out[k] = await rewriteTree(v);
        }
      }
      return out;
    }
    return node;
  }

  const rewrittenProps = props === undefined ? null : await rewriteTree(props);
  const rewrittenMix = mix === undefined ? null : await rewriteTree(mix) as MixPlan;

  // 呼び出し元の spec を変更せず、ロック後の参照を新しいパーツに記録する。
  if (spec.parts) {
    const parts = [];
    for (const part of spec.parts) {
      parts.push(part.kind === "media" && part.mediaPath
        ? { ...part, mediaPath: await media.lockFile(part.mediaPath) }
        : part);
    }
    spec.parts = parts;
  }

  const lock: RereelLock = {
    schemaVersion: 1,
    items: Object.fromEntries(Object.entries(media.items).sort(([a], [b]) => a.localeCompare(b))),
  };
  if (propsPath) files.set(propsTarget, bundleJson(rewrittenProps));
  if (mixPlanPath) files.set(mixTarget, bundleJson(rewrittenMix));
  files.set(lockPath, bundleJson(lock));
  files.set(specPath, bundleJson(spec));
  if (!snapshot.isCurrent()) {
    throw new RereelError("Bundle changed while storing assets. Retry the freeze.", EXIT_USAGE);
  }
  writeBundleFiles(files);

  const rereelSha256 = sha256Json({ spec, lock, props: rewrittenProps, mix: rewrittenMix });
  return {
    status: "frozen",
    reelDir,
    lockedCount: Object.keys(lock.items).length,
    storedCount: media.storedCount,
    templateCount: media.templateCount,
    rereelSha256,
  };
}

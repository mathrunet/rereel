/**
 * Freezes a Remotion working directory (props.json + optional mix_plan.json + media files)
 * into a Git-slim rereel bundle (`rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { StorageRegistry } from "../storage/provider.js";
import type { LockedAsset, MixPlan, RereelLock, RereelSpec } from "../types.js";
import {
  EXIT_USAGE,
  RereelError,
  detectMediaKind,
  fastCopyFile,
  fileByteSize,
  probeMedia,
  readJsonFile,
  sha256File,
  sha256Json,
  writeJsonFile,
} from "../utils.js";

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

function resolveCandidateFile(raw: string, searchBases: string[]): string | null {
  if (isAbsolute(raw)) {
    return existsSync(raw) ? resolve(raw) : null;
  }
  for (const base of searchBases) {
    const candidate = resolve(base, raw);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function slugFileName(absPath: string, sha: string): string {
  const ext = extname(absPath).toLowerCase();
  const stem = basename(absPath, ext)
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "asset";
  return `media/${stem}_${sha.slice(0, 8)}${ext}`;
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

  const lockPath = join(reelDir, spec.lockFile!);
  const existingLock: RereelLock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1, items: {} };

  const existingBySha = new Map<string, { relPath: string; entry: LockedAsset }>();
  for (const [relPath, entry] of Object.entries(existingLock.items)) {
    existingBySha.set(entry.sha256, { relPath, entry });
  }

  const knownUris = new Map<string, string>();
  for (const [k, v] of Object.entries(options.knownUris ?? {})) {
    knownUris.set(resolve(k), v);
  }

  const templatePublicDir = options.templateDir ? resolve(options.templateDir, "public") : undefined;
  const searchBases = [
    reelDir,
    options.propsPath ? resolve(options.propsPath, "..") : undefined,
    options.mixPlanPath ? resolve(options.mixPlanPath, "..") : undefined,
    templatePublicDir,
    options.templateDir ? resolve(options.templateDir) : undefined,
  ].filter((p): p is string => Boolean(p));

  const lockItems: Record<string, LockedAsset> = {};
  const provider = options.storage.get(options.providerName);
  let storedCount = 0;
  let templateCount = 0;

  async function lockFile(rawRef: string): Promise<string> {
    const abs = resolveCandidateFile(rawRef, searchBases);
    if (!abs) {
      // Keep reference untouched if it already exists in existingLock
      if (existingLock.items[rawRef]) {
        lockItems[rawRef] = existingLock.items[rawRef];
        return rawRef;
      }
      return rawRef;
    }

    const sha = sha256File(abs);
    const bytes = fileByteSize(abs);
    const kind = detectMediaKind(abs);

    // Check if file lives inside template public/ (e.g., fonts/catalog assets)
    if (templatePublicDir && abs.startsWith(templatePublicDir + "/")) {
      const templateRel = relative(resolve(options.templateDir!), abs).replace(/\\/g, "/");
      // Only treat as template-static if it is under fonts/ or sfx/ or sample/
      if (/^public\/(fonts|sfx|sample)\//.test(templateRel)) {
        const relKey = relative(templatePublicDir, abs).replace(/\\/g, "/");
        if (!lockItems[relKey]) {
          lockItems[relKey] = {
            source: "template",
            templateRel,
            sha256: sha,
            bytes,
            kind,
          };
          templateCount++;
        }
        return relKey;
      }
    }

    const prev = existingBySha.get(sha);
    if (prev && prev.entry.source === "storage" && prev.entry.uri) {
      lockItems[prev.relPath] = prev.entry;
      if (options.keepLocalMedia !== false) {
        fastCopyFile(abs, join(reelDir, prev.relPath));
      }
      return prev.relPath;
    }

    const relKey = slugFileName(abs, sha);
    let uri = knownUris.get(abs);
    if (!uri) {
      uri = await provider.store({
        localPath: abs,
        sha256: sha,
        kind,
        tags: options.tags,
      });
      storedCount++;
    }

    let probeMeta: Partial<LockedAsset> = {};
    if (kind === "video" || kind === "audio" || kind === "image") {
      try {
        const info = probeMedia(abs);
        probeMeta = {
          ...(info.durationSec !== undefined ? { durationSec: Math.round(info.durationSec * 10000) / 10000 } : {}),
          ...(info.width !== undefined ? { width: info.width } : {}),
          ...(info.height !== undefined ? { height: info.height } : {}),
          ...(info.fps !== undefined ? { fps: info.fps } : {}),
          ...(info.vfr ? { vfr: true } : {}),
        };
      } catch {
        // Non-fatal probe skip for exotic formats
      }
    }

    const entry: LockedAsset = {
      source: "storage",
      provider: provider.name,
      uri,
      sha256: sha,
      bytes,
      kind,
      ...probeMeta,
    };
    lockItems[relKey] = entry;
    existingBySha.set(sha, { relPath: relKey, entry });

    if (options.keepLocalMedia !== false) {
      fastCopyFile(abs, join(reelDir, relKey));
    }
    return relKey;
  }

  async function rewriteTree(node: unknown): Promise<unknown> {
    if (typeof node === "string") {
      return isMediaString(node) ? lockFile(node) : node;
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

  // Rewrite props.json
  let rewrittenProps: unknown = null;
  if (options.propsPath) {
    if (!existsSync(options.propsPath)) {
      throw new RereelError(`props file not found: ${options.propsPath}`, EXIT_USAGE);
    }
    const rawProps = readJsonFile<unknown>(options.propsPath);
    rewrittenProps = await rewriteTree(rawProps);
    writeJsonFile(join(reelDir, spec.propsFile!), rewrittenProps);
  }

  // Rewrite mix_plan.json
  let rewrittenMix: MixPlan | null = null;
  if (options.mixPlanPath && existsSync(options.mixPlanPath)) {
    const rawMix = readJsonFile<MixPlan>(options.mixPlanPath);
    rewrittenMix = (await rewriteTree(rawMix)) as MixPlan;
    writeJsonFile(join(reelDir, spec.mixPlanFile!), rewrittenMix);
  }

  // Lock composite media parts (e.g. opening/end_card)
  if (spec.parts) {
    for (const part of spec.parts) {
      if (part.kind === "media" && part.mediaPath) {
        part.mediaPath = await lockFile(part.mediaPath);
      }
    }
  }

  // Copy auxiliary text files (timing.json, captions.srt, chapters.json)
  if (options.timingPath && existsSync(options.timingPath)) {
    const target = spec.timingFile ?? "timing.json";
    spec.timingFile = target;
    writeFileSync(join(reelDir, target), readFileSync(options.timingPath));
  }
  if (options.captionsPath && existsSync(options.captionsPath)) {
    const target = spec.captionsFile ?? "captions.srt";
    spec.captionsFile = target;
    writeFileSync(join(reelDir, target), readFileSync(options.captionsPath));
  }
  if (options.chaptersPath && existsSync(options.chaptersPath)) {
    const target = spec.chaptersFile ?? "chapters.json";
    spec.chaptersFile = target;
    writeFileSync(join(reelDir, target), readFileSync(options.chaptersPath));
  }

  const lock: RereelLock = {
    schemaVersion: 1,
    items: Object.fromEntries(Object.entries(lockItems).sort(([a], [b]) => a.localeCompare(b))),
  };
  writeJsonFile(lockPath, lock);
  writeJsonFile(join(reelDir, "rereel.json"), spec);

  const rereelSha256 = sha256Json({ spec, lock, props: rewrittenProps, mix: rewrittenMix });
  return {
    status: "frozen",
    reelDir,
    lockedCount: Object.keys(lock.items).length,
    storedCount,
    templateCount,
    rereelSha256,
  };
}

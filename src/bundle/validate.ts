/**
 * Validates a rereel directory for schema compliance, lockfile completeness, and audio/video consistency.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MixPlan, RereelLock, RereelSpec } from "../types.js";
import { readJsonFile, sha256File } from "../utils.js";

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mkv|wav|mp3|m4a|aac|ogg|opus|flac|ttf|otf|woff2?|svg)$/i;

export interface ValidationIssue {
  level: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export interface ValidateResult {
  valid: boolean;
  reelDir: string;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

function collectMediaRefs(node: unknown, pathPrefix: string, out: Array<{ jsonPath: string; ref: string }>): void {
  if (typeof node === "string") {
    if (MEDIA_EXT_RE.test(node) && !/^https?:\/\//i.test(node) && !node.startsWith("data:")) {
      out.push({ jsonPath: pathPrefix, ref: node });
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((v, i) => collectMediaRefs(v, `${pathPrefix}[${i}]`, out));
    return;
  }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "output" || k === "layoutReport" || k === "log") continue;
      collectMediaRefs(v, `${pathPrefix}.${k}`, out);
    }
  }
}

export function validateReel(reelDirInput: string, options: { offline?: boolean; checkMediaOnDisk?: boolean } = {}): ValidateResult {
  const reelDir = resolve(reelDirInput);
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const specPath = join(reelDir, "rereel.json");
  if (!existsSync(specPath)) {
    errors.push({ level: "error", code: "SPEC_MISSING", path: "rereel.json", message: "rereel.json not found" });
    return { valid: false, reelDir, errors, warnings };
  }

  let spec: RereelSpec;
  try {
    spec = readJsonFile<RereelSpec>(specPath);
  } catch (err) {
    errors.push({ level: "error", code: "SPEC_INVALID", path: "rereel.json", message: String(err) });
    return { valid: false, reelDir, errors, warnings };
  }

  if (spec.schemaVersion !== 1) {
    errors.push({ level: "error", code: "SCHEMA_VERSION", path: "rereel.json.schemaVersion", message: `Unsupported schemaVersion: ${String(spec.schemaVersion)}` });
  }
  if (!spec.video || !(spec.video.fps > 0) || !(spec.video.width > 0) || !(spec.video.height > 0)) {
    errors.push({ level: "error", code: "VIDEO_SPEC_INVALID", path: "rereel.json.video", message: "video.width, height, and fps must be positive numbers" });
  }

  const lockFile = spec.lockFile ?? "rereel.lock.json";
  const lockPath = join(reelDir, lockFile);
  let lock: RereelLock = { schemaVersion: 1, items: {} };
  if (!existsSync(lockPath)) {
    errors.push({ level: "error", code: "LOCK_MISSING", path: lockFile, message: `${lockFile} not found` });
  } else {
    try {
      lock = readJsonFile<RereelLock>(lockPath);
    } catch (err) {
      errors.push({ level: "error", code: "LOCK_INVALID", path: lockFile, message: String(err) });
    }
  }

  const refs: Array<{ jsonPath: string; ref: string }> = [];

  if (spec.kind !== "composite_merge") {
    const propsFile = spec.propsFile ?? "props.json";
    const propsPath = join(reelDir, propsFile);
    if (!existsSync(propsPath)) {
      errors.push({ level: "error", code: "PROPS_MISSING", path: propsFile, message: `${propsFile} not found` });
    } else {
      try {
        const props = readJsonFile<unknown>(propsPath);
        collectMediaRefs(props, propsFile, refs);
      } catch (err) {
        errors.push({ level: "error", code: "PROPS_INVALID", path: propsFile, message: String(err) });
      }
    }
  } else if (!spec.parts || spec.parts.length === 0) {
    errors.push({ level: "error", code: "PARTS_MISSING", path: "rereel.json.parts", message: "composite_merge requires non-empty parts[]" });
  } else {
    spec.parts.forEach((part, idx) => {
      if (part.kind === "media" && part.mediaPath) {
        refs.push({ jsonPath: `rereel.json.parts[${idx}].mediaPath`, ref: part.mediaPath });
      } else if (part.kind === "chapter" && part.reelDir) {
        const childSpec = join(reelDir, part.reelDir, "rereel.json");
        if (!existsSync(childSpec)) {
          errors.push({ level: "error", code: "CHAPTER_MISSING", path: `rereel.json.parts[${idx}].reelDir`, message: `Child rereel not found: ${childSpec}` });
        }
      }
    });
  }

  const mixFile = spec.mixPlanFile ?? "mix_plan.json";
  const mixPath = join(reelDir, mixFile);
  if (spec.audioMode === "mix_plan") {
    if (!existsSync(mixPath)) {
      warnings.push({ level: "warning", code: "MIX_PLAN_MISSING", path: mixFile, message: `${mixFile} missing; will be derived from props.json if possible` });
    } else {
      try {
        const mix = readJsonFile<MixPlan>(mixPath);
        collectMediaRefs(mix, mixFile, refs);
        for (const [i, seg] of (mix.narration ?? []).entries()) {
          if (seg.start_sec < 0 || (seg.src_start_sec !== undefined && seg.src_start_sec < 0)) {
            errors.push({ level: "error", code: "NEGATIVE_TIME", path: `${mixFile}.narration[${i}]`, message: "start_sec and src_start_sec must be >= 0" });
          }
          if (seg.duration_sec !== undefined && seg.duration_sec <= 0) {
            errors.push({ level: "error", code: "INVALID_DURATION", path: `${mixFile}.narration[${i}]`, message: "duration_sec must be > 0" });
          }
        }
      } catch (err) {
        errors.push({ level: "error", code: "MIX_PLAN_INVALID", path: mixFile, message: String(err) });
      }
    }
  }

  for (const { jsonPath, ref } of refs) {
    if (ref.startsWith("/")) {
      errors.push({ level: "error", code: "ABSOLUTE_PATH", path: jsonPath, message: `Absolute path not allowed in Git-portable bundle: ${ref}` });
      continue;
    }
    if (!lock.items[ref] && !existsSync(join(reelDir, ref))) {
      errors.push({ level: "error", code: "UNLOCKED_ASSET", path: jsonPath, message: `Asset "${ref}" is not in ${lockFile} and not present on disk` });
    }
  }

  for (const [relPath, entry] of Object.entries(lock.items)) {
    if (entry.source === "storage" && !entry.uri) {
      errors.push({ level: "error", code: "MISSING_URI", path: `${lockFile}.items["${relPath}"]`, message: "Storage asset is missing uri" });
    }
    if (entry.vfr) {
      warnings.push({ level: "warning", code: "VFR_MEDIA", path: `${lockFile}.items["${relPath}"]`, message: "Variable frame rate source detected; verify frame sync" });
    }
    if (options.checkMediaOnDisk && entry.source === "storage") {
      const abs = join(reelDir, relPath);
      if (!existsSync(abs)) {
        errors.push({ level: "error", code: "MEDIA_NOT_HYDRATED", path: relPath, message: "Asset not hydrated on disk" });
      } else if (sha256File(abs) !== entry.sha256) {
        errors.push({ level: "error", code: "MEDIA_SHA_MISMATCH", path: relPath, message: "Local file SHA-256 differs from lockfile" });
      }
    }
  }

  return { valid: errors.length === 0, reelDir, errors, warnings };
}

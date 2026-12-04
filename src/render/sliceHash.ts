/**
 * Slice-aware chunk hashing for incremental Remotion rendering.
 *
 * Instead of hashing the entire `props.json` (which invalidates every chunk on a single-character edit),
 * `computeChunkSliceHash` extracts only:
 *   1. Global non-timeline keys (theme, palette, watermark, aspect, fps, etc.)
 *   2. Timed items (cuts, scenes, overlays, shots, dialogue, hook, cta) intersecting `[startFrame - pad, endFrame + pad]`
 *   3. SHA-256 digests from `rereel.lock.json` for ONLY the media files referenced by those intersecting items.
 */
import type { CustomSliceExtractor, RereelLock, SlicePreset } from "../types.js";
import { sha256Json } from "../utils.js";

const DEFAULT_PAD_FRAMES = 30;
const TIMED_COLLECTIONS = {
  cuts: undefined,
  edit: "cuts",
  overlays: "overlays",
  scenes: "scenes",
  dialogue: undefined,
  images: "shots",
  structure: "sections",
} as const;
type TimedCollection = keyof typeof TIMED_COLLECTIONS;
const PRESET_COLLECTIONS: Record<Exclude<SlicePreset, "custom">, readonly TimedCollection[]> = {
  auto: ["cuts", "edit", "overlays", "scenes", "dialogue", "images", "structure"],
  kogatana: ["cuts", "edit", "overlays"],
  scenes: ["scenes", "dialogue", "overlays"],
  lyrics: ["images", "structure", "overlays"],
};
const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|avif|mp4|webm|mov|m4v|mkv|wav|mp3|m4a|aac|ogg|opus|flac|ttf|otf|woff2?|svg)$/i;

interface FrameWindow {
  startFrame: number;
  endFrame: number;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number, pad: number): boolean {
  return aStart <= bEnd + pad && aEnd >= bStart - pad;
}

function collectMediaStrings(node: unknown, out: Set<string>): void {
  if (typeof node === "string") {
    if (MEDIA_EXT_RE.test(node)) out.add(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectMediaStrings(item, out);
    return;
  }
  if (node && typeof node === "object") {
    for (const v of Object.values(node as Record<string, unknown>)) {
      collectMediaStrings(v, out);
    }
  }
}

function getAtPath(obj: Record<string, unknown>, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function itemWindowFromExtractor(item: Record<string, unknown>, ext: CustomSliceExtractor, fps: number): FrameWindow | null {
  if (ext.startFrameKey && typeof item[ext.startFrameKey] === "number") {
    const startFrame = item[ext.startFrameKey] as number;
    const dur = ext.durationFramesKey && typeof item[ext.durationFramesKey] === "number"
      ? (item[ext.durationFramesKey] as number)
      : 1;
    return { startFrame, endFrame: startFrame + dur };
  }
  if (ext.startSecKey && typeof item[ext.startSecKey] === "number") {
    const startSec = item[ext.startSecKey] as number;
    const endSec = ext.endSecKey && typeof item[ext.endSecKey] === "number"
      ? (item[ext.endSecKey] as number)
      : ext.durationSecKey && typeof item[ext.durationSecKey] === "number"
        ? startSec + (item[ext.durationSecKey] as number)
        : startSec + 1;
    return { startFrame: Math.floor(startSec * fps), endFrame: Math.ceil(endSec * fps) };
  }
  return null;
}

function inferWindow(item: Record<string, unknown>, fps: number): FrameWindow | null {
  if (typeof item.fromFrame === "number") {
    const dur = typeof item.durationInFrames === "number" ? item.durationInFrames : 1;
    return { startFrame: item.fromFrame, endFrame: item.fromFrame + dur };
  }
  if (typeof item.startFrame === "number") {
    const endFrame = typeof item.endFrame === "number"
      ? item.endFrame
      : item.startFrame + (typeof item.durationInFrames === "number" ? item.durationInFrames : 1);
    return { startFrame: item.startFrame, endFrame };
  }
  if (typeof item.atFrame === "number") {
    const dur = typeof item.durationInFrames === "number"
      ? item.durationInFrames
      : typeof item.durationSec === "number"
        ? Math.ceil(item.durationSec * fps)
        : typeof item.duration_sec === "number"
          ? Math.ceil(item.duration_sec * fps)
          : fps * 4;
    return { startFrame: item.atFrame, endFrame: item.atFrame + dur };
  }
  if (typeof item.start_sec === "number") {
    const endSec = typeof item.end_sec === "number"
      ? item.end_sec
      : typeof item.duration_sec === "number"
        ? item.start_sec + item.duration_sec
        : item.start_sec + 1;
    return { startFrame: Math.floor(item.start_sec * fps), endFrame: Math.ceil(endSec * fps) };
  }
  if (typeof item.startSec === "number") {
    const endSec = typeof item.endSec === "number"
      ? item.endSec
      : typeof item.durationSec === "number"
        ? item.startSec + item.durationSec
        : item.startSec + 1;
    return { startFrame: Math.floor(item.startSec * fps), endFrame: Math.ceil(endSec * fps) };
  }
  return null;
}

function filterTimedArray(items: unknown, startFrame: number, endFrame: number, fps: number, pad = DEFAULT_PAD_FRAMES): unknown[] {
  if (!Array.isArray(items)) return [];
  const kept: unknown[] = [];
  let sequentialCursorSec = 0;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") {
      kept.push(raw);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    let win = inferWindow(obj, fps);
    if (!win && typeof obj.duration_sec === "number") {
      win = {
        startFrame: Math.floor(sequentialCursorSec * fps),
        endFrame: Math.ceil((sequentialCursorSec + obj.duration_sec) * fps),
      };
      sequentialCursorSec += obj.duration_sec;
    }
    if (!win || overlaps(win.startFrame, win.endFrame, startFrame, endFrame, pad)) {
      kept.push(raw);
    }
  }
  return kept;
}

export function detectSlicePreset(props: Record<string, unknown>): SlicePreset {
  if (Array.isArray(props.cuts) || (props.edit && typeof props.edit === "object" && Array.isArray((props.edit as Record<string, unknown>).cuts))) {
    return "kogatana";
  }
  if (props.structure && typeof props.structure === "object" && props.images && typeof props.images === "object") {
    return "lyrics";
  }
  if (Array.isArray(props.scenes) || Array.isArray((props.scenes as { scenes?: unknown } | undefined)?.scenes)) {
    return "scenes";
  }
  return "auto";
}

export function extractPropsSlice(
  props: Record<string, unknown>,
  startFrame: number,
  endFrame: number,
  fps: number,
  preset: SlicePreset = "auto",
  customSlices?: CustomSliceExtractor[],
  includeAudio = false,
): Record<string, unknown> {
  const effectivePreset = preset === "auto" ? detectSlicePreset(props) : preset;
  const slice: Record<string, unknown> = {};

  if (effectivePreset === "custom" && customSlices && customSlices.length > 0) {
    const handledRoots = new Set(customSlices.map((c) => c.arrayPath.split(".")[0]));
    for (const [k, v] of Object.entries(props)) {
      if (!handledRoots.has(k)) slice[k] = v;
    }
    slice.__customSlices = customSlices.map((ext) => {
      const arr = getAtPath(props, ext.arrayPath);
      if (!Array.isArray(arr)) return { path: ext.arrayPath, items: [] };
      const pad = ext.padFrames ?? DEFAULT_PAD_FRAMES;
      const items = arr.filter((raw) => {
        if (!raw || typeof raw !== "object") return true;
        const win = itemWindowFromExtractor(raw as Record<string, unknown>, ext, fps);
        return !win || overlaps(win.startFrame, win.endFrame, startFrame, endFrame, pad);
      });
      return { path: ext.arrayPath, items };
    });
    return slice;
  }

  const collections: ReadonlySet<string> = new Set(PRESET_COLLECTIONS[effectivePreset === "custom" ? "auto" : effectivePreset]
    ?? PRESET_COLLECTIONS.auto);
  for (const [key, value] of Object.entries(props)) {
    if (key === "audio" && !includeAudio) continue;
    if (collections.has(key)) {
      const nestedKey = TIMED_COLLECTIONS[key as TimedCollection];
      if (Array.isArray(value)) {
        slice[key] = filterTimedArray(value, startFrame, endFrame, fps);
        continue;
      }
      if (nestedKey && value && typeof value === "object") {
        const wrapper = value as Record<string, unknown>;
        if (Array.isArray(wrapper[nestedKey])) {
          slice[key] = { ...wrapper, [nestedKey]: filterTimedArray(wrapper[nestedKey], startFrame, endFrame, fps) };
          continue;
        }
      }
    }

    if ((key === "hook" || key === "cta") && value && typeof value === "object") {
      const window = inferWindow(value as Record<string, unknown>, fps);
      slice[key] = !window || overlaps(window.startFrame, window.endFrame, startFrame, endFrame, DEFAULT_PAD_FRAMES)
        ? value
        : null;
    } else {
      slice[key] = value;
    }
  }
  return slice;
}

export interface SliceHashInput {
  props: Record<string, unknown>;
  lock: RereelLock;
  templateSha256: string;
  composition: string;
  entry: string;
  fps: number;
  imageFormat: string;
  jpegQuality: number;
  extraArgs: string[];
  startFrame: number;
  endFrame: number;
  slicePreset?: SlicePreset;
  customSlices?: CustomSliceExtractor[];
  includeAudio?: boolean;
}

export function computeChunkSliceHash(input: SliceHashInput): string {
  const propsSlice = extractPropsSlice(
    input.props,
    input.startFrame,
    input.endFrame,
    input.fps,
    input.slicePreset ?? "auto",
    input.customSlices,
    input.includeAudio,
  );
  const referencedMedia = new Set<string>();
  collectMediaStrings(propsSlice, referencedMedia);

  const mediaHashes: Record<string, string> = {};
  for (const ref of Array.from(referencedMedia).sort()) {
    const locked = input.lock.items[ref];
    mediaHashes[ref] = locked ? locked.sha256 : "unlocked";
  }

  return sha256Json({
    version: 1,
    frames: [input.startFrame, input.endFrame],
    composition: input.composition,
    entry: input.entry,
    templateSha256: input.templateSha256,
    fps: input.fps,
    imageFormat: input.imageFormat,
    jpegQuality: input.jpegQuality,
    extraArgs: input.extraArgs,
    ...(input.includeAudio ? { includeAudio: true } : {}),
    propsSlice,
    mediaHashes,
  });
}

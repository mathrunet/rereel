/**
 * Core type definitions for `@mathrunet/rereel`.
 */

export type ReelKind = "remotion_single" | "remotion_chapter" | "composite_merge";

export type SlicePreset = "kogatana" | "scenes" | "lyrics" | "custom" | "auto";

export interface CustomSliceExtractor {
  /** Dot-separated path to an array of timed items inside props.json (e.g. "timeline.clips"). */
  arrayPath: string;
  /** Field name for start time in seconds (mutually exclusive with startFrameKey). */
  startSecKey?: string;
  /** Field name for end time in seconds. */
  endSecKey?: string;
  /** Field name for duration in seconds. */
  durationSecKey?: string;
  /** Field name for start frame (integer). */
  startFrameKey?: string;
  /** Field name for duration in frames (integer). */
  durationFramesKey?: string;
  /** Optional transition padding in frames around item boundaries. */
  padFrames?: number;
}

export interface TemplateRef {
  /** Where the Remotion template lives. */
  source: "local" | "storage" | "builtin";
  /** Human-readable template name (e.g. "short", "basic", "kogatana"). */
  name: string;
  /** Local directory path when source === "local". */
  path?: string;
  /** Storage URI (e.g. "asset://...", "s3://...") when source === "storage" (archive tar.gz or zip). */
  uri?: string;
  /** Expected SHA-256 of a storage template archive. */
  archiveSha256?: string;
  /** Optional provider name in StorageConfig. */
  provider?: string;
  /** Remotion entry file relative to template root (default auto-detected). */
  entry?: string;
  /** Remotion Composition ID. */
  composition: string;
}

export interface VideoSpec {
  width: number;
  height: number;
  aspect: string;
  fps: number;
  /** Frames per incremental render chunk (default 300). */
  chunkFrames?: number;
  /** Image format for Remotion render (default "jpeg"). */
  imageFormat?: "jpeg" | "png";
  /** JPEG quality for Remotion render (default 80). */
  jpegQuality?: number;
  /** Concurrency passed to Remotion render (default 2). */
  concurrency?: number;
  /** Extra CLI arguments forwarded to `remotion render`. */
  remotionArgs?: string[];
}

export interface CompositePartRef {
  /** Logical part ID (e.g. "c01", "opening", "end_card"). */
  id: string;
  /** "chapter" points to a child rereel bundle; "media" points to a locked media file in rereel.lock.json. */
  kind: "chapter" | "media";
  /** Relative path to child rereel directory (when kind === "chapter"). */
  reelDir?: string;
  /** Relative media path in rereel.lock.json (when kind === "media"). */
  mediaPath?: string;
  /** Optional role for brand parts. */
  role?: "opening" | "end_card" | "insert";
}

export interface RereelSpec {
  schemaVersion: 1;
  kind: ReelKind;
  template?: TemplateRef;
  video: VideoSpec;
  /** How slice hashing extracts timed items from props.json. */
  slicePreset?: SlicePreset;
  /** Custom timed array descriptors when slicePreset === "custom". */
  customSlices?: CustomSliceExtractor[];
  /** Audio compilation mode: "mix_plan" compiles mix_plan.json via FFmpeg; "remotion" leaves audio inside Remotion; "none" outputs muted video. */
  audioMode: "mix_plan" | "remotion" | "none";
  /** Optional list of parts when kind === "composite_merge". */
  parts?: CompositePartRef[];
  /** Relative path to props.json (default "props.json"). */
  propsFile?: string;
  /** Relative path to mix_plan.json (default "mix_plan.json"). */
  mixPlanFile?: string;
  /** Relative path to rereel.lock.json (default "rereel.lock.json"). */
  lockFile?: string;
  /** Relative path to timing.json (optional). */
  timingFile?: string;
  /** Relative path to captions.srt (optional). */
  captionsFile?: string;
  /** Relative path to chapters.json (optional). */
  chaptersFile?: string;
  /** Key in props.json holding the beat track written by `rereel beats` (default "beats"). */
  beatsPropsKey?: string;
}

export type MediaKind = "image" | "video" | "audio" | "font" | "svg" | "archive" | "other";

export interface LockedAsset {
  /** Storage source kind: "storage" (resolved via provider) or "template" (bundled inside Remotion template). */
  source: "storage" | "template";
  /** Storage provider name (e.g. "local-cache", "s3", "command"). */
  provider?: string;
  /** Provider-specific URI (e.g. "cas://<sha256>", "s3://...", "asset://..."). */
  uri?: string;
  /** Template-relative path when source === "template". */
  templateRel?: string;
  /** SHA-256 hex digest of the exact asset bytes. */
  sha256: string;
  /** File size in bytes. */
  bytes: number;
  kind: MediaKind;
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  /** True if ffprobe detected variable frame rate (r_frame_rate != avg_frame_rate). */
  vfr?: boolean;
}

export interface RereelLock {
  schemaVersion: 1;
  /** Map of relative path (e.g. "media/bg_s001.png") -> locked asset metadata. */
  items: Record<string, LockedAsset>;
}

export interface AudioSettings {
  narration_lufs: number;
  bgm_lufs_under_narration: number;
  bgm_lufs_in_gaps: number;
  sfx_peak_dbfs: number;
  brand_parts_lufs: number;
  crossfade_sec: number;
  master_lufs?: number | null;
  true_peak_dbtp: number;
  duck_ramp_sec: number;
  end_card_delay_sec: number;
  end_card_fade_in_sec: number;
  end_card_fade_out_sec: number;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  narration_lufs: -16.0,
  bgm_lufs_under_narration: -22.0,
  bgm_lufs_in_gaps: -16.0,
  sfx_peak_dbfs: -12.0,
  brand_parts_lufs: -16.0,
  crossfade_sec: 0.5,
  master_lufs: null,
  true_peak_dbtp: -1.5,
  duck_ramp_sec: 0.3,
  end_card_delay_sec: 0.0,
  end_card_fade_in_sec: 0.8,
  end_card_fade_out_sec: 3.0,
};

export interface NarrationSegment {
  id?: string;
  path: string;
  /** Timeline placement start in seconds. */
  start_sec: number;
  /** Source audio offset in seconds (default 0). */
  src_start_sec?: number;
  /** Segment duration in seconds (default: until end of timeline or source). */
  duration_sec?: number;
  gain_db?: number;
  fade_in_sec?: number;
  fade_out_sec?: number;
  /** Optional spoken text for AI readability & grepability. */
  text?: string;
}

export interface BgmCue {
  path: string;
  start_sec: number;
  end_sec?: number | null;
  src_start_sec?: number;
  loop?: boolean;
  gain_db?: number;
  fade_in_sec?: number;
  fade_out_sec?: number;
}

export interface SfxCue {
  path: string;
  at_sec: number;
  gain_db?: number;
}

export interface BrandAudioPart {
  path: string;
  role: "opening" | "end_card" | string;
  start_sec: number;
  end_sec?: number | null;
  delay_sec?: number | null;
  fade_in_sec?: number | null;
  fade_out_sec?: number | null;
  /** Loop the source until end_sec (or the end of the timeline). Default false. */
  loop?: boolean;
  gain_db?: number;
}

export interface ChapterAudioPlacement {
  dir: string;
  start_sec: number;
  src_start_sec?: number;
  src_end_sec?: number | null;
}

export interface MixPlan {
  duration_sec?: number;
  audio?: Partial<AudioSettings>;
  narration?: NarrationSegment[];
  bgm?: BgmCue[];
  sfx?: SfxCue[];
  brand?: BrandAudioPart[];
  chapters?: ChapterAudioPlacement[];
  /** Speech intervals [[startSec, endSec], ...] for BGM ducking. */
  speech?: Array<[number, number]>;
  fade_out_sec?: number;
}

export interface StorageProviderConfig {
  type: "local-cache" | "s3" | "http" | "command";
  /** For local-cache: cache root directory (default ~/.cache/rereel/cas). */
  cacheDir?: string;
  /** For s3: bucket name, endpoint, region, prefix, accessKeyEnv, secretKeyEnv. */
  bucket?: string;
  endpoint?: string;
  region?: string;
  prefix?: string;
  accessKeyEnv?: string;
  secretKeyEnv?: string;
  /** For http: optional base URL. */
  baseUrl?: string;
  /** For command: shell command template for resolving URI -> JSON { localPath } or stdout path. Placeholders: {uri}, {dest}, {sha256}. */
  resolveCommand?: string;
  /** For command: shell command template for storing local file -> JSON { uri | id }. Placeholders: {path}, {kind}, {sha256}, {tags}. */
  storeCommand?: string;
  /** Default tags passed to storeCommand. */
  defaultTags?: string;
}

export interface StorageConfig {
  defaultProvider: string;
  providers: Record<string, StorageProviderConfig>;
}

export interface CutSegment {
  id: string;
  srcStartSec: number;
  srcEndSec: number;
  durationSec: number;
  timelineStartSec: number;
  timelineEndSec: number;
  fadeInSec: number;
  fadeOutSec: number;
  text?: string;
}

export interface RetakeDrop {
  srcStartSec: number;
  srcEndSec: number;
  reason: "retake" | "silence" | "filler";
  text?: string;
}

export interface CutRetakesResult {
  sourcePath: string;
  sourceDurationSec: number;
  keptDurationSec: number;
  removedSec: number;
  tempoRatio: 1.0;
  segments: CutSegment[];
  dropped: RetakeDrop[];
  speechIntervals: Array<[number, number]>;
}

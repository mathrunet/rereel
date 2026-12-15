/**
 * 動画の書き出しプロファイル（encode_profile.json）を読み、ffmpeg の引数を作る。
 *
 * 正本は Samurai の claude_settings/samurai/templates/remotion/_shared/encode_profile.json。
 * Remotion テンプレート（remotion.config.ts）・scripts/media/lib/encode_profile.py と同じ JSON・同じ引数にそろえる。
 *
 * JSON を探す順:
 *   1. 環境変数 SAMURAI_ENCODE_PROFILE_PATH
 *   2. ~/.samurai/templates/remotion/<テンプレート>/src/shared/encode/encode_profile.json
 *   3. 同梱の既定値（DEFAULT_ENCODE_PROFILE_DOC。正本と同じ値）
 *
 * プロファイル名: 明示（short / long）→ 環境変数 SAMURAI_ENCODE_PROFILE → 縦横（幅 > 高さ なら long、それ以外は short）。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EXIT_USAGE, RereelError } from "../utils.js";

export type EncodeProfileName = "short" | "long";

export interface EncodeRateTier {
  max_fps: number;
  bitrate: string;
  maxrate: string;
  bufsize: string;
}

export interface EncodeProfile {
  description?: string;
  video: {
    codec: string;
    profile: string;
    level: string;
    level_high_fps?: string;
    pix_fmt: string;
    fps: number | null;
    rate_tiers: EncodeRateTier[];
    gop_seconds: number;
    closed_gop: boolean;
    bframes: number;
    color_space: string;
    color_range: string;
  };
  audio: { codec: string; profile: string; bitrate: string; sample_rate: number; channels: number };
  container: { format: string; faststart: boolean };
}

export interface EncodeProfileDoc {
  version: number;
  profiles: Record<EncodeProfileName, EncodeProfile>;
  [key: string]: unknown;
}

export interface LoadedEncodeProfileDoc {
  doc: EncodeProfileDoc;
  /** 読んだ JSON のパス。同梱の既定値を使ったときは null。 */
  path: string | null;
}

export const ENCODE_PROFILE_ENV = "SAMURAI_ENCODE_PROFILE";
export const ENCODE_PROFILE_PATH_ENV = "SAMURAI_ENCODE_PROFILE_PATH";
export const ENCODE_PROFILE_TEMPLATES = [
  "basic", "short", "kogatana_base", "ads", "lyrics_pv", "short_anime", "three", "motion_loops",
] as const;

const RATE_TIERS: EncodeRateTier[] = [
  { max_fps: 30, bitrate: "8M", maxrate: "12M", bufsize: "16M" },
  { max_fps: 60, bitrate: "12M", maxrate: "18M", bufsize: "24M" },
];

/** 正本（encode_profile.json）と同じ値の既定プロファイル。JSON が見つからないときに使う。 */
export const DEFAULT_ENCODE_PROFILE_DOC: EncodeProfileDoc = {
  version: 1,
  selection: { env: ENCODE_PROFILE_ENV, auto: "幅 > 高さ なら long、それ以外（縦・正方形）は short" },
  check: { min_video_bitrate_ratio: 0.7 },
  profiles: {
    short: {
      video: {
        codec: "h264", profile: "high", level: "4.1", level_high_fps: "4.2", pix_fmt: "yuv420p", fps: 30,
        rate_tiers: RATE_TIERS, gop_seconds: 0.5, closed_gop: true, bframes: 2, color_space: "bt709", color_range: "tv",
      },
      audio: { codec: "aac", profile: "LC", bitrate: "128k", sample_rate: 48000, channels: 2 },
      container: { format: "mp4", faststart: true },
    },
    long: {
      video: {
        codec: "h264", profile: "high", level: "4.2", level_high_fps: "4.2", pix_fmt: "yuv420p", fps: null,
        rate_tiers: RATE_TIERS, gop_seconds: 0.5, closed_gop: true, bframes: 2, color_space: "bt709", color_range: "tv",
      },
      audio: { codec: "aac", profile: "LC", bitrate: "384k", sample_rate: 48000, channels: 2 },
      container: { format: "mp4", faststart: true },
    },
  },
};

export interface EncodeProfileLookup {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/** JSON を探す候補のパス（探す順）。 */
export function encodeProfileCandidatePaths(lookup: EncodeProfileLookup = {}): string[] {
  const env = lookup.env ?? process.env;
  const home = lookup.homeDir ?? homedir();
  const paths: string[] = [];
  const fromEnv = env[ENCODE_PROFILE_PATH_ENV]?.trim();
  if (fromEnv) paths.push(resolve(fromEnv.replace(/^~(?=$|\/)/, home)));
  for (const name of ENCODE_PROFILE_TEMPLATES) {
    paths.push(join(home, ".samurai", "templates", "remotion", name, "src", "shared", "encode", "encode_profile.json"));
  }
  return paths;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** encode_profile.json を読む（見つからなければ同梱の既定値）。 */
export function loadEncodeProfileDoc(lookup: EncodeProfileLookup = {}): LoadedEncodeProfileDoc {
  for (const path of encodeProfileCandidatePaths(lookup)) {
    if (!isFile(path)) continue;
    let doc: EncodeProfileDoc;
    try {
      doc = JSON.parse(readFileSync(path, "utf8")) as EncodeProfileDoc;
    } catch (error) {
      throw new RereelError(`Cannot read encode_profile.json: ${path}: ${(error as Error).message}`, EXIT_USAGE);
    }
    for (const name of ["short", "long"] as const) {
      if (!doc?.profiles?.[name]?.video || !doc.profiles[name].audio) {
        throw new RereelError(`encode_profile.json has no "${name}" profile: ${path}`, EXIT_USAGE);
      }
    }
    return { doc, path };
  }
  return { doc: DEFAULT_ENCODE_PROFILE_DOC, path: null };
}

/** プロファイル名を決める（明示 → SAMURAI_ENCODE_PROFILE → 縦横。縦横も無ければ short）。 */
export function resolveEncodeProfileName(
  explicit?: string | null,
  width?: number,
  height?: number,
  env: NodeJS.ProcessEnv = process.env,
): EncodeProfileName {
  for (const value of [explicit, env[ENCODE_PROFILE_ENV]]) {
    const v = (value ?? "").trim().toLowerCase();
    if (v === "short" || v === "long") return v;
    if (v !== "" && v !== "auto") {
      throw new RereelError(`Encode profile must be short, long or auto: ${value}`, EXIT_USAGE);
    }
  }
  if (width && height) return width > height ? "long" : "short";
  return "short";
}

export interface SelectEncodeProfileOptions extends EncodeProfileLookup {
  /** short / long / auto（未指定・auto は環境変数 → 縦横で決める）。 */
  name?: string | null;
  width?: number;
  height?: number;
  doc?: EncodeProfileDoc;
}

export interface SelectedEncodeProfile {
  name: EncodeProfileName;
  profile: EncodeProfile;
  path: string | null;
}

/** 出力の縦横（または明示指定）からプロファイルを選ぶ。 */
export function selectEncodeProfile(options: SelectEncodeProfileOptions = {}): SelectedEncodeProfile {
  const loaded = options.doc ? { doc: options.doc, path: null } : loadEncodeProfileDoc(options);
  const name = resolveEncodeProfileName(options.name, options.width, options.height, options.env ?? process.env);
  return { name, profile: loaded.doc.profiles[name], path: loaded.path };
}

/** fps に合うビットレートの段（max_fps 以下の最初の段。超えたら最後の段）。 */
export function rateTierFor(profile: EncodeProfile, fps: number): EncodeRateTier {
  const tiers = [...profile.video.rate_tiers].sort((a, b) => a.max_fps - b.max_fps);
  return tiers.find((tier) => fps <= tier.max_fps + 0.01) ?? tiers[tiers.length - 1];
}

export function levelFor(profile: EncodeProfile, fps: number): string {
  return fps > 30.01 && profile.video.level_high_fps ? profile.video.level_high_fps : profile.video.level;
}

export function gopFor(profile: EncodeProfile, fps: number): number {
  return Math.max(1, Math.round(fps * Number(profile.video.gop_seconds)));
}

export function x264ParamsFor(profile: EncodeProfile): string {
  const params = [profile.video.closed_gop === false ? "open-gop=1" : "open-gop=0"];
  if (profile.video.color_space === "bt709") params.push("colorprim=bt709", "transfer=bt709", "colormatrix=bt709");
  return params.join(":");
}

/** libx264 で再エンコードする映像の引数（CRF は使わずビットレート指定。encode_profile.py の video_args と同じ）。 */
export function encodeVideoArgs(profile: EncodeProfile, fps: number): string[] {
  const tier = rateTierFor(profile, fps);
  const video = profile.video;
  const args = [
    "-c:v", "libx264", "-pix_fmt", video.pix_fmt,
    "-b:v", tier.bitrate, "-maxrate", tier.maxrate, "-bufsize", tier.bufsize,
    "-g", String(gopFor(profile, fps)), "-bf", String(video.bframes),
    "-profile:v", video.profile, "-level:v", levelFor(profile, fps),
    "-x264-params", x264ParamsFor(profile),
  ];
  if (video.color_space === "bt709") {
    args.push("-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", video.color_range || "tv");
  }
  return args;
}

export function encodeAudioArgs(profile: EncodeProfile): string[] {
  const audio = profile.audio;
  return ["-c:a", audio.codec, "-b:a", audio.bitrate, "-ar", String(audio.sample_rate), "-ac", String(audio.channels)];
}

export function encodeContainerArgs(profile: EncodeProfile): string[] {
  return profile.container?.faststart === false ? [] : ["-movflags", "+faststart"];
}

const BT601_COLOR_SPACES = new Set(["bt470bg", "smpte170m"]);

/**
 * 元の映像の color_space が bt601（bt470bg / smpte170m）なら bt709 へ変換するフィルタ（不要なら null）。
 * タグだけ bt709 に付け替えると色がずれるため、再エンコードで bt709 にそろえるときにフィルタグラフの先頭へ足す。
 */
export function colorConvertFilter(sourceColorSpace: unknown, profile?: EncodeProfile): string | null {
  if (profile && profile.video.color_space !== "bt709") return null;
  const source = typeof sourceColorSpace === "string" ? sourceColorSpace.trim() : "";
  return BT601_COLOR_SPACES.has(source) ? `colorspace=all=bt709:iall=${source}:fast=1` : null;
}

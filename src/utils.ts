/**
 * Shared filesystem, hashing, JSON, FFmpeg/FFprobe, and SRT utilities.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants as fsConstants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import type { MediaKind } from "./types.js";

export class RereelError extends Error {
  readonly code: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, code = 1, details?: Record<string, unknown>) {
    super(message);
    this.name = "RereelError";
    this.code = code;
    this.details = details;
  }
}

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_DEPENDENCY = 3;
export const EXIT_COMMAND = 4;

/** Canonical deterministic JSON serialization with sorted keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    if (obj[k] !== undefined) {
      pairs.push(JSON.stringify(k) + ":" + canonicalJson(obj[k]));
    }
  }
  return "{" + pairs.join(",") + "}";
}

export function sha256String(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256String(canonicalJson(value));
}

export function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

export function readJsonFile<T>(filePath: string): T {
  if (!existsSync(filePath)) {
    throw new RereelError(`File not found: ${filePath}`, EXIT_USAGE);
  }
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch (err) {
    throw new RereelError(`Invalid JSON in ${filePath}: ${String(err)}`, EXIT_USAGE);
  }
}

export function writeJsonFile(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

/** Fast copy using APFS/Btrfs CoW clonefile when supported, falling back to regular copy. */
export function fastCopyFile(src: string, dest: string): void {
  const absSrc = resolve(src);
  const absDest = resolve(dest);
  if (absSrc === absDest) {
    return;
  }
  mkdirSync(dirname(absDest), { recursive: true });
  try {
    copyFileSync(absSrc, absDest, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(absSrc, absDest);
  }
}

export function detectMediaKind(filePath: string): MediaKind {
  const ext = extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"].includes(ext)) return "image";
  if ([".mp4", ".webm", ".mov", ".m4v", ".mkv"].includes(ext)) return "video";
  if ([".wav", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac"].includes(ext)) return "audio";
  if ([".ttf", ".otf", ".woff", ".woff2"].includes(ext)) return "font";
  if (ext === ".svg") return "svg";
  if ([".gz", ".tgz", ".tar", ".zip"].includes(ext)) return "archive";
  return "other";
}

export interface RunResult {
  stdout: string;
  stderr: string;
  status: number;
}

export function runProcess(
  cmd: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; allowFailure?: boolean; env?: NodeJS.ProcessEnv } = {},
): RunResult {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? 600_000,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: options.env ?? process.env,
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code === "ENOENT" ? EXIT_DEPENDENCY : EXIT_COMMAND;
    throw new RereelError(`Failed to execute ${cmd}: ${res.error.message}`, code, { command: cmd });
  }
  const status = res.status ?? 1;
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  if (status !== 0 && !options.allowFailure) {
    const lastErr = stderr.trim().split("\n").pop()?.trim();
    throw new RereelError(
      `Command failed (exit ${status}): ${cmd} ${args.slice(0, 4).join(" ")}${lastErr ? ` -- ${lastErr}` : ""}`,
      EXIT_COMMAND,
      { exitCode: status, stderr: stderr.slice(-1500), stdout: stdout.slice(-500) },
    );
  }
  return { stdout, stderr, status };
}

export function ffmpegBin(): string {
  return process.env.REREEL_FFMPEG_BIN || process.env.TSURUGI_FFMPEG_BIN || "ffmpeg";
}

let filterScriptFlag: string | null = null;

/**
 * Returns ffmpeg arguments that load a filter graph from a file.
 *
 * FFmpeg 7.1+ uses `-/filter_complex <file>`; `-filter_complex_script` was
 * deprecated in 7.1 and removed in later releases. Older builds only support
 * the legacy flag, so the supported one is detected once and cached.
 */
export function filterScriptArgs(path: string): string[] {
  if (filterScriptFlag === null) {
    let help = "";
    try {
      help = runProcess(ffmpegBin(), ["-hide_banner", "-h", "full"], { allowFailure: true, timeoutMs: 60_000 }).stdout;
    } catch {
      help = "";
    }
    // Recent builds no longer mention the legacy flag at all, so default to the
    // modern syntax and only fall back when the help lists the legacy flag
    // without referring to -/filter_complex (FFmpeg < 7.1).
    const legacyOnly = help.includes("filter_complex_script") && !help.includes("-/filter_complex");
    filterScriptFlag = legacyOnly ? "-filter_complex_script" : "-/filter_complex";
  }
  return [filterScriptFlag, path];
}

export function ffprobeBin(): string {
  return process.env.REREEL_FFPROBE_BIN || process.env.TSURUGI_FFPROBE_BIN || "ffprobe";
}

export interface MediaProbeInfo {
  durationSec?: number;
  width?: number;
  height?: number;
  fps?: number;
  avgFps?: number;
  vfr?: boolean;
  nbFrames?: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

function parseFraction(value: unknown): number | undefined {
  if (typeof value !== "string" || !value || value === "0/0") return undefined;
  if (value.includes("/")) {
    const [a, b] = value.split("/").map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && b > 0) return a / b;
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function probeMedia(filePath: string): MediaProbeInfo {
  const res = runProcess(ffprobeBin(), [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    filePath,
  ], { timeoutMs: 120_000 });
  const parsed = JSON.parse(res.stdout) as {
    format?: { duration?: string };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = parsed.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  const durationRaw = parsed.format?.duration ?? (v?.duration as string | undefined) ?? (a?.duration as string | undefined);
  const durationSec = durationRaw !== undefined && Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : undefined;
  const fps = v ? parseFraction(v.r_frame_rate) : undefined;
  const avgFps = v ? parseFraction(v.avg_frame_rate) : undefined;
  const vfr = fps !== undefined && avgFps !== undefined ? Math.abs(fps - avgFps) > 0.25 : false;
  const nbFramesRaw = v?.nb_frames ?? v?.nb_read_packets;
  const nbFrames = nbFramesRaw !== undefined && Number.isFinite(Number(nbFramesRaw)) ? Number(nbFramesRaw) : undefined;
  return {
    durationSec,
    width: typeof v?.width === "number" ? v.width : undefined,
    height: typeof v?.height === "number" ? v.height : undefined,
    fps: fps !== undefined ? Math.round(fps * 1000) / 1000 : undefined,
    avgFps: avgFps !== undefined ? Math.round(avgFps * 1000) / 1000 : undefined,
    vfr,
    nbFrames,
    hasAudio: Boolean(a),
    hasVideo: Boolean(v),
  };
}

export function countVideoFrames(filePath: string): number {
  const res = runProcess(ffprobeBin(), [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-count_packets",
    "-show_entries",
    "stream=nb_frames,nb_read_packets",
    "-of",
    "json",
    filePath,
  ], { timeoutMs: 120_000 });
  const parsed = JSON.parse(res.stdout) as { streams?: Array<Record<string, unknown>> };
  const s = parsed.streams?.[0] ?? {};
  const val = s.nb_frames && s.nb_frames !== "N/A" ? s.nb_frames : s.nb_read_packets;
  const n = Number(val);
  return Number.isFinite(n) ? n : -1;
}

export function fileByteSize(filePath: string): number {
  return statSync(filePath).size;
}

export interface SrtCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
}

function parseSrtTime(ts: string): number {
  const m = ts.trim().match(/^(\d+):(\d{2}):(\d{2})[,.](\d{3})$/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function formatSrtTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

export function parseSrt(content: string): SrtCue[] {
  const blocks = content.replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  const cues: SrtCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    if (lines.length < 3) continue;
    const idx = Number(lines[0].trim());
    const parts = lines[1].split("-->");
    if (parts.length !== 2) continue;
    cues.push({
      index: Number.isFinite(idx) ? idx : cues.length + 1,
      startSec: parseSrtTime(parts[0]),
      endSec: parseSrtTime(parts[1]),
      text: lines.slice(2).join("\n"),
    });
  }
  return cues;
}

export function formatSrt(cues: SrtCue[]): string {
  return (
    cues
      .map((c, i) => `${i + 1}\n${formatSrtTime(c.startSec)} --> ${formatSrtTime(c.endSec)}\n${c.text}`)
      .join("\n\n") + (cues.length > 0 ? "\n" : "")
  );
}

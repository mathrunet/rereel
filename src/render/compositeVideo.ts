import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VideoSpec } from "../types.js";
import { EXIT_FAIL, RereelError, countVideoFrames, ffmpegBin, ffprobeBin, runProcess } from "../utils.js";

interface VideoPart {
  path: string;
  stream: {
    codec_type: string;
    width: number;
    height: number;
    r_frame_rate?: string;
    avg_frame_rate?: string;
    start_time?: string;
    nb_frames?: string;
    [key: string]: unknown;
  };
  frames: number;
  streamCount: number;
}

function probeVideoPart(path: string): VideoPart {
  const { stdout } = runProcess(ffprobeBin(), [
    "-v", "error", "-show_streams", "-show_data_hash", "sha256", "-of", "json", path,
  ], { timeoutMs: 120_000 });
  const streams = (JSON.parse(stdout) as { streams: VideoPart["stream"][] }).streams;
  const stream = streams.find(({ codec_type }) => codec_type === "video");
  if (!stream) {
    throw new RereelError(`Composite part has no video stream: ${path}`, EXIT_FAIL);
  }
  const frames = Number(stream.nb_frames) || countVideoFrames(path);
  if (frames < 1) {
    throw new RereelError(`Cannot determine frame count for composite part: ${path}`, EXIT_FAIL);
  }
  return { path, stream, frames, streamCount: streams.length };
}

function matchesFrameRate(rate: string | undefined, fps: number): boolean {
  const [numerator, denominator = "1"] = (rate ?? "").split("/");
  return Math.abs(Number(numerator) / Number(denominator) - fps) < 0.001;
}

const COPY_STREAM_FIELDS = [
  "codec_name", "codec_tag_string", "extradata_hash", "pix_fmt", "time_base", "sample_aspect_ratio",
  "color_range", "color_space", "color_transfer", "color_primaries", "field_order",
];

/** Concatenates video-only streams after checking codecs, geometry and timing. */
export function concatenateCompositeVideo(paths: string[], video: VideoSpec, buildDir: string): string {
  const ffmpeg = ffmpegBin();
  const parts = paths.map(probeVideoPart);
  const reference = parts[0].stream;
  const canCopy = parts.every(({ stream }) =>
    stream.width === video.width && stream.height === video.height &&
    matchesFrameRate(stream.r_frame_rate, video.fps) && matchesFrameRate(stream.avg_frame_rate, video.fps) &&
    Number(stream.start_time ?? "0") === 0 &&
    COPY_STREAM_FIELDS.every((key) => stream[key] === reference[key]),
  );

  const videoOnlyParts = parts.map((part, index) => {
    if (canCopy && part.streamCount === 1) return part;
    const path = join(buildDir, `composite-part-${index}.video.mp4`);
    const codec = canCopy ? ["-c:v", "copy"] : [
      "-vf", [
        `scale=${video.width}:${video.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
        `pad=${video.width}:${video.height}:(ow-iw)/2:(oh-ih)/2`,
        "setsar=1", "setpts=PTS-STARTPTS", `fps=${video.fps}:start_time=0`,
      ].join(","),
      "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
    ];
    runProcess(ffmpeg, ["-y", "-v", "error", "-i", part.path, "-map", "0:v:0", ...codec, path]);
    return probeVideoPart(path);
  });

  const concatList = join(buildDir, "concat_parts.txt");
  writeFileSync(concatList, videoOnlyParts.map(({ path, frames }) =>
    `file '${path.replace(/'/g, "'\\''")}'\nduration ${(frames / video.fps).toFixed(9)}\n`,
  ).join(""), "utf8");
  const mutedFinal = join(buildDir, "final.video.mp4");
  runProcess(ffmpeg, [
    "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatList,
    "-map", "0:v:0", "-c:v", "copy", "-movflags", "+faststart", mutedFinal,
  ]);
  const expectedFrames = videoOnlyParts.reduce((total, part) => total + part.frames, 0);
  const actualFrames = countVideoFrames(mutedFinal);
  if (actualFrames !== expectedFrames) {
    throw new RereelError(`Composite frame count mismatch: expected ${expectedFrames}, got ${actualFrames}`, EXIT_FAIL);
  }
  return mutedFinal;
}

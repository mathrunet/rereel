# rereel CLI reference (for agents)

All commands print one JSON line to stdout. Full documentation: https://rereel.dev/reference/cli/

## freeze

```bash
rereel freeze <reel_dir> [--spec <rereel.json>] [--known-uris <paths.json>]
              [--props <props.json>] [--mix-plan <mix_plan.json>]
              [--template-dir <dir>] [--template-source local|builtin|storage]
              [--template-name <name>] [--template-path <dir>] [--template-uri <uri>]
              [--template-provider <name>] [--entry <file>] [--composition <id>]
              [--kind remotion_single|remotion_chapter|composite_merge]
              [--width <w>] [--height <h>] [--aspect 16:9|9:16|1:1] [--fps <n>]
              [--chunk-frames <n>] [--slice-preset auto|kogatana|scenes|lyrics|custom]
              [--audio-mode mix_plan|remotion|none]
              [--timing <timing.json>] [--captions <captions.srt>] [--chapters <chapters.json>]
              [--provider <name>] [--tags <tags>] [--no-keep-media] [--storage-config <path>]
```

- Every media-like string in `props.json` / `mix_plan.json` (by extension, excluding URLs and `output` / `layoutReport` / `log` keys) is hashed, stored, and replaced by a lock key `media/<slug>_<sha8><ext>`.
- Files under `<template-dir>/public/{fonts,sfx,sample}/` are locked as `template` items and not uploaded.
- `--template-dir` only helps resolve paths. To record a local template use `--template-source local --template-path <dir>` (relative to the reel).
- `--known-uris`: JSON object `{ "<local path>": "<existing uri>" }`. The provider must resolve the URI to the same bytes.
- Output: `{"status":"frozen","reelDir":…,"lockedCount":…,"storedCount":…,"templateCount":…,"rereelSha256":…}`

## hydrate

```bash
rereel hydrate <reel_dir> [--template-dir <dir>] [--offline] [--storage-config <path>]
```

Output: `{"status":"hydrated","total":…,"fetched":…,"cached":…,"templateStatic":…}`. Exit `1` on SHA mismatch or offline miss.

## validate

```bash
rereel validate <reel_dir> [--check-media]
```

Output: `{"valid":true|false,"errors":[{code,path,message}],"warnings":[…]}`. Exit `1` when invalid. Common codes: `UNLOCKED_ASSET`, `ABSOLUTE_PATH`, `MISSING_URI`, `NEGATIVE_TIME`, `INVALID_DURATION`, `MEDIA_NOT_HYDRATED`, `MEDIA_SHA_MISMATCH`. `MIX_PLAN_MISSING` and `VFR_MEDIA` are warnings.

## inspect

```bash
rereel inspect <reel_dir> [--scene <id>]
```

Output: `kind`, `video`, `audioMode`, `lockedAssets`, `scenes[]` (`id`, `startSec`, `endSec`, `text`), `cutsCount`, `narrationSegments`, `bgmCues`, `sfxCues`.

## build

```bash
rereel build <reel_dir> [--out <mp4>] [--template-dir <dir>] [--offline] [--storage-config <path>]
```

- Default output: `<reel_dir>/build/output.mp4` (`composite_merge`: `build/final.mp4`).
- Chunks are `video.chunkFrames` frames (default 300) and are reused when their slice hash, file, and frame count match.
- Output: `{"status":"built","outPath":…,"sha256":…,"totalFrames":…,"fps":…,"chunksTotal":…,"chunksRendered":…,"chunksReused":…}`

## still

```bash
rereel still <reel_dir> (--frame <n>[,<n>...] | --sec <s>[,<s>...] | --scene <id>)
             [--out <png_or_dir>] [--scale <0-1>] [--template-dir <dir>] [--offline] [--force] [--storage-config <path>]
```

- Renders single composition frames as PNG with `remotion still`. `--frame`, `--sec`, and `--scene` can be combined; `--sec` uses `round(sec * fps)`, `--scene` picks the middle frame of a scene (`hook` / `cta` also work).
- Default output: `<reel_dir>/build/stills/f<00000>.png`. `--out` is a PNG path for a single frame or a directory for several.
- The Remotion bundle is cached in `build/still-bundle/` and rebuilt only when the template source or locked media change. Stills are cached by slice hash in `build/stills/manifest.json`; `--force` re-renders.
- Frames outside `0..totalFrames-1` and `composite_merge` reels fail with exit `2`.
- Output: `{"status":"rendered","fps":…,"totalFrames":…,"bundleReused":…,"frames":[{"frame":…,"sec":…,"path":…,"sha256":…,"reused":…}]}`

## patch

```bash
rereel patch <reel_dir> ripple-shift --at-sec <sec> --delta-sec <sec>
rereel patch <reel_dir> trim-segment --id <seg_id> [--src-start-sec <sec>] [--duration-sec <sec>] [--start-sec <sec>] [--gain-db <db>]
rereel patch <reel_dir> swap-asset --old <ref> --new <lock_key_or_file> [--provider <name>] [--storage-config <path>]
```

- `ripple-shift` shifts `start_sec` / `at_sec` / frame keys `>= at` and `end_sec` / `endFrame` `> at`. It skips `anchor` / `end_anchor` objects and never changes `src_start_sec`.
- `trim-segment` edits one `mix_plan.json` `narration[]` entry by `id`.
- `swap-asset` keeps the old lock entry for undo. The next `freeze` drops unused entries.

## cut-retakes

```bash
rereel cut-retakes --input <audio_or_video> [--asr-json <whisper.json>] [--script <script.md>] [--out <cuts.json>]
                   [--silence-db -40] [--min-silence-sec 0.45] [--keep-gap-sec 0.14] [--target-sec <sec>]
```

- With `--asr-json` (Whisper word timestamps), it drops retakes, fillers, and long pauses. Without it, it falls back to waveform silence detection.
- Output: `segments[]` (`id`, `srcStartSec`, `durationSec`, `timelineStartSec`, `fadeInSec`, `fadeOutSec`, `text`), `dropped[]` (`reason`: `retake` / `filler` / …), `keptDurationSec`, `removedSec`, `tempoRatio: 1`.

## Storage configuration

The configuration file is looked up in this order: `--storage-config` → `$REREEL_STORAGE_CONFIG` → `./rereel.storage.json` → `~/.config/rereel/storage.json` → built-in default (`local-cache` at `~/.cache/rereel/cas`).

Provider types:
- `local-cache`
- `s3` (AWS S3 / Cloudflare R2 / GCS; credentials are read from the variables named by `accessKeyEnv` / `secretKeyEnv`)
- `http` (read-only)
- `command` (`storeCommand` / `resolveCommand` for a custom asset database)

## Environment variables

`REREEL_FFMPEG_BIN`, `REREEL_FFPROBE_BIN`, `REREEL_REMOTION_BIN`, `REREEL_TEMPLATES_DIR`, `REREEL_STORAGE_CONFIG`.

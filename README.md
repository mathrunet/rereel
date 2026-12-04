# rereel (`@mathrunet/rereel`)

> **Video-as-Code toolkit for Remotion & AI agents** — keep only tiny JSON + lockfiles in Git, edit a single cut or caption without re-rendering the entire video, mix multi-track audio cleanly via FFmpeg, and cut silence/retakes non-destructively.

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) <a href="https://github.com/sponsors/mathrunet"><img src="https://img.shields.io/static/v1?label=Sponsor&message=%E2%9D%A4&logo=GitHub&color=ff69b4&link=https://github.com/sponsors/mathrunet" alt="GitHub Sponsor" /></a>

📖 **Documentation: [rereel.dev](https://rereel.dev)**

## Why `rereel`?

When AI coding agents (Claude Code, Codex, Cursor, etc.) produce or iterate on Remotion videos, three bottlenecks quickly appear:

1. **Git repository bloat**: Committing PNG frames, uncompressed WAV narrations, B-roll clips, and rendered MP4s balloons `.git` to gigabytes.
2. **Full re-renders on tiny tweaks**: Changing one caption or swapping one B-roll clip invalidates the entire Remotion render instead of re-rendering only the affected 10-second chunk.
3. **Destructive audio edits**: Trimming silences or stumbles/retakes by rewriting WAV files makes frame-accurate tweaks painful and degrades iteration speed.

`rereel` treats a video like an application repository:

- **Source of truth in Git (tens of KB)**: `rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`, `timing.json`, `captions.srt`, and `diagrams/*.svg`.
- **Build output (gitignored)**: `media/` (hydrated on demand from `rereel.lock.json`) and `build/` (chunk cache + stems + final MP4).

## Features

- **Lockfile-based asset hydration (`freeze` / `hydrate`)**: Pluggable storage providers (`local-cache`, S3 / Cloudflare R2 / GCS via lightweight SigV4, read-only `http`, or `command` for any custom asset DB). Verified by SHA-256 on every restore.
- **Slice-hashed incremental chunk rendering (`build`)**: Hashes only the cuts, scenes, overlays, and media SHA-256s intersecting each `[startFrame, endFrame]` chunk. Unchanged chunks are reused in 0s and concatenated via `ffmpeg -c copy`.
- **Glitch-free FFmpeg multi-track audio compilation**: Renders video chunks `--muted` and compiles narration segments, BGM with automatic speech-interval ducking, SFX, and 2-pass EBU R128 `loudnorm` in a single FFmpeg pass — eliminating chunk-boundary audio clicks.
- **Non-destructive silence & retake cutting (`cut-retakes`)**: Uses Whisper word timestamps (`--asr-json`) + FFmpeg `silencedetect` to drop false starts, stumbles, fillers, and long silences without modifying original audio/video files (`tempo_ratio = 1.0`).
- **Single-frame previews for AI agents (`still`)**: Render just the frames you edited as PNG (`--frame`, `--sec`, `--scene`) so an agent can look at the result, fix `props.json`, and check again in seconds. The Remotion bundle and unchanged frames are cached.
- **Beat sync (`beats` / `patch snap-to-beat` / `@mathrunet/rereel/beat`)**: Import the BGM's beats from an analyzer (samurai.rhythm, librosa/madmom output, …) or detect them with a built-in Node + ffmpeg tracker, snap cuts, captions, and SFX onto beats or downbeats, and drive beat-synced flashes and pulses in your template.
- **AI-friendly ripple patching (`patch` / `inspect`)**: Shift downstream timestamps across `props.json`, `mix_plan.json`, `timing.json`, and `captions.srt` atomically with `ripple-shift`, or trim individual segments.
- **AI agent skill**: [`skills/rereel/SKILL.md`](skills/rereel/SKILL.md) teaches Claude Code, Codex, Cursor, and other agents the inspect → edit → validate → still → build loop. Install it as a Claude Code plugin or with `npx skills add`.

## Installation

```bash
npm install -D @mathrunet/rereel
# or run directly
npx @mathrunet/rereel --help
```

Requires **Node.js >= 22** and **`ffmpeg` / `ffprobe`** in `PATH`.

## Teach Your AI Agent (Skill)

Install the rereel skill so your coding agent edits videos the rereel way: inspect, change a few lines of JSON, validate, and rebuild only the affected chunks.

**Claude Code** (plugin):

```text
/plugin install rereel --marketplace mathrunet/rereel
```

On older Claude Code versions, run `/plugin marketplace add mathrunet/rereel` and then `/plugin install rereel@rereel`.

**Codex, Cursor, and other agents** ([skills CLI](https://github.com/vercel-labs/skills)):

```bash
npx skills add mathrunet/rereel
```

The skill is also shipped in the npm package at `node_modules/@mathrunet/rereel/skills/rereel/`. Copy that directory to `.claude/skills/rereel/` (or your agent's skill directory) to pin it to the installed version.

Then just ask:

> Change the caption in scene s03 to "Ship it on Monday", rebuild reels/ep01, and tell me how many chunks re-rendered.

See [Using rereel with AI agents](https://rereel.dev/guides/ai-agents/).

## Quick Start

```bash
# 1. Freeze a Remotion working directory into a Git-slim rereel directory
npx @mathrunet/rereel freeze ./reels/ep01 \
  --props ./work/props.json \
  --mix-plan ./work/mix_plan.json \
  --template-source local --template-path ../../remotion-template \
  --composition Main \
  --aspect 16:9 --fps 30

# 2. Validate lockfile & references (safe for CI, no media required on disk)
npx @mathrunet/rereel validate ./reels/ep01

# 3. Hydrate media & build MP4 incrementally
npx @mathrunet/rereel build ./reels/ep01 --out ./reels/ep01/build/final.mp4

# 4. Edit one cut/caption in props.json, preview the frame, then rebuild: only the affected chunk re-renders
npx @mathrunet/rereel still ./reels/ep01 --frame 0
npx @mathrunet/rereel build ./reels/ep01 --out ./reels/ep01/build/final.mp4
```

> `--template-path` is resolved relative to the reel directory. See the [full documentation](https://rereel.dev) for every command and file format.

Try the included 10-second reel from a repository checkout:

```bash
npm ci
npm run build
node dist/cli.js build examples/minimal-short
```

The example uses its own Remotion template and writes `examples/minimal-short/build/output.mp4`. Change `hook.text` in the example's `props.json` and run the build again to render the first chunk and reuse the second.

## Beat Sync

Store the beats of the BGM in `props.json`, snap the edit onto them, and pulse your template on the beat:

```bash
# Beats from an analyzer (most accurate) ... or the built-in tracker (Node + ffmpeg only)
npx @mathrunet/rereel beats ./reels/ep01 import --from ./analysis/song.rhythm.json
npx @mathrunet/rereel beats ./reels/ep01 detect --bpm-hint 124

# Verify against the audio and gate beat motion (confidence 0 when the beats cannot be trusted)
npx @mathrunet/rereel beats ./reels/ep01 check --fix --spec-bpm 124

# Move cut and caption boundaries onto the nearest beat (frame-rounded, at most 0.15 s)
npx @mathrunet/rereel patch ./reels/ep01 snap-to-beat --target cuts,captions --grid beat --dry-run
```

```tsx
import { beatMotionEnabled, beatStateAt, buildBeatGrid } from "@mathrunet/rereel/beat";

const grid = buildBeatGrid(props.beats);
const { env } = beatMotionEnabled(grid) ? beatStateAt(frame / fps, grid, { fps }) : { env: 0 };
// scale(1 + 0.04 * env), brightness(1 + 0.3 * env), ...
```

The built-in tracker reached an F-measure of 0.78–0.98 (±70 ms) on full songs; pass `--bpm-hint` for ballads (double/half tempo is the usual error) and import beats from an analyzer before snapping to downbeats. See [Beat sync](https://rereel.dev/guides/beat-sync/).

## Non-Destructive Silence & Retake Cutting

```bash
npx @mathrunet/rereel cut-retakes \
  --input ./raw/narration_take1.wav \
  --asr-json ./raw/asr.json \
  --script ./script.md \
  --target-sec 45 \
  --out ./reels/ep01/cuts.json
```

The original WAV/MP4 is never modified. Each kept utterance is emitted as a segment (`srcStartSec`, `durationSec`, `timelineStartSec`, `fadeInSec`, `fadeOutSec`) ready for `mix_plan.json`.

## Pluggable Storage (`rereel.storage.json`)

Configure `rereel.storage.json` in your project root (or pass `--storage-config <path>`):

```json
{
  "defaultProvider": "r2",
  "providers": {
    "r2": {
      "type": "s3",
      "bucket": "my-video-assets",
      "endpoint": "https://<account-id>.r2.cloudflarestorage.com",
      "region": "auto",
      "prefix": "rereel",
      "accessKeyEnv": "R2_ACCESS_KEY_ID",
      "secretKeyEnv": "R2_SECRET_ACCESS_KEY"
    },
    "custom": {
      "type": "command",
      "storeCommand": "my-asset-cli add {path} --kind {kind} --json",
      "resolveCommand": "my-asset-cli get {uri} --json"
    }
  }
}
```

## Recommended `.gitignore`

```gitignore
**/media/
**/build/
```

Commit `rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`, `timing.json`, `captions.srt`, `chapters.json`, and `diagrams/*.svg`.

## Community Note

`@mathrunet/rereel` is an independent community-built tool designed to work with [Remotion](https://www.remotion.dev/) and is not officially affiliated with or endorsed by Remotion AG.

## Sponsors

If this project helps you or your team, please consider supporting its ongoing development and maintenance on [GitHub Sponsors](https://github.com/sponsors/mathrunet).

<p>
  <a href="https://github.com/sponsors/mathrunet">
    <img src="https://img.shields.io/badge/Sponsor%20on%20GitHub-%E2%9D%A4-ff69b4?style=for-the-badge&logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" />
  </a>
</p>

Corporate sponsors (Silver / Gold) receive logo placement across `whisker_masamune`, `workers_masamune`, `rereel`, and [my GitHub profile](https://github.com/mathrunet), priority issue triage, and optional monthly technical advisory.

## License

[MIT](LICENSE) © mathru

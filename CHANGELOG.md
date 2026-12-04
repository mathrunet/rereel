# Changelog

## 0.2.0 (2026-12-05)

Adds single-frame previews and beat sync.

### Features

- Add beat sync. `rereel beats <dir> import|detect|check|show` stores the BGM's beats in `props.json` (`props.beats`, video-timeline seconds). `import` reads samurai.rhythm, Samurai lyrics structures, generic `{beats:[...]}` JSON, and madmom-style text; `detect` is a built-in Node + ffmpeg tracker (spectral flux, autocorrelation tempo, dynamic-programming beats, low-band downbeats); `check --fix` verifies the track against the audio and gates beat motion.
- Add `rereel patch <dir> snap-to-beat` to move cut, overlay, caption, and SFX boundaries onto the nearest beat, half beat, or downbeat (frame-rounded, `--max-shift-sec`, `--dry-run`).
- Add the `@mathrunet/rereel/beat` entry point: a dependency-free runtime (`buildBeatGrid`, `beatStateAt`, `beatMotionEnabled`, `snapToBeat`) for beat-synced effects in Remotion templates.
- `rereel.json` accepts `beatsPropsKey` to store the beat track under another props key.
- Add `rereel still` to render single frames as PNG (`--frame`, `--sec`, `--scene`, `--scale`, `--out`). The Remotion bundle is cached until the template or locked media change, and stills are cached by slice hash, so agents can edit `props.json` and re-check a frame in seconds.

### Docs

- The agent skill now previews changed frames with `still` before every `build`.
- Add a beat sync guide, `beats` / `snap-to-beat` CLI references, and a beat sync recipe in the agent skill.

## 0.1.1 (2026-12-04)

First release published from GitHub Actions with npm Trusted Publishing and provenance.

### Docs

- Add GitHub Sponsors links to the README and the documentation site.

## 0.1.0 (2026-12-04)

First public release of `@mathrunet/rereel`.

### Features

- Lockfile-based asset management (`freeze`, `hydrate`, `validate`) with `local-cache`, S3/R2/GCS, `http`, and `command` storage providers.
- `freeze --spec` reads a prepared `rereel.json` (composite parts, custom file names), and `freeze --known-uris` locks files that already exist in storage without re-uploading them.
- Slice-hashed incremental Remotion chunk renderer (`build`) with slice presets (`auto`, `kogatana`, `scenes`, `lyrics`, `custom`) and composite multi-chapter merge support.
- Glitch-free FFmpeg multi-track audio compiler with non-destructive narration segments, speech-interval BGM ducking, SFX peak normalization, and 2-pass EBU R128 `loudnorm`.
- Non-destructive silence & retake cut analyzer (`cut-retakes`).
- AI-friendly inspection & patch commands (`inspect`, `patch ripple-shift`, `patch trim-segment`, `patch swap-asset`).
- AI agent skill (`skills/rereel/SKILL.md` with a CLI cheat sheet in `skills/rereel/references/cli.md`), installable as a Claude Code plugin (`/plugin install rereel --marketplace mathrunet/rereel`) or with `npx skills add mathrunet/rereel`.

### Fixes

- Re-running `freeze` preserves existing spec fields, custom file names, and lock entries of media that has not been hydrated.
- Boolean flags such as `--offline` can be placed before or after positional arguments.
- `swap-asset` stores the new file, adds its lock entry, and updates every reference.
- AWS S3 signing defaults to `us-east-1` while R2 keeps `auto`.
- Cached video chunks are verified by digest and frame count before reuse.
- Pinned template archives are verified by SHA-256, and hydrated media no longer overrides pinned templates. Template asset references are kept after hydration.
- Kogatana template archives and mixed-resolution video composites are rebuilt correctly.
- Audio loudness is measured in the mix format, audio timeouts scale with video length, and video frames are preserved when the audio mix is shorter than the video.
- FFmpeg 7.1+ (including 9.x, where `-filter_complex_script` was removed) is supported via `-/filter_complex`, with automatic fallback for older builds.
- Command failure errors include the last stderr line.

---
name: rereel
description: Edit, rebuild, and version Remotion videos as Git-friendly code with `@mathrunet/rereel`. Use whenever a task touches a rereel bundle (`rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`), asks to change a caption, cut, timing, asset, or narration in a Remotion video, to cut silence or retakes from a recording, to freeze a Remotion working directory for Git, to preview a single frame as a PNG while editing, to sync cuts, captions, or effects to the beat of the music (音ハメ), or to render an MP4 without re-rendering the whole video.
---

# rereel: Video-as-Code for Remotion

rereel keeps a video as small JSON files plus a lockfile in Git and rebuilds only the chunks an edit touches. Treat a reel directory like source code: inspect it, make the smallest JSON change, validate, look at the changed frames as images, build, and report the JSON result.

## Running the CLI

- Prefer the project-local binary: `npx rereel <command>` (after `npm install -D @mathrunet/rereel`).
- Without a local install: `npx -y @mathrunet/rereel <command>`.
- Requirements: Node.js >= 22, `ffmpeg` and `ffprobe` in `PATH`. `build` and `still` also need a Remotion template that has `remotion` installed. `validate`, `inspect`, and `patch` need neither FFmpeg nor Remotion.
- Every command prints **exactly one JSON line to stdout**. Parse it; do not scrape human text. `--help` prints to stderr.

## What a reel directory contains

| Commit to Git | Never commit (gitignore) |
| --- | --- |
| `rereel.json` (spec: template, video size, fps, chunk size, slice preset, audio mode) | `media/` (restored from the lockfile on demand) |
| `rereel.lock.json` (SHA-256 + storage URI of every media file) | `build/` (staged template, chunk cache, stems, final MP4) |
| `props.json`, `mix_plan.json`, `timing.json`, `captions.srt`, `chapters.json`, `diagrams/*.svg` | raw recordings, rendered MP4/WAV/PNG files |

## The edit loop (default for every change)

1. **Inspect** instead of reading large JSON files:
   `npx rereel inspect <reel_dir> [--scene <id>]`
2. **Edit the smallest thing.** Change one value in `props.json` or `mix_plan.json`. Keep timed items' `start_sec`/`end_sec` intact unless the timing itself must change.
3. **Validate** and continue only on `"valid": true`:
   `npx rereel validate <reel_dir>`
4. **Preview the changed frames** before building. Render the frames the edit touches as PNGs and open each image:
   `npx rereel still <reel_dir> --frame <n>[,<n>...]` (or `--sec <s>` / `--scene <id>`)
   - Pick the first, middle, and last frame of the edited item, plus the frames just across its neighbouring boundaries.
   - Open every `frames[].path` and check the actual pixels: text clipping, overflow, overlap, safe areas, wrong asset, timing.
   - If something is off, go back to step 2 and preview again. Repeat until the frames look right. Each retry only re-renders the frames whose slice changed.
   - `"reused": true` on a frame you just edited means the edit did not reach that frame. Recheck the item's timing or the frame number.
5. **Build**:
   `npx rereel build <reel_dir> [--out <mp4>]`
6. **Check and report** `chunksRendered` / `chunksReused` / `chunksTotal`, `outPath`, and `sha256` from the build JSON. A local edit should re-render only a few chunks. If every chunk re-rendered, the edit changed a global key (for example a top-level `captions` array, `theme`, or `duration_sec`). Say so to the user instead of hiding it.

## Recipes

### Change a caption, text, or overlay
Edit the item in `props.json`, validate, preview it with `still`, then build. Only chunks whose window (padded by 30 frames) overlaps the item re-render.

### Check visuals while editing
```bash
npx rereel still <reel_dir> --frame 0,45,90      # absolute composition frames
npx rereel still <reel_dir> --sec 12.5           # converted with round(sec * fps)
npx rereel still <reel_dir> --scene s03          # middle frame of a scene (also `hook` / `cta`)
npx rereel still <reel_dir> --frame 0 --scale 0.5 --out review/hook.png
```
- The first call bundles the Remotion template. Later calls reuse that bundle until the template source or a locked media file changes, so editing `props.json` only costs the still render itself.
- Stills are cached in `build/stills/` by slice hash, so frames you did not touch come back as `"reused": true` almost instantly. `--force` ignores the cache.
- Use stills for layout and content checks. They cannot show motion, transitions, or audio, so watch the built MP4 for those.

### Remove or insert time (a pause, a cut)
Never shift timestamps by hand across files. Use:
```bash
npx rereel patch <reel_dir> ripple-shift --at-sec 12.0 --delta-sec -0.5
```
It shifts `props.json`, `mix_plan.json`, `timing.json`, and `captions.srt` together. A negative delta does not delete items. Remove or trim items that start inside `[at, at + |delta|)` first. `chapters.json` is not updated.

### Trim or move one narration segment
```bash
npx rereel patch <reel_dir> trim-segment --id seg_004 --src-start-sec 18.42 --duration-sec 3.1
```
Only `mix_plan.json` changes. Follow it with `ripple-shift` if later content should move.

### Replace an asset (image, clip, BGM)
```bash
npx rereel patch <reel_dir> swap-asset --old media/bg_1a2b3c4d.png --new ./new/bg.png
```
The new file is hashed, stored, and locked. References are rewritten. Do not overwrite files inside `media/`.

### Cut silence and retakes from a recording (non-destructive)
```bash
npx rereel cut-retakes --input raw/take1.wav --asr-json raw/take1.json --script script.md --out cuts.json
```
Map each segment to `mix_plan.json` `narration[]`: `id` → `id`, `timelineStartSec` → `start_sec`, `srcStartSec` → `src_start_sec`, `durationSec` → `duration_sec` (plus `fadeInSec`/`fadeOutSec`). Show the user the `dropped` list before applying it. The source file is never modified.

### Sync cuts and effects to the music (beat sync)
```bash
npx rereel beats <reel_dir> import --from analysis/song.rhythm.json   # preferred: beats from an analyzer
npx rereel beats <reel_dir> detect --bpm-hint 124                    # otherwise: built-in tracker (ffmpeg)
npx rereel beats <reel_dir> check --fix --spec-bpm 124               # gate: confidence 0 when untrustworthy
npx rereel patch <reel_dir> snap-to-beat --target cuts,captions --grid beat --max-shift-sec 0.15 --dry-run
```
- Beats live in `props.beats` in video-timeline seconds. The BGM and its offset come from the first `mix_plan.json` `bgm[]` cue (`--audio` / `--offset-sec` override). Never hand-edit the beat list.
- Read `warnings`: on `tempo_ambiguous`, ask the user for the felt tempo (or use the music spec) and re-run `detect --bpm-hint`. On `downbeats_uncertain`, do not snap with `--grid bar` until beats are imported from an analyzer.
- Show the `--dry-run` moves to the user, apply, then `still` the frames on both sides of a few moved boundaries before `build`. Items reported in `skipped` (`would_collapse`) stay unchanged.
- `snap-to-beat` refuses gated-off tracks (`check --fix` failed). Report the gate `reasons` instead of forcing it.
- In templates, use `@mathrunet/rereel/beat` (`buildBeatGrid(props.beats)`, `beatStateAt(frame / fps, grid, { fps })`, `beatMotionEnabled(grid)`). Inside a `<Sequence>`, add the sequence offset back to the frame.
- Changing `props.beats` re-renders every chunk (it is a global key). Say so when reporting the build.

### Put an existing Remotion project under Git (freeze)
```bash
npx rereel freeze reels/ep01 --props work/props.json --mix-plan work/mix_plan.json \
  --template-source local --template-path ../../remotion-template --composition Main --aspect 9:16 --fps 30
```
- Re-running `freeze` on an existing bundle keeps the spec, custom file names, and lock entries of media that is not hydrated.
- `--spec <rereel.json>` supplies a prepared spec (composite parts, custom file names). `--known-uris <paths.json>` maps local files to URIs that already exist in storage so they are locked without re-uploading.
- After freezing, add `**/media/` and `**/build/` to `.gitignore`.

### Restore media after cloning
`npx rereel hydrate <reel_dir>` downloads and SHA-verifies every locked file. `build` does this automatically. Use `--offline` in CI to fail instead of downloading.

## Errors and exit codes

Failures print `{"status":"error","code":N,"error":"..."}` and exit with the same code.

| Code | Meaning | What to do |
| --- | --- | --- |
| `0` | success | continue |
| `1` | invalid bundle, SHA mismatch, missing asset, frame-count mismatch | read `errors` / `error`, fix the JSON or re-freeze; do not edit the lockfile by hand |
| `2` | usage error, missing file, invalid JSON, unknown provider | fix the command or the file |
| `3` | missing dependency (`ffmpeg`, `ffprobe`, `remotion`, builtin template) | ask the user to install it |
| `4` | an external command failed (`stderr` and `exitCode` included) | read `stderr`, fix the cause, retry once |

`validate` reports problems in `errors[]` with codes such as `UNLOCKED_ASSET` (run `freeze` or `swap-asset` to lock the file) and `ABSOLUTE_PATH` (use a lock key or a path relative to the reel).

## Rules

- Do not commit media binaries, `build/`, or rendered MP4s.
- Do not regenerate a whole video for a local change. Edit the JSON and rebuild.
- Do not build or report a visual change you have not looked at. Preview the affected frames with `still` first.
- Do not splice, re-encode, or overwrite source recordings. Cutting is always expressed as segments.
- Do not hand-edit `rereel.lock.json`. Use `freeze`, `swap-asset`, or `hydrate`.
- Run `validate` before every commit and report `valid` together with the build JSON.

Full flag reference: [references/cli.md](references/cli.md). Documentation: https://rereel.dev

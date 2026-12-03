---
name: rereel
description: Manage Remotion videos as Git-friendly code using `@mathrunet/rereel` — freeze assets into `rereel.lock.json`, cut silence/retakes non-destructively, edit single cuts/captions in `props.json` or `mix_plan.json`, ripple-shift timelines, and rebuild only modified chunks into MP4.
---

# rereel — Video-as-Code Workflow for AI Agents

Use `rereel` (`npx @mathrunet/rereel`) whenever creating, editing, or rebuilding Remotion videos stored in Git.

## Core Principles

1. **Never commit raw media binaries or rendered MP4s to Git.**
   - Commit only `rereel.json`, `rereel.lock.json`, `props.json`, `mix_plan.json`, `timing.json`, `captions.srt`, `chapters.json`, and `diagrams/*.svg`.
   - Keep `media/` and `build/` in `.gitignore`.
2. **Edit surgically instead of regenerating from scratch.**
   - Inspect first: `rereel inspect <reel_dir>`
   - For localized tweaks (text, motion/zoom, single overlay, audio gain, segment trim): edit `props.json` or `mix_plan.json` directly, then run `rereel build <reel_dir>` — only the affected chunk re-renders.
   - For timeline shifts (deleting/inserting a cut or pause): run `rereel patch <reel_dir> ripple-shift --at-sec <sec> --delta-sec <sec>` so `props.json`, `mix_plan.json`, `timing.json`, and `captions.srt` stay frame-synchronized.
3. **Cut silences & retakes non-destructively.**
   - Run `rereel cut-retakes --input <raw.wav|mp4> [--asr-json <asr.json>] [--script <script.md>]` to generate non-destructive `{srcStartSec, durationSec, timelineStartSec, fadeInSec, fadeOutSec}` segments. Never overwrite or destructively splice the source media.
4. **Always validate before committing.**
   - Run `rereel validate <reel_dir>` and ensure `valid: true` with zero unlocked assets or absolute paths.

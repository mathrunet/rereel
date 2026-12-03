---
title: Changelog
description: Release history of @mathrunet/rereel.
---

This page mirrors [`CHANGELOG.md`](https://github.com/mathrunet/rereel/blob/main/CHANGELOG.md) in the repository.

## 0.1.0

- Initial release of `@mathrunet/rereel`.
- Lockfile-based asset management (`freeze`, `hydrate`, `validate`) with `local-cache`, S3/R2/GCS, `http`, and `command` storage providers.
- Slice-hashed incremental Remotion chunk renderer (`build`) with composite multi-chapter merge support.
- Glitch-free FFmpeg multi-track audio compiler with non-destructive narration segments, speech-interval BGM ducking, SFX peak normalization, and 2-pass EBU R128 `loudnorm`.
- Non-destructive silence & retake cut analyzer (`cut-retakes`).
- AI-friendly inspection & ripple patch commands (`inspect`, `patch`).
- Bundled English AI agent skill (`skills/rereel/SKILL.md`).
- Fix: support FFmpeg 7.1+ (including 9.x, where `-filter_complex_script` was removed) by passing filter graphs via `-/filter_complex`, with automatic fallback for older builds.
- Command failure errors now include the last stderr line.

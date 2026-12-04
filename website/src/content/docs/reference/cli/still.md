---
title: rereel still
description: Render single frames of a reel as PNG images for fast visual checks while editing.
sidebar:
  order: 5
---

Renders one or more composition frames as PNG files with `remotion still`. It is built for the edit loop of an AI agent: change `props.json`, render the frames you touched, look at the images, and repeat until they are right, then run [`build`](/reference/cli/build/).

## Synopsis

```bash
rereel still <reel_dir> (--frame <n>[,<n>...] | --sec <s>[,<s>...] | --scene <id>)
             [--out <png_or_dir>] [--scale <0-1>] [--template-dir <dir>] [--offline] [--force]
```

## What it does

1. Reads `rereel.json`, the lockfile, and `props.json`, and computes `totalFrames` the same way as `build`.
2. Resolves the requested frames. `--frame`, `--sec`, and `--scene` can be combined and each accepts comma-separated or repeated values.
   - `--sec` is converted with `round(sec * fps)`.
   - `--scene <id>` picks the middle frame of the scene reported by [`inspect`](/reference/cli/inspect/). `hook` and `cta` use `props.hook` / `props.cta`.
3. Stages the template and hydrates media like `build`.
4. **Bundle cache:** runs `remotion bundle` once into `build/still-bundle/<key>/`. The key covers the template source, entry, composition, and the SHA-256 of every locked file. Props are passed at render time, so editing `props.json` never triggers a re-bundle.
5. **Still cache:** each frame is keyed by the same slice hash as a chunk of one frame (plus `--scale`) and stored in `build/stills/manifest.json`. Unchanged frames return `"reused": true` without rendering.

## Options

| Flag | Type | Default | Description |
| --- | --- | --- | --- |
| `<reel_dir>` | path (positional) | — (required) | Bundle directory. `composite_merge` is not supported; run it on a chapter reel. |
| `--frame` | number list | — | Absolute composition frames. |
| `--sec` | number list | — | Timeline seconds. |
| `--scene` | string | — | Scene ID, `hook`, or `cta`. |
| `--out` | path | `build/stills/` | A `.png` path for a single frame, or a directory for several. The cached file stays in `build/stills/`. |
| `--scale` | number | `1` | Passed to `remotion still --scale`. Must be `> 0` and `<= 1`. |
| `--template-dir` | path | — | Same as `build`. |
| `--offline` | flag | `false` | Fail instead of downloading missing media. |
| `--force` | flag | `false` | Ignore the still cache. |

## Output

```json
{
  "status": "rendered",
  "reelDir": "/abs/path/examples/minimal-short",
  "fps": 30,
  "totalFrames": 300,
  "bundleReused": true,
  "frames": [
    { "frame": 0, "sec": 0, "path": "/abs/path/examples/minimal-short/build/stills/f00000.png", "sha256": "…", "reused": false }
  ]
}
```

`bundleReused` is `false` only when this call had to run `remotion bundle`.

## Exit codes

| Code | When |
| --- | --- |
| `0` | Success. |
| `1` | Remotion did not write the PNG. |
| `2` | No frame requested, frame out of range, unknown scene, invalid `--scale`, `--out` is a `.png` with several frames, or `composite_merge`. |
| `3` / `4` | Remotion is missing or failed (see `stderr`). |

## Examples

```bash
rereel still ./reels/ep01 --frame 0,45,90
rereel still ./reels/ep01 --scene s03 --scale 0.5
rereel still ./reels/ep01 --sec 12.5 --out review/s03.png
```

On the included example, the first call takes about 10 seconds (bundling), a frame re-rendered after a `props.json` edit takes a few seconds, and unchanged frames return in well under a second.

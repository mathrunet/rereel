---
title: rereel patch
description: Deterministic bundle edits for agents — ripple-shift timestamps, trim a narration segment, swap an asset reference, or snap boundaries to the beat.
sidebar:
  order: 8
---

`patch` applies small, deterministic edits to a bundle's JSON files so that an agent never has to hand-edit timestamps in several files at once. The JSON files are rewritten pretty-printed with 2-space indentation.

## Synopsis

```bash
rereel patch <reel_dir> ripple-shift --at-sec <sec> --delta-sec <sec>
rereel patch <reel_dir> trim-segment --id <seg_id> [--src-start-sec <sec>] [--duration-sec <sec>]
                                     [--start-sec <sec>] [--gain-db <db>]
rereel patch <reel_dir> swap-asset --old <ref> --new <ref_or_file> [--provider <name>]
rereel patch <reel_dir> snap-to-beat [--target cuts|overlays|captions|sfx|all[,...]] [--path <dot.path>]
                                     [--grid beat|half|bar] [--max-shift-sec 0.15] [--dry-run] [--force]
```

All operations read `<reel_dir>/rereel.json` first (exit `2` if missing) to find the file names (`propsFile`, `mixPlanFile`, `timingFile`, `captionsFile`, `lockFile`) and `video.fps` (default `30`).

---

## ripple-shift

Shifts every timestamp at or after `--at-sec` by `--delta-sec` across all timeline files. Use a negative delta after removing a pause or cut, and a positive delta to insert time.

### What it does

The following files are processed **if they exist**: `props.json`, `mix_plan.json`, `timing.json`, `captions.srt`. JSON files are walked recursively (objects and arrays), and in every object:

| Key | Shifted when | Rule |
| --- | --- | --- |
| `start_sec` | `>= at` | `+ delta`, clamped at 0, rounded to 4 decimals |
| `end_sec` | `> at` | same |
| `at_sec` | `>= at` | same |
| `fromFrame`, `atFrame`, `startFrame` | `>= round(at × fps)` | `+ round(delta × fps)`, clamped at 0 |
| `endFrame` | `> round(at × fps)` | same |

Additional per-file rules:

- **props.json:** top-level `duration_sec` += delta. Top-level `durationInFrames` += `round(delta × fps)` (minimum 1).
- **mix_plan.json:** top-level `duration_sec` += delta. Each `speech` pair `[a, b]` is shifted with the same `>=`/`>` rules.
- **timing.json:** top-level `duration_sec` += delta.
- **captions.srt:** cue start (`>= at`) and end (`> at`) are shifted, and cues are renumbered from 1.

Objects under keys named `anchor` or `end_anchor` are **not** descended into. `src_start_sec` and nested `duration_sec` values are never changed, so items that straddle `at` are stretched or shrunk through their `end_sec`.

:::caution
- A negative delta does not delete anything. Items that start inside `[at, at + |delta|)` move to before `at` (clamped at 0) and may overlap earlier items. Remove or trim them first.
- `chapters.json` is not updated.
:::

### Options

| Flag | Type | Default | Description |
| --- | --- | --- | --- |
| `--at-sec` | number | — (required) | Pivot time in seconds. |
| `--delta-sec` | number | — (required) | Seconds to add (negative to pull earlier). |

### Output

```json
{
  "status": "patched",
  "atSec": 12,
  "deltaSec": -0.5,
  "filesUpdated": ["props.json", "mix_plan.json", "timing.json", "captions.srt"]
}
```

`filesUpdated` lists only the files that existed and were rewritten.

### Example

```bash
# A 0.5 s pause at 12.0 s was removed from the narration
rereel patch ./reels/ep01 ripple-shift --at-sec 12.0 --delta-sec -0.5
```

---

## trim-segment

Updates one `mix_plan.json` `narration[]` entry, found by its `id`.

### What it does

1. Reads `mix_plan.json` (exit `2` if missing).
2. Finds the first narration segment with `id === --id`. Segments without an `id` cannot be targeted. If none matches, the command fails with exit `2` (`Narration segment not found: <id>`).
3. Applies only the flags that were passed:
   - `--src-start-sec` → `src_start_sec` (clamped ≥ 0, 4 decimals)
   - `--duration-sec` → `duration_sec` (minimum `0.01`)
   - `--start-sec` → `start_sec` (clamped ≥ 0, 4 decimals)
   - `--gain-db` → `gain_db` (as-is)
4. Writes `mix_plan.json`. No other file is touched, so follow with `ripple-shift` if the segment length change should move later content.

### Options

| Flag | Type | Default | Description |
| --- | --- | --- | --- |
| `--id` | string | — (required) | Narration segment `id`. |
| `--src-start-sec` | number | unchanged | New source offset. |
| `--duration-sec` | number | unchanged | New duration. |
| `--start-sec` | number | unchanged | New timeline start. |
| `--gain-db` | number | unchanged | New gain in dB. |

### Output

```json
{ "status": "patched", "segmentId": "seg_004" }
```

### Example

```bash
rereel patch ./reels/ep01 trim-segment --id seg_004 --src-start-sec 18.42 --duration-sec 3.1
```

---

## swap-asset

Replaces strings that exactly match `--old` in props and the mix plan, plus matching `parts[].mediaPath` references in composite reels.

If `--new` is already a lock key, the command reuses it directly. For a local file, it searches relative to the reel directory and then the working directory. It hashes and stores the file through the configured provider, adds the lock entry, and writes the new reference. The old lock entry stays available for undo; a subsequent [freeze](/reference/cli/freeze/) drops unused entries. A missing replacement or failed storage operation leaves the bundle JSON unchanged.

### Options

| Flag | Type | Default | Description |
| --- | --- | --- | --- |
| `--old` | string | — (required) | Exact reference to replace (e.g. `media/bg_1a2b3c4d.png`). |
| `--new` | string | — (required) | Existing lock key or local file path. |
| `--provider` | string | Configured default | Provider used to store a new file. |
| `--storage-config` | path | [Lookup rules](/reference/storage/#configuration-lookup) | Storage configuration file. |

### Output

```json
{ "status": "patched", "replacements": 3 }
```

`replacements` is the total number of replaced strings across props, the mix plan, and composite parts. `0` is not an error.

### Example

```bash
rereel patch ./reels/ep01 swap-asset --old media/bg_1a2b3c4d.png --new media/bg_v2_77ef0011.png
```

---

## snap-to-beat

Moves boundaries onto the nearest beat, half beat, or downbeat of the beat track in `props.json` (see [`beats`](/reference/cli/beats/) and the [beat sync guide](/guides/beat-sync/)).

### What it does

1. Builds a beat grid from `props.beats` (or `beatsPropsKey`). Refuses gated-off tracks (`confidence < 0.5`) unless `--force`.
2. For each target, snaps every boundary to the nearest target time, **rounded to a frame**, if it is within `--max-shift-sec`. Boundaries outside the measured beats, at time `0`, or at the end of the video never move.
3. Snapping is monotonic, so a boundary shared by adjacent cuts stays shared. An item whose length would become zero or negative is left as is and listed in `skipped` (`would_collapse`).
4. Writes all changed files atomically (nothing is written with `--dry-run`).

| Target | Where |
| --- | --- |
| `cuts` (default) | `props.json`: `cuts`, `edit.cuts`, `scenes` (or `scenes.scenes`), `images.shots`, `shots`, `clips`, `hook`, `cta` |
| `overlays` | `props.json`: `overlays`, `edit.overlays` |
| `captions` | `captions.srt` cue start and end |
| `sfx` | `mix_plan.json`: `sfx[].at_sec` |
| `--path <dot.path>` | Any other timed array in `props.json` (repeatable, comma-separated) |

Supported item layouts: `start_sec`/`end_sec`, `start_sec` + `duration_sec`, `startSec`/`endSec`, `startFrame`/`endFrame`, `fromFrame` + `durationInFrames`, `atFrame`, `at_sec`, and back-to-back arrays of `duration_sec`-only items. The duration fields are recomputed from the snapped boundaries.

### Options

| Flag | Default | Description |
| --- | --- | --- |
| `--target` | `cuts` | `cuts`, `overlays`, `captions`, `sfx`, or `all`. Repeatable or comma-separated. |
| `--path` | — | Extra dot paths to timed arrays in `props.json`. |
| `--grid` | `beat` | `beat`, `half` (beats and the points halfway between them), or `bar` (downbeats). |
| `--max-shift-sec` | `0.15` | Maximum move per boundary. |
| `--dry-run` | off | Report the moves without writing. |
| `--force` | off | Snap even when the beat track is gated off. |

### Output

```json
{"status":"patched","grid":"beat","maxShiftSec":0.15,
 "moved":[{"file":"props.json","path":"scenes[0]","field":"end_sec","from":4.1,"to":4.0333,"deltaSec":-0.0667}],
 "skipped":[],"filesUpdated":["props.json"]}
```

`status` is `patched`, `dry_run`, or `unchanged` (no boundary within reach).

---

## Exit codes

| Code | When |
| --- | --- |
| `0` | Patched. |
| `2` | Missing `<reel_dir>` or operation (`patch requires <reel_dir> <op>`); unknown operation (`Unknown patch op: <op>`); missing required flags; non-numeric values; missing `rereel.json` (or `mix_plan.json` for `trim-segment`); segment not found; invalid JSON; `snap-to-beat` without a beat track, with an unknown `--target` / `--grid`, or on a gated-off track without `--force`. |

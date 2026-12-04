---
title: rereel beats
description: Import, detect, inspect, and verify the beat track stored in props.json for beat-synced edits.
sidebar:
  order: 9
---

`beats` manages the beat track in `props.json` (`props.beats` unless `rereel.json` sets `beatsPropsKey`). The track drives [`patch snap-to-beat`](/reference/cli/patch/#snap-to-beat) and the `@mathrunet/rereel/beat` template runtime. See the [beat sync guide](/guides/beat-sync/).

## Synopsis

```bash
rereel beats <reel_dir> show
rereel beats <reel_dir> import --from <file> [--format auto|samurai-rhythm|mood|rereel|json|text]
             [--audio <ref>] [--offset-sec <sec>] [--dry-run]
rereel beats <reel_dir> detect [--audio <file>] [--offset-sec <sec>] [--bpm-hint <bpm>] [--min-bpm 60] [--max-bpm 200]
             [--beats-per-bar 4] [--tightness 1000] [--dry-run]
rereel beats <reel_dir> check [--audio <file>] [--spec-bpm <bpm>] [--from <sec>] [--to <sec>] [--fix [--fix-slips]] [--dry-run]
```

## Audio and timeline offset

All beat times in `props.json` are **video-timeline seconds**. The music they belong to is resolved in this order:

1. `--audio <ref>` (a bundle path or any file; files outside the bundle are recorded by SHA-256 only so `validate` stays portable).
2. The first `bgm[]` cue of `mix_plan.json`.
3. The mix plan derived from standard template props (`audio_path` + `clip` for lyrics templates, `audio.bgm_path`, `audio.tracks[]`).

The offset is `start_sec - src_start_sec` of that cue (override with `--offset-sec`), and beats outside the cue window `[start_sec, end_sec]` are dropped. A looped BGM cue only gets beats for its first pass (warning `bgm_loop`).

## show

Prints the stored track without the full beat lists (`beatCount`, `downbeatCount`, `firstBeats`). Exit `1` with `{"status":"missing"}` when there is no track.

## import

Reads beats from an analyzer and writes `props.beats`. `--format auto` recognizes:

| Input | Mapping |
| --- | --- |
| `samurai.rhythm` v1 (`format: "samurai.rhythm"`) | `beat_times[].time_ms`, `bars[].start_ms` → downbeats, `meter`, `tempo.global_bpm`, `confidence.overall` |
| Samurai lyrics structure / lyrics_pv props (`mood` or `structure.mood`) | `beats`, `downbeats` / `downbeat_offset_sec`, `time_signature`, `beat_confidence` |
| `rereel.beats` | copied as is (`--offset-sec` re-bases it) |
| `{ "beats": [...] }` / `{ "beat_times": [...] }` (+ `downbeats`, `bpm`/`tempo`, `beats_per_bar`, `confidence`, `unit: "ms"`) | generic JSON (librosa, essentia, custom scripts); items may be numbers or `{ time }` objects |
| JSON array of numbers | beat times |
| `.txt` / `.csv` / `.tsv` / `.lab` / `.beats` | one beat per line: `<time>[ <position>]`; position `1` marks a downbeat (madmom `DBNDownBeatTracker` output) |

## detect

Built-in beat tracker (Node + ffmpeg): spectral-flux onsets → autocorrelation tempo → dynamic-programming beat tracking → low-band downbeats.

| Flag | Default | Description |
| --- | --- | --- |
| `--bpm-hint <bpm>` | — | Expected tempo. Strongly recommended for ballads and half-time grooves (double/half tempo is the most common error). |
| `--min-bpm`, `--max-bpm` | `60`, `200` | Tempo search range. |
| `--beats-per-bar` | `4` | Bar length used for downbeats. |
| `--tightness` | `1000` | How strictly beats follow the estimated period. Lower (100–300) for live or rubato music. |

Warnings: `tempo_ambiguous` (a ×2/×½ candidate scored ≥ 0.6; re-run with `--bpm-hint`), `downbeats_uncertain` (low-band evidence is weak; import before snapping with `--grid bar`), `low_confidence`. The output also includes `detection` diagnostics (tempo candidates, on/off-beat onset ratio, downbeat contrast and bar-cycle breaks).

## check

Compares the stored beats with the audio.

- `analysis`: phase-slip runs (four or more beats whose half-beat point is ≥1.33× stronger than the beat over a two-bar window), `medianOnsetRatio`.
- `downbeatPhase`: mean low-band onset per bar position; `shifted` when another position is clearly stronger (contrast ≥ 1.3).
- Without `--fix`, `check` only reports; `phase_slips_suspected` and `downbeat_phase_shifted` are warnings (exit `0`).
- With `--fix`: moves downbeats when `shifted`, re-measures the BPM, and writes `gate`. The gate fails (`confidence: 0`, exit `1`) for `no_beats`, `bpm_mismatch` (needs `--spec-bpm`; ×1/×2/×½ within ±4%), or `low_confidence` (analyzer confidence < 0.5). When it passes, the original confidence is restored.
- `--fix-slips` additionally moves beats inside slip runs halfway to the next beat. The slip test only looks at full-mix onset strength and can disagree with stem-based analyzers on songs with off-beat bass or kicks, so check the flagged sections with [`still`](/reference/cli/still/) before keeping the result.

## Exit codes

| Code | When |
| --- | --- |
| `0` | Success (`check` without `--fix` always succeeds once the audio is readable). |
| `1` | `show` found no track; `check --fix` disabled beat motion. |
| `2` | Missing arguments, unknown op, unrecognized beat file, no beat track (for `check`), no BGM found. |
| `3` | `ffmpeg` not found. |
| `4` | `ffmpeg` could not decode the audio. |

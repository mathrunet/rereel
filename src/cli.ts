#!/usr/bin/env node
/**
 * CLI entrypoint for `@mathrunet/rereel` (`rereel`).
 * Always emits a single JSON line to stdout on success or error.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { freezeReel } from "./bundle/freeze.js";
import { hydrateReel } from "./bundle/hydrate.js";
import { validateReel } from "./bundle/validate.js";
import { cutRetakesAndSilence } from "./cut/retakeSilence.js";
import { inspectReel } from "./edit/inspect.js";
import { rippleShiftReel, swapBundleAsset, trimNarrationSegment } from "./edit/patcher.js";
import { type SnapTarget, snapToBeatReel } from "./edit/snapToBeat.js";
import { type BeatImportFormat, checkBeats, detectBeats, importBeats, readBeatTrack } from "./beat/beats.js";
import type { SnapGrid } from "./beat/runtime.js";
import { buildReel } from "./render/builder.js";
import { renderStill } from "./render/still.js";
import { StorageRegistry, loadStorageConfig } from "./storage/provider.js";
import type { RereelSpec, SlicePreset } from "./types.js";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE, RereelError, readJsonFile, writeJsonFile } from "./utils.js";

const BOOLEAN_FLAGS = new Set(["offline", "check-media", "no-keep-media", "force", "fix", "fix-slips", "dry-run"]);

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean | string[]> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const k = arg.slice(2, eq);
      const v = arg.slice(eq + 1);
      flags[k] = v;
      continue;
    }
    const k = arg.slice(2);
    if (BOOLEAN_FLAGS.has(k)) {
      flags[k] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      if (k in flags) {
        const cur = flags[k];
        flags[k] = Array.isArray(cur) ? [...cur, next] : [String(cur), next];
      } else {
        flags[k] = next;
      }
      i++;
    } else {
      flags[k] = true;
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean | string[]>, key: string): string | undefined {
  const v = flags[key];
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[v.length - 1];
  return undefined;
}

function numFlag(flags: Record<string, string | boolean | string[]>, key: string): number | undefined {
  const s = strFlag(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new RereelError(`Flag --${key} must be a number: ${s}`, EXIT_USAGE);
  return n;
}

function numListFlag(flags: Record<string, string | boolean | string[]>, key: string): number[] | undefined {
  const v = flags[key];
  const raw = typeof v === "string" ? [v] : Array.isArray(v) ? v : undefined;
  if (!raw) return undefined;
  return raw.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean).map((s) => {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new RereelError(`Flag --${key} must be a number list: ${s}`, EXIT_USAGE);
    return n;
  });
}

function listFlag(flags: Record<string, string | boolean | string[]>, key: string): string[] | undefined {
  const v = flags[key];
  const raw = typeof v === "string" ? [v] : Array.isArray(v) ? v : undefined;
  return raw?.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
}

function boolFlag(flags: Record<string, string | boolean | string[]>, key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

function printUsage(): void {
  const help = `rereel - Video-as-Code toolkit for Remotion & AI agents

Usage:
  rereel freeze <reel_dir> [--spec <rereel.json>] [--known-uris <paths.json>]
                [--props <props.json>] [--mix-plan <mix_plan.json>] [--template-dir <dir>]
                [--template-name <name>] [--template-source local|builtin|storage] [--template-uri <uri>]
                [--composition <id>] [--width <w>] [--height <h>] [--aspect 16:9|9:16|1:1] [--fps 30]
                [--chunk-frames 300] [--audio-mode mix_plan|remotion|none] [--provider <name>] [--storage-config <path>]
  rereel hydrate <reel_dir> [--template-dir <dir>] [--offline] [--storage-config <path>]
  rereel validate <reel_dir> [--check-media]
  rereel inspect <reel_dir> [--scene <id>]
  rereel build <reel_dir> [--out <mp4>] [--template-dir <dir>] [--offline] [--storage-config <path>]
  rereel still <reel_dir> (--frame <n>[,<n>...] | --sec <s>[,<s>...] | --scene <id>)
               [--out <png_or_dir>] [--scale <0-1>] [--template-dir <dir>] [--offline] [--force] [--storage-config <path>]
  rereel cut-retakes --input <audio_or_video> [--asr-json <path>] [--script <path>] [--out <json>]
                     [--silence-db -40] [--min-silence-sec 0.45] [--keep-gap-sec 0.14] [--target-sec <sec>]
  rereel patch <reel_dir> ripple-shift --at-sec <sec> --delta-sec <sec>
  rereel patch <reel_dir> trim-segment --id <seg_id> [--src-start-sec <sec>] [--duration-sec <sec>] [--start-sec <sec>] [--gain-db <db>]
  rereel patch <reel_dir> swap-asset --old <ref> --new <ref_or_file> [--provider <name>] [--storage-config <path>]
  rereel patch <reel_dir> snap-to-beat [--target cuts|overlays|captions|sfx|all[,...]] [--path <dot.path>]
               [--grid beat|half|bar] [--max-shift-sec 0.15] [--dry-run] [--force]
  rereel beats <reel_dir> show
  rereel beats <reel_dir> import --from <file> [--format auto|samurai-rhythm|mood|rereel|json|text]
               [--audio <ref>] [--offset-sec <sec>] [--dry-run]
  rereel beats <reel_dir> detect [--audio <file>] [--offset-sec <sec>] [--bpm-hint <bpm>] [--min-bpm 60] [--max-bpm 200]
               [--beats-per-bar 4] [--tightness 1000] [--dry-run]
  rereel beats <reel_dir> check [--audio <file>] [--spec-bpm <bpm>] [--from <sec>] [--to <sec>] [--fix [--fix-slips]] [--dry-run]
`;
  process.stderr.write(help);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printUsage();
    return EXIT_OK;
  }

  const command = argv[0];
  const { positional, flags } = parseArgs(argv.slice(1));
  const storageConfig = loadStorageConfig(strFlag(flags, "storage-config"));
  const storage = new StorageRegistry(storageConfig);

  if (command === "freeze") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("freeze requires <reel_dir>", EXIT_USAGE);
    const explicitSpecPath = strFlag(flags, "spec");
    const knownUrisPath = strFlag(flags, "known-uris");
    if (("spec" in flags && !explicitSpecPath) || ("known-uris" in flags && !knownUrisPath)) {
      throw new RereelError("Flags --spec and --known-uris require paths to JSON files", EXIT_USAGE);
    }
    const existingSpecPath = explicitSpecPath ?? join(resolve(reelDir), "rereel.json");
    const existingSpec = explicitSpecPath || existsSync(existingSpecPath)
      ? readJsonFile<RereelSpec>(existingSpecPath)
      : undefined;
    if (existingSpec !== undefined && (!existingSpec || typeof existingSpec !== "object" || Array.isArray(existingSpec))) {
      throw new RereelError("Expected a JSON object for the rereel spec", EXIT_USAGE);
    }
    const knownUris = knownUrisPath ? readJsonFile<Record<string, string>>(knownUrisPath) : undefined;
    if (knownUris !== undefined && (!knownUris || typeof knownUris !== "object" || Array.isArray(knownUris)
      || Object.values(knownUris).some((uri) => typeof uri !== "string" || !/^[a-z][a-z0-9+.-]*:\/\/.+/i.test(uri)))) {
      throw new RereelError("Expected a JSON object mapping local paths to existing storage URIs", EXIT_USAGE);
    }
    const aspect = strFlag(flags, "aspect") ?? existingSpec?.video?.aspect ?? "16:9";
    const defaultSize = aspect === "9:16" ? { w: 1080, h: 1920 } : aspect === "1:1" ? { w: 1080, h: 1080 } : { w: 1920, h: 1080 };
    const templateSource = (strFlag(flags, "template-source") ?? existingSpec?.template?.source ?? "builtin") as "local" | "storage" | "builtin";
    const spec: RereelSpec = {
      ...existingSpec,
      schemaVersion: 1,
      kind: (strFlag(flags, "kind") ?? existingSpec?.kind ?? "remotion_single") as RereelSpec["kind"],
      template: {
        ...existingSpec?.template,
        source: templateSource,
        name: strFlag(flags, "template-name") ?? existingSpec?.template?.name ?? "basic",
        path: strFlag(flags, "template-path") ?? existingSpec?.template?.path,
        uri: strFlag(flags, "template-uri") ?? existingSpec?.template?.uri,
        provider: strFlag(flags, "template-provider") ?? existingSpec?.template?.provider,
        entry: strFlag(flags, "entry") ?? existingSpec?.template?.entry,
        composition: strFlag(flags, "composition") ?? existingSpec?.template?.composition ?? "Main",
      },
      video: {
        ...existingSpec?.video,
        width: numFlag(flags, "width") ?? existingSpec?.video?.width ?? defaultSize.w,
        height: numFlag(flags, "height") ?? existingSpec?.video?.height ?? defaultSize.h,
        aspect,
        fps: numFlag(flags, "fps") ?? existingSpec?.video?.fps ?? 30,
        chunkFrames: numFlag(flags, "chunk-frames") ?? existingSpec?.video?.chunkFrames ?? 300,
      },
      slicePreset: (strFlag(flags, "slice-preset") ?? existingSpec?.slicePreset ?? "auto") as SlicePreset,
      audioMode: (strFlag(flags, "audio-mode") ?? existingSpec?.audioMode ?? "mix_plan") as RereelSpec["audioMode"],
    };
    if (existingSpec && !existingSpec.template && !["template-source", "template-name", "template-path", "template-uri",
      "template-provider", "entry", "composition"].some((name) => strFlag(flags, name) !== undefined)) {
      delete spec.template;
    }

    const res = await freezeReel({
      reelDir,
      spec,
      propsPath: strFlag(flags, "props"),
      mixPlanPath: strFlag(flags, "mix-plan"),
      templateDir: strFlag(flags, "template-dir"),
      timingPath: strFlag(flags, "timing"),
      captionsPath: strFlag(flags, "captions"),
      chaptersPath: strFlag(flags, "chapters"),
      knownUris,
      providerName: strFlag(flags, "provider"),
      tags: strFlag(flags, "tags"),
      keepLocalMedia: !boolFlag(flags, "no-keep-media"),
      storage,
    });
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "hydrate") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("hydrate requires <reel_dir>", EXIT_USAGE);
    const res = await hydrateReel({
      reelDir,
      templateDir: strFlag(flags, "template-dir"),
      offline: boolFlag(flags, "offline"),
      storage,
    });
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "validate") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("validate requires <reel_dir>", EXIT_USAGE);
    const res = validateReel(reelDir, { checkMediaOnDisk: boolFlag(flags, "check-media") });
    process.stdout.write(JSON.stringify(res) + "\n");
    return res.valid ? EXIT_OK : EXIT_FAIL;
  }

  if (command === "inspect") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("inspect requires <reel_dir>", EXIT_USAGE);
    const res = inspectReel(reelDir, strFlag(flags, "scene"));
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "build") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("build requires <reel_dir>", EXIT_USAGE);
    const res = await buildReel({
      reelDir,
      storage,
      outPath: strFlag(flags, "out"),
      templateDir: strFlag(flags, "template-dir"),
      offline: boolFlag(flags, "offline"),
    });
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "still") {
    const reelDir = positional[0];
    if (!reelDir) throw new RereelError("still requires <reel_dir>", EXIT_USAGE);
    const res = await renderStill({
      reelDir,
      storage,
      frames: numListFlag(flags, "frame"),
      secs: numListFlag(flags, "sec"),
      scene: strFlag(flags, "scene"),
      outPath: strFlag(flags, "out"),
      scale: numFlag(flags, "scale"),
      templateDir: strFlag(flags, "template-dir"),
      offline: boolFlag(flags, "offline"),
      force: boolFlag(flags, "force"),
    });
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "cut-retakes") {
    const inputPath = strFlag(flags, "input") ?? positional[0];
    if (!inputPath) throw new RereelError("cut-retakes requires --input <path>", EXIT_USAGE);
    const res = cutRetakesAndSilence({
      inputPath,
      asrJsonPath: strFlag(flags, "asr-json"),
      scriptPath: strFlag(flags, "script"),
      silenceDb: numFlag(flags, "silence-db"),
      minSilenceSec: numFlag(flags, "min-silence-sec"),
      keepGapSec: numFlag(flags, "keep-gap-sec"),
      padEdgeSec: numFlag(flags, "pad-edge-sec"),
      fadeSec: numFlag(flags, "fade-sec"),
      targetDurationSec: numFlag(flags, "target-sec"),
    });
    const out = strFlag(flags, "out");
    if (out) {
      writeJsonFile(out, res);
    }
    process.stdout.write(JSON.stringify(res) + "\n");
    return EXIT_OK;
  }

  if (command === "beats") {
    const [reelDir, op] = positional;
    if (!reelDir || !op) throw new RereelError("beats requires <reel_dir> <show|import|detect|check>", EXIT_USAGE);
    if (op === "show") {
      const track = readBeatTrack(reelDir);
      process.stdout.write(JSON.stringify(track
        ? { status: "ok", ...track, beats: undefined, downbeats: undefined, beatCount: track.beats?.length ?? 0,
          downbeatCount: track.downbeats?.length ?? 0, firstBeats: track.beats?.slice(0, 8) ?? [] }
        : { status: "missing" }) + "\n");
      return track ? EXIT_OK : EXIT_FAIL;
    }
    if (op === "import") {
      const from = strFlag(flags, "from");
      if (!from) throw new RereelError("beats import requires --from <file>", EXIT_USAGE);
      const res = importBeats({
        reelDir,
        from,
        format: strFlag(flags, "format") as BeatImportFormat | undefined,
        audio: strFlag(flags, "audio"),
        offsetSec: numFlag(flags, "offset-sec"),
        dryRun: boolFlag(flags, "dry-run"),
      });
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    if (op === "detect") {
      const res = detectBeats({
        reelDir,
        audio: strFlag(flags, "audio"),
        offsetSec: numFlag(flags, "offset-sec"),
        bpmHint: numFlag(flags, "bpm-hint"),
        minBpm: numFlag(flags, "min-bpm"),
        maxBpm: numFlag(flags, "max-bpm"),
        beatsPerBar: numFlag(flags, "beats-per-bar"),
        tightness: numFlag(flags, "tightness"),
        dryRun: boolFlag(flags, "dry-run"),
      });
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    if (op === "check") {
      const fix = boolFlag(flags, "fix");
      const res = checkBeats({
        reelDir,
        audio: strFlag(flags, "audio"),
        specBpm: numFlag(flags, "spec-bpm"),
        from: numFlag(flags, "from"),
        to: numFlag(flags, "to"),
        fix,
        fixSlips: boolFlag(flags, "fix-slips"),
        dryRun: boolFlag(flags, "dry-run"),
      });
      process.stdout.write(JSON.stringify(res) + "\n");
      // Without --fix the check only reports (phase slips are a warning). With --fix, fail when the gate disabled beat motion.
      return fix && !res.gate?.enabled ? EXIT_FAIL : EXIT_OK;
    }
    throw new RereelError(`Unknown beats op: ${op}`, EXIT_USAGE);
  }

  if (command === "patch") {
    const [reelDir, op] = positional;
    if (!reelDir || !op) throw new RereelError("patch requires <reel_dir> <op>", EXIT_USAGE);
    if (op === "ripple-shift") {
      const atSec = numFlag(flags, "at-sec");
      const deltaSec = numFlag(flags, "delta-sec");
      if (atSec === undefined || deltaSec === undefined) {
        throw new RereelError("ripple-shift requires --at-sec and --delta-sec", EXIT_USAGE);
      }
      const res = rippleShiftReel({ reelDir, atSec, deltaSec });
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    if (op === "trim-segment") {
      const id = strFlag(flags, "id");
      if (!id) throw new RereelError("trim-segment requires --id", EXIT_USAGE);
      const res = trimNarrationSegment(reelDir, id, {
        srcStartSec: numFlag(flags, "src-start-sec"),
        durationSec: numFlag(flags, "duration-sec"),
        startSec: numFlag(flags, "start-sec"),
        gainDb: numFlag(flags, "gain-db"),
      });
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    if (op === "swap-asset") {
      const oldRef = strFlag(flags, "old");
      const newRef = strFlag(flags, "new");
      if (!oldRef || !newRef) throw new RereelError("swap-asset requires --old and --new", EXIT_USAGE);
      const res = await swapBundleAsset(reelDir, oldRef, newRef, storage, strFlag(flags, "provider"));
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    if (op === "snap-to-beat") {
      const grid = strFlag(flags, "grid") as SnapGrid | undefined;
      if (grid && !["beat", "half", "bar"].includes(grid)) throw new RereelError("--grid must be beat, half, or bar", EXIT_USAGE);
      const res = snapToBeatReel({
        reelDir,
        targets: listFlag(flags, "target") as Array<SnapTarget | "all"> | undefined,
        paths: listFlag(flags, "path"),
        grid,
        maxShiftSec: numFlag(flags, "max-shift-sec"),
        dryRun: boolFlag(flags, "dry-run"),
        force: boolFlag(flags, "force"),
      });
      process.stdout.write(JSON.stringify(res) + "\n");
      return EXIT_OK;
    }
    throw new RereelError(`Unknown patch op: ${op}`, EXIT_USAGE);
  }

  throw new RereelError(`Unknown command: ${command}`, EXIT_USAGE);
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof RereelError) {
      process.stdout.write(JSON.stringify({ status: "error", code: err.code, error: err.message, ...(err.details ?? {}) }) + "\n");
      process.exit(err.code);
    }
    process.stdout.write(JSON.stringify({ status: "error", code: 1, error: String(err) }) + "\n");
    process.exit(1);
  });

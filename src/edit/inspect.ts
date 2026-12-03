/**
 * Compact, AI-friendly timeline inspector for rereel bundles.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MixPlan, RereelLock, RereelSpec } from "../types.js";
import { readJsonFile } from "../utils.js";

export interface InspectResult {
  reelDir: string;
  kind: RereelSpec["kind"];
  video: RereelSpec["video"];
  audioMode: RereelSpec["audioMode"];
  lockedAssets: number;
  scenes: Array<{ id: string; startSec?: number; endSec?: number; durationSec?: number; text?: string }>;
  cutsCount: number;
  narrationSegments: number;
  bgmCues: number;
  sfxCues: number;
}

export function inspectReel(reelDirInput: string, sceneFilter?: string): InspectResult {
  const reelDir = resolve(reelDirInput);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const lockPath = join(reelDir, spec.lockFile ?? "rereel.lock.json");
  const lock: RereelLock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1, items: {} };

  const propsPath = join(reelDir, spec.propsFile ?? "props.json");
  const props = existsSync(propsPath) ? readJsonFile<Record<string, unknown>>(propsPath) : {};
  const mixPath = join(reelDir, spec.mixPlanFile ?? "mix_plan.json");
  const mix = existsSync(mixPath) ? readJsonFile<MixPlan>(mixPath) : {};

  const rawScenes = Array.isArray(props.scenes)
    ? (props.scenes as Array<Record<string, unknown>>)
    : props.scenes && typeof props.scenes === "object" && Array.isArray((props.scenes as Record<string, unknown>).scenes)
      ? ((props.scenes as Record<string, unknown>).scenes as Array<Record<string, unknown>>)
      : [];

  const scenes = rawScenes
    .map((s, idx) => ({
      id: String(s.id ?? `scene_${idx + 1}`),
      startSec: typeof s.start_sec === "number" ? s.start_sec : undefined,
      endSec: typeof s.end_sec === "number" ? s.end_sec : undefined,
      durationSec: typeof s.duration_sec === "number" ? s.duration_sec : undefined,
      text: typeof s.narration === "string" ? s.narration.slice(0, 80) : typeof s.text === "string" ? s.text.slice(0, 80) : undefined,
    }))
    .filter((s) => !sceneFilter || s.id === sceneFilter);

  const cuts = Array.isArray(props.cuts)
    ? props.cuts
    : props.edit && typeof props.edit === "object" && Array.isArray((props.edit as Record<string, unknown>).cuts)
      ? ((props.edit as Record<string, unknown>).cuts as unknown[])
      : [];

  return {
    reelDir,
    kind: spec.kind,
    video: spec.video,
    audioMode: spec.audioMode,
    lockedAssets: Object.keys(lock.items).length,
    scenes,
    cutsCount: cuts.length,
    narrationSegments: mix.narration?.length ?? 0,
    bgmCues: mix.bgm?.length ?? 0,
    sfxCues: mix.sfx?.length ?? 0,
  };
}

/**
 * Hydrates a Git-slim rereel directory by restoring missing/stale media files
 * from `rereel.lock.json` via the configured StorageProvider and verifying SHA-256 digests.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StorageRegistry } from "../storage/provider.js";
import type { RereelLock, RereelSpec } from "../types.js";
import { EXIT_FAIL, RereelError, fastCopyFile, readJsonFile, sha256File } from "../utils.js";

export interface HydrateOptions {
  reelDir: string;
  templateDir?: string;
  storage: StorageRegistry;
  /** If true, do not fetch from remote storage; fail if any storage asset is missing locally. */
  offline?: boolean;
}

export interface HydrateResult {
  status: "hydrated";
  reelDir: string;
  total: number;
  fetched: number;
  cached: number;
  templateStatic: number;
}

export async function hydrateReel(options: HydrateOptions): Promise<HydrateResult> {
  const reelDir = resolve(options.reelDir);
  const spec = readJsonFile<RereelSpec>(join(reelDir, "rereel.json"));
  const lockPath = join(reelDir, spec.lockFile ?? "rereel.lock.json");
  const lock = existsSync(lockPath)
    ? readJsonFile<RereelLock>(lockPath)
    : { schemaVersion: 1 as const, items: {} };

  let fetched = 0;
  let cached = 0;
  let templateStatic = 0;

  for (const [relPath, entry] of Object.entries(lock.items)) {
    const dest = join(reelDir, relPath);
    if (entry.source === "template") {
      templateStatic++;
      if (options.templateDir && entry.templateRel) {
        const src = join(resolve(options.templateDir), entry.templateRel);
        if (existsSync(src) && !existsSync(dest)) {
          fastCopyFile(src, dest);
        }
      }
      continue;
    }

    if (existsSync(dest) && sha256File(dest) === entry.sha256) {
      cached++;
      continue;
    }

    if (options.offline) {
      throw new RereelError(`Missing or mismatched local asset in offline mode: ${relPath}`, EXIT_FAIL, {
        relPath,
        uri: entry.uri,
      });
    }

    if (!entry.uri) {
      throw new RereelError(`Locked asset "${relPath}" is missing its storage URI`, EXIT_FAIL);
    }

    mkdirSync(dirname(dest), { recursive: true });
    const provider = options.storage.get(entry.provider);
    await provider.resolve({
      uri: entry.uri,
      destPath: dest,
      expectedSha256: entry.sha256,
    });

    if (!existsSync(dest)) {
      throw new RereelError(`Provider "${provider.name}" did not write file: ${dest}`, EXIT_FAIL);
    }
    const actualSha = sha256File(dest);
    if (actualSha !== entry.sha256) {
      throw new RereelError(`SHA-256 mismatch for ${relPath}: expected ${entry.sha256}, got ${actualSha}`, EXIT_FAIL, {
        relPath,
        uri: entry.uri,
        expected: entry.sha256,
        actual: actualSha,
      });
    }
    fetched++;
  }

  return {
    status: "hydrated",
    reelDir,
    total: Object.keys(lock.items).length,
    fetched,
    cached,
    templateStatic,
  };
}
